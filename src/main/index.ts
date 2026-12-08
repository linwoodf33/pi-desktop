import { app, BrowserWindow, clipboard, dialog, ipcMain, Notification, shell } from 'electron'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { IPC_EVENT_CHANNELS, type EventChannel } from '../shared/ipc-channels'
import type { ExtUiEvent, PiSelfCheckStatus, StatusEvent } from '../shared/contracts/types'
import { IpcFailure } from '../shared/contracts/result'

import { createRouter } from './ipc/handlers'
import { createAgentCatalog } from './services/agent-catalog'
import { createApprovalAlerter } from './services/approval-alert'
import { createSkillCatalog } from './services/skill-catalog'
import { createModelConfigStore } from './services/model-config-store'
import { createMcpConfigStore } from './services/mcp-config-store'
import { createArtifactsService } from './services/artifacts'
import { createAuditLog } from './services/audit-log'
import { createConfigStore } from './services/config-store'
import { createFsBridge } from './services/fs-bridge'
import { buildPermissionPolicyEnv } from './services/permission-extension'
import { createPiLocator, defaultRunCapture } from './services/pi-locator'
import { createPiStatusPublisher } from './services/pi-status-publisher'
import {
  createFileUpdateCache,
  createPiUpdateService,
  type PiUpdateService
} from './services/pi-update'
import { createPiPackageCatalog } from './services/pi-package-catalog'
import { createPiPackageInstaller, type PiPackageInstaller } from './services/pi-package-installer'
import {
  describeActiveMaintenance,
  type ActiveMaintenance,
  type MaintenanceParticipant
} from './services/maintenance-activity'
import { createMaintenanceLock } from './services/maintenance-lock'
import {
  createFileOnboardingState,
  createNodeProbe,
  createOnboardingService,
  type OnboardingSeedStatus,
  type OnboardingService
} from './services/onboarding'
import { createSeedWiring } from './services/skill-seed-wiring'
import { createSkillSeeder, type SeedReport, type SeedState } from './services/skill-seeder'
import { readSessionAgent } from './services/session-agent'
import { createSessionDelete } from './services/session-delete'
import { createSessionHistory } from './services/session-history'
import { createSessionIndex } from './services/session-index'
import { createSessionService, type SessionService } from './services/session-service'
import { createWorkspaceResolver } from './services/workspace-resolver'
import { LocalConnection } from './transport/local-connection'
import { createMainWindow, resolvePreloadPath, resolveRendererIndexPath } from './window'

/**
 * 应用入口：app 生命周期 + 单实例 + 窗口 + IPC 注册（架构文档 §6.1 启动流程）。
 *
 * M2 在 M1 骨架上接通通道层：LocalConnection（一会话一 pi 子进程）+ SessionService
 * + SessionIndex + PiLocator，并把 `evt:record/status/diagnostic/extui` 推给 renderer。
 */
const devServerUrl = process.env.ELECTRON_RENDERER_URL

let mainWindow: BrowserWindow | null = null
let activeServices: { sessionService: SessionService; connection: LocalConnection } | null = null
/** A34：更新服务（`before-quit` 需要读它判断是否有更新正在跑） */
let activePiUpdate: PiUpdateService | null = null
/** A37：插件安装服务（维护链的一环，`before-quit` 同样要看它） */
let activePkgInstaller: PiPackageInstaller | null = null
/** A48：首次引导安装（维护链的一环） */
let activeOnboarding: OnboardingService | null = null
/** 用户已确认「维护作业中继续退出」：置 true 后 `before-quit` 不再拦截，避免弹窗死循环 */
let allowQuit = false

/**
 * A48：整条维护链（`pi update` / `pi install` / 引导安装）的统一判定。
 *
 * 为什么不再只看 `piUpdate.isRunning()`：三者都会**替换或新增可执行文件 / 全局目录**
 * （更新动 pi 本体，安装插件动 pi 的受管目录，引导安装连 node 路径都可能变）。
 * 维护作业期间退出，和 A34 当初「更新中退出」是同一类风险：装出半个东西。
 *
 * 判定本身是纯函数（`services/maintenance-activity.ts`，单测覆盖三种作业与优先级），
 * 这里只负责按「更新 → 插件 → 引导」接线。
 */
function activeMaintenance(): ActiveMaintenance | null {
  const participants: MaintenanceParticipant[] = []
  if (activePiUpdate !== null) {
    participants.push({
      kind: 'pi-update',
      isRunning: () => activePiUpdate?.isRunning() === true,
      cancel: () => activePiUpdate?.cancel()
    })
  }
  if (activePkgInstaller !== null) {
    participants.push({
      kind: 'pkg-install',
      isRunning: () => activePkgInstaller?.isRunning() === true,
      cancel: () => activePkgInstaller?.cancel()
    })
  }
  if (activeOnboarding !== null) {
    participants.push({
      kind: 'onboarding',
      isRunning: () => activeOnboarding?.isRunning() === true,
      cancel: () => activeOnboarding?.cancel()
    })
  }
  return describeActiveMaintenance(participants)
}

/** main → renderer 事件推送；窗口未就绪时静默丢弃（事件是流式的，不需要补发） */
function emitEvent(channel: EventChannel, payload: unknown): void {
  const window = mainWindow
  // 窗口尚未创建 / 已关闭 / webContents 正在销毁：一律静默丢弃，绝不抛错
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
  window.webContents.send(channel, payload)
}

/**
 * 把一次 pi 自检结果推给 renderer（`evt:piStatus`，载荷与 `boot.piStatus` 同形）。
 *
 * 掉帧是允许的：窗口还没建好时这里直接返回，而 renderer 随后的 `app:getBoot` 会读到
 * 同一份已更新的 `piLocator.status()`；两条路径合起来保证「慢自检」不会停在 `unknown`。
 */
function emitPiStatus(status: PiSelfCheckStatus): void {
  emitEvent(IPC_EVENT_CHANNELS.piStatus, status)
}

function bootstrappedWindow(): void {
  // M4：偏好持久化到 `userData/config.json`（schema 校验 + 迁移，§5.2 ConfigStore）
  const configStore = createConfigStore({ filePath: join(app.getPath('userData'), 'config.json') })
  const config = (): ReturnType<typeof configStore.getConfigView> => configStore.getConfigView()

  const sessionIndex = createSessionIndex({ sessionDir: () => config().sessionDir })
  /**
   * A48 修正：给 locator 套一层「自检结果发布会」。
   *
   * 所有 `locate()` 调用（启动自检 / `pi:locate` / 引导面板 `onboarding:state()` /
   * 更新与插件安装的可用性检查 / 会话按需定位）都经过这里，所以 `piLocator.status()`
   * 这个唯一真源每变一次，renderer 的 `boot.piStatus` 就跟着变一次 —— 不再有两套状态。
   */
  const piLocator = createPiStatusPublisher({
    locator: createPiLocator(),
    send: (status) => {
      emitPiStatus(status)
    },
    onError: (error) => {
      console.error('[pi] 自检结果推送失败', error instanceof Error ? error.message : error)
    }
  })
  /**
   * A48：维护作业锁（唯一互斥真源）。
   *
   * `pi update` / `pi install` / 首次引导安装三者改的是同一批文件（pi 本体 + 受管包目录 +
   * node 运行时），所以必须共用**同一个实例**：任何一方在跑，另外两方立刻 busy。
   * 锁在进程内即可 —— 主进程已有 `requestSingleInstanceLock`（本文件末尾）。
   */
  const maintenanceLock = createMaintenanceLock()

  // 审计：产物打开（M6）与会话删除（A39）共用同一实例，便于按时间线对照「谁动过这条会话」
  const audit = createAuditLog()

  /**
   * A45：审批到达时把用户叫回来（还原 / 聚焦 / 闪烁 / 系统通知）。
   * 判定在 `shared/contracts/approval-alert.ts` 的纯函数里，这里只执行副作用；
   * 提醒失败不影响审批本身（服务内部全 try/catch）。
   */
  const alerter = createApprovalAlerter({
    window: () => mainWindow,
    mode: () => config().approvalAlert,
    notify: ({ title, body, onClick }) => {
      // 通知不可靠（专注助手 / 系统权限）时由任务栏闪烁兜底；不支持就跳过
      if (!Notification.isSupported()) return undefined
      const notification = new Notification({ title, body })
      notification.on('click', onClick)
      notification.show()
      return {
        close: () => {
          notification.close()
        }
      }
    }
  })

  // §5.3：连接层只负责「拿到可执行的 pi 命令 + 开通道」，不关心业务状态
  const connection = new LocalConnection({
    // M5：审批策略随子进程环境注入（扩展读取后生效）；策略变化在下次 spawn 时生效
    extraEnv: () => buildPermissionPolicyEnv(config().permission),
    resolveLaunch: async () => {
      const existing = piLocator.launch()
      if (existing) return existing
      const status = await piLocator.locate(config().piCommand)
      const launch = piLocator.launch()
      if (!launch) {
        throw new IpcFailure('PI_NOT_FOUND', status.message ?? '找不到 pi 可执行文件')
      }
      return launch
    }
  })

  const sessionService = createSessionService({
    // A38：`get_state` 不返回 agent，由主进程读会话文件尾部顺带取（fail-soft）
    readAgent: readSessionAgent,
    connection,
    emit: (channel, payload) => {
      emitEvent(channel, payload)
      // M6：会话开始即（为非 git 工作区）建立「会话开始快照」，后续 diff 才有基线。
      // 只在这个时机 + 用户手动刷新时扫描，不轮询。
      if (channel === 'evt:status') {
        const status = payload as StatusEvent
        if (status.status === 'starting') artifacts.onSessionStarted(status.sessionKey)
      }
      // A45：主进程本来就先看到每条审批请求 → 在这里提醒，零新增 IPC。
      // 与上面的 artifacts 同一模式：闭包执行晚于 `const sessionService = …`，无 TDZ 问题。
      if (channel === 'evt:extui') {
        const event = payload as ExtUiEvent
        alerter.onExtUi(event, sessionService.workspaceOf(event.sessionKey))
      }
    },
    limits: () => ({
      maxActiveSessions: config().maxActiveSessions,
      idleRecycleMinutes: config().idleRecycleMinutes
    }),
    sessionDir: () => config().sessionDir
  })

  activeServices = { sessionService, connection }

  // M6：产物层（列表 / diff / 预览 / 系统程序打开）。
  // 工作区根**只能**由主进程推导：sessionKey → SessionService.workspaceOf，
  // sessionFile → 会话 header 的 cwd（路径先按会话根校验）。
  const workspaceResolver = createWorkspaceResolver({
    liveCwd: (sessionKey) => sessionService.workspaceOf(sessionKey),
    liveCwds: () => sessionService.workspaces(),
    sessionRoot: () => sessionIndex.root(),
    configRoots: () => config().workspaceRoots
  })
  const artifacts = createArtifactsService({
    resolver: workspaceResolver,
    // 只用 shell.openPath（**不用** openExternal）：本地路径交给系统默认程序，
    // 且返回值是错误串（空串 = 成功），可映射成可操作提示 + 审计记录。
    openPath: (target) => shell.openPath(target),
    audit
  })

  // M3：新建任务选目录（原生对话框）
  const fsBridge = createFsBridge({
    showOpenDialog: async (options) => {
      const result = await dialog.showOpenDialog({
        title: options.title,
        ...(options.defaultPath === undefined ? {} : { defaultPath: options.defaultPath }),
        // **必须透传调用方的 properties**：之前这里硬编码成目录选择器，
        // 导致「引用文件」永远只弹目录（用户反馈的就是这个）。
        properties: [...options.properties]
      })
      return { canceled: result.canceled, filePaths: result.filePaths }
    }
  })

  // M3：选中历史任务时只读回放 JSONL（不启动子进程，§6.1）
  // M4：默认回放上限 2000 条（避免 3 万条会话把 renderer 拖成 O(n²)）
  const sessionHistory = createSessionHistory({
    sessionRoot: () => sessionIndex.root()
  })

  // A39：删除本地会话文件（移到系统回收站）。授权全在服务层：
  // 会话根布局 + 索引成员（`SessionIndex.find`）+ 活跃会话拒绝 + 普通文件闸。
  // `activeSessionFiles` 必须是**函数**：会话集合随时变化，只能在删除那一刻取。
  const sessionDelete = createSessionDelete({
    sessionRoot: () => sessionIndex.root(),
    findSession: (filePath) => sessionIndex.find(filePath),
    activeSessionFiles: () =>
      sessionService.keys().flatMap((key) => {
        const file = sessionService.sessionFileOf(key)
        return file === undefined || file.length === 0 ? [] : [file]
      }),
    // 只用 shell.trashItem：pi 自己也优先用 trash，系统回收站是唯一可信的恢复渠道
    trash: (absPath) => shell.trashItem(absPath),
    audit
  })

  // M5：审批扩展的安装状态探测（只读）。开发/未打包时能逐文件比对仓库源；
  // 打包后仓库源不在应用内，只报版本不判「落后」。
  const permissionSourceDir = (() => {
    const candidate = join(app.getAppPath(), 'src', 'extensions', 'permission')
    return existsSync(candidate) ? candidate : undefined
  })()
  const permissionDeps = {
    ...(permissionSourceDir === undefined ? {} : { sourceDir: permissionSourceDir }),
    projectExtensionsDir: join(app.getAppPath(), '.pi', 'extensions')
  }

  // 模型管理：默认指向 `<agent-dir>/models.json`（`PI_CODING_AGENT_DIR` 可覆盖）
  const modelConfigStore = createModelConfigStore()

  // A43：连接器（MCP）配置：`<agent-dir>/mcp.json` + 项目 `.pi/mcp.json`（路径全由 scope 决定）
  // A43：「pi 是否可用」必须实时问 locator：store 创建时的快照会在定位完成后仍然显示 false
  const mcpConfigStore = createMcpConfigStore({
    piAvailable: () => piLocator.launch() !== undefined
  })

  /**
   * A48 S3：内置技能根。
   *
   * 打包后是 `extraResources` 落位的 `<install>/resources/skills`；开发态是仓库里的
   * `resources/skills`（同一份内容，构建脚本生成的 manifest.json 已提交）。
   */
  const seedRoot = app.isPackaged
    ? join(process.resourcesPath, 'skills')
    : join(app.getAppPath(), 'resources', 'skills')

  // A18：agent 目录。`--agent` 是否可用由 `pi --help` 探测（60s 缓存），
  // 未定位到 pi 时退回「不支持」，UI 就不显示 agent 选择器。
  // A48 S3：把 seedRoot 交给 catalog，用于把「我们播的」标成 origin: 'bundled'。
  const skillCatalog = createSkillCatalog({ seedRoot })

  const agentCatalog = createAgentCatalog({
    launch: () => piLocator.launch(),
    runCapture: defaultRunCapture
  })

  // A34：pi 版本检测 / 更新。
  // 检测源与超时都在服务内部固定（renderer 不能指定地址，避免把主进程变成 SSRF 代理）；
  // 检测缓存落 `userData`，只在「本次检测失败」时才被读，用于告诉用户上次查到什么。
  const updateCache = createFileUpdateCache(join(app.getPath('userData'), 'pi-update-check.json'))
  const piUpdate = createPiUpdateService({
    // 只有「定位成功且读到版本」才算可用；其余情况返回 undefined（服务映射成 not-located）
    locatePi: async () => {
      const status = await piLocator.locate(config().piCommand)
      if (status.state !== 'ok' || status.version === undefined) return undefined
      return { command: status.path ?? config().piCommand, version: status.version }
    },
    launchPi: () => Promise.resolve(piLocator.launch()),
    activeSessionKeys: () => sessionService.keys(),
    disposeAllSessions: () => sessionService.disposeAll(),
    emit: (event) => {
      // 走独立事件通道推给所有窗口（renderer 重建后仍能看到进度）
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(IPC_EVENT_CHANNELS.piUpdate, event)
      }
    },
    readCache: () => updateCache.read(),
    writeCache: (result) => updateCache.write(result),
    // A48：与插件安装 / 引导安装共用一把锁
    lock: maintenanceLock
  })
  activePiUpdate = piUpdate

  // A37：插件（pi package）清单 + 安装。
  // `agentDir` 统一取自 catalog（它内部已解析 `PI_CODING_AGENT_DIR` / `~/.pi/agent`）：
  // 清单与安装后的复验必须是同一个目录事实，否则会出现「清单说装在这、复验读那里」。
  const pkgCatalog = createPiPackageCatalog()
  const pkgInstaller = createPiPackageInstaller({
    // 与 piUpdate.locatePi 同构：只有「定位成功且读到版本」才算可用
    locatePi: async () => {
      const status = await piLocator.locate(config().piCommand)
      if (status.state !== 'ok' || status.version === undefined) return undefined
      return { command: status.path ?? config().piCommand, version: status.version }
    },
    launchPi: () => Promise.resolve(piLocator.launch()),
    agentDir: () => pkgCatalog.agentDir(),
    emit: (event) => {
      // 走独立事件通道推给所有窗口（renderer 重建后仍能看到安装日志）
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(IPC_EVENT_CHANNELS.pkgInstall, event)
      }
    },
    // A48：A37 原本问 `piUpdate.isRunning()`，现在统一问共享维护锁（同一语义，一处真源）
    lock: maintenanceLock
  })

  /**
   * A48 S1：引导服务（**只读**）。
   *
   * 这里装配的每一个依赖都是「只读事实」：pi 自检复用 `piLocator.locate()`（与设置页同源），
   * node 探测只查文件、不 spawn。`writeState` / `emit` / `lock` 先接好，
   * S2 加上 `start()` 时不需要改这处装配，也保证它一出生就受同一把维护锁约束。
   */
  const onboardingStateFile = createFileOnboardingState(
    join(app.getPath('userData'), 'onboarding.json')
  )

  /**
   * A48 S3：内置技能播种状态（`<userData>/seed-skills.json`）。
   *
   * 与 onboarding 的「一次性事实」分开存：这份文件里 tombstone 是**用户意图**，
   * 丢了就等于用户删掉的技能会复活，所以读失败时按「没有 tombstone」保守处理
   * （宁可少播一次，也不要在用户没同意时删/改东西）。
   */
  const seedStateFile = join(app.getPath('userData'), 'seed-skills.json')
  const seedStateStore = {
    read: async (): Promise<SeedState | undefined> => {
      try {
        return JSON.parse(await readFile(seedStateFile, 'utf8')) as SeedState
      } catch {
        return undefined
      }
    },
    write: async (next: SeedState): Promise<void> => {
      await mkdir(dirname(seedStateFile), { recursive: true })
      await writeFile(seedStateFile, JSON.stringify(next, null, 2), 'utf8')
    }
  }

  const skillSeeder = createSkillSeeder({
    source: {
      root: seedRoot,
      manifestPath: join(seedRoot, 'manifest.json'),
      bundledVersion: app.getVersion()
    },
    agentDir: () => skillCatalog.agentDir(),
    readState: () => seedStateStore.read(),
    writeState: (next) => seedStateStore.write(next),
    // 播种也会写 `<agentDir>/skills`：与更新 / 插件安装 / 引导安装共用同一把锁
    lock: maintenanceLock
  })

  /** 最近一次播种结果（`seedStatus()` 的 updated / lastError 来源） */
  let lastSeedReport: SeedReport | undefined

  /** 记下最近一次结果（`seedStatus()` 的 updated / lastError 来源），失败只 log */
  const recordSeedReport = (report: SeedReport): SeedReport => {
    lastSeedReport = report
    if (report.status === 'busy') {
      console.warn('[skills] 内置技能：', report.message)
    } else if (!report.ok) {
      console.error('[skills] 内置技能播种失败（不影响使用）', report.message)
    }
    return report
  }

  /**
   * 两条播种路径的唯一接线点（A48 S3 返工阻塞-1）：
   * 装机后播种（尊重 tombstone）/ 设置页恢复（`restoreAll()` = force）。
   * 两者**刻意不共用**同一个回调 —— 共用就是上一版「恢复按钮播不回来」的原因。
   */
  const seedWiring = createSeedWiring(skillSeeder, recordSeedReport)
  const runSeed = seedWiring.seedSkills

  /**
   * 播种状态 → 引导面板字段。
   *
   * `installed` 取 plan 里「已装且未被改动」的数量（`noop`），而不是最近一次报告的
   * `seeded`：面板说的是**现在的磁盘事实**，不是「这一轮干了什么」。
   */
  const seedStatus = async (): Promise<OnboardingSeedStatus> => {
    const plan = await skillSeeder.plan()
    const conflicts = plan.items
      .filter((item) => item.action === 'user-owned' || item.action === 'user-modified')
      .map((item) => item.name)
    const status: OnboardingSeedStatus = {
      bundledVersion: plan.bundledVersion,
      installed: plan.items.filter((item) => item.action === 'noop' || item.action === 'upgrade')
        .length,
      updated: (lastSeedReport?.seeded.length ?? 0) + (lastSeedReport?.upgraded.length ?? 0),
      skippedByConflict: conflicts.length,
      suppressed: plan.items.filter((item) => item.action === 'suppressed').length,
      conflictNames: conflicts
    }
    if (lastSeedReport !== undefined && !lastSeedReport.ok) {
      const error = lastSeedReport.message
      if (error !== undefined) status.lastError = error
    }
    return status
  }

  const onboarding = createOnboardingService({
    platform: process.platform,
    env: process.env,
    // A48 S2：显式路径用于「装完后按 npm prefix 再找一次」；省略时仍走配置里的 piCommand
    locatePi: (explicitPath) => piLocator.locate(explicitPath ?? config().piCommand),
    probeNode: createNodeProbe({ platform: process.platform, env: process.env }),
    readState: () => onboardingStateFile.read(),
    writeState: (next) => onboardingStateFile.write(next),
    emit: (event) => {
      // 与 A34/A37 同一模式：走独立事件通道推给所有窗口
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(IPC_EVENT_CHANNELS.onboarding, event)
      }
    },
    lock: maintenanceLock,
    // A48 S3：装完 pi 后播种（失败不阻断）；设置页读 plan 展示「已装 N / 跳过 M」
    seedSkills: seedWiring.seedSkills,
    // 设置页「恢复内置技能」：与装机路径分开接线（见 OnboardingDeps.restoreSkills 注释）
    restoreSkills: seedWiring.restoreSkills,
    seedStatus
  })

  // `before-quit` 与「维护链忙」判定要读它们（模块级，见 activeMaintenance）
  activePkgInstaller = pkgInstaller
  activeOnboarding = onboarding

  const router = createRouter(
    {
      configStore,
      modelConfigStore,
      agentCatalog,
      skillCatalog,
      // 顶栏版本号：Electron 的 app.getVersion() 读的是打包时写入的版本资源
      appVersion: () => app.getVersion(),
      // 剪贴板：渲染进程在 file:// 下拿不到 navigator.clipboard，必须由主进程写
      writeClipboard: (text) => {
        clipboard.writeText(text)
      },
      sessionIndex,
      piLocator,
      sessionService,
      // A45：审批回答 / 超时 / 取消后收尾（停闪 + 关通知）。内部 DI，不是新 IPC
      onExtUiResponded: (requestId) => {
        alerter.onResolved(requestId)
      },
      // A34：检测/执行/取消更新（执行期间 gate 住 session:create / session:resume）
      piUpdate,
      // A48：引导（state / start / cancel / dismiss / reseed）
      onboarding,
      // A48 S3：内置技能播种计划（设置页「已装 N / 跳过 M」；只读）
      skillSeeder,
      // A37：插件清单 + 安装/预览/取消（安装与更新互斥）
      pkgCatalog,
      pkgInstaller,
      // A43：连接器（MCP）配置读写 + 探测（探测复用 piLocator 已解析的启动命令）
      mcpConfigStore,
      // A43：探测复用会话那条「按需定位」路径。
      // 只读 `piLocator.launch()` 是不够的：进程刚起来、用户还没建会话、或上次定位失败时
      // 它是 undefined，于是点「测试连接」直接报 PI_NOT_FOUND —— 可 pi 明明装着。
      mcpProbeDeps: {
        launchPi: async () => {
          const existing = piLocator.launch()
          if (existing !== undefined) return existing
          await piLocator.locate(config().piCommand)
          return piLocator.launch()
        }
      },
      fsBridge,
      sessionHistory,
      // A39：删除本地会话（仅历史任务；活跃会话由服务层 SESSION_BUSY 兜底）
      sessionDelete,
      artifacts,
      permissionDeps
    },
    (channel, error) => {
      console.error('[ipc] 处理器抛出异常', channel, error instanceof Error ? error.message : error)
    }
  )
  router.registerAll(ipcMain)

  // 启动即做一次 pi 自检（§3.3）：异步执行（不阻塞窗口创建），完成后由发布器
  // 通过 `evt:piStatus` 推给 renderer；`app:getBoot` / `pi:locate` 仍可随时读同一份事实。
  // 失败同样会推送（state=failed）—— 静默失败会让顶栏永远停在 `pi unknown`。
  void piLocator.locate(config().piCommand).catch((error: unknown) => {
    console.error('[pi] 自检失败', error instanceof Error ? error.message : error)
  })

  /**
   * A48 S3：启动后播种内置技能（§3.3(c) 第 1、3 条）。
   *
   * 无条件跑一次：判定矩阵是幂等的（`noop` 时零写入），而「桌面端升级后首次启动」
   * 恰好靠它完成升级（标记里的 version 与 manifest 比较）。失败只 log，不阻塞窗口。
   */
  void runSeed().catch((error: unknown) => {
    console.error(
      '[skills] 播种流程异常（不影响使用）',
      error instanceof Error ? error.message : error
    )
  })

  const mainDir = __dirname

  const windowOptions = {
    rendererIndexPath: resolveRendererIndexPath(mainDir),
    preloadPath: resolvePreloadPath(mainDir),
    ...(devServerUrl === undefined ? {} : { devServerUrl })
  }

  mainWindow = createMainWindow(windowOptions)

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  // A45：用户回到窗口 → 立刻停止任务栏闪烁（Windows 的 flashFrame 不会自己停）
  mainWindow.on('focus', () => {
    alerter.onWindowFocus()
  })

  mainWindow.on('closed', () => {
    // A45：窗口没了也必须停闪 + 关通知，否则会留下「关了应用任务栏还在闪」
    alerter.dispose()
    mainWindow = null
  })
}

/** 退出前按 §7 约束 6 优雅关停所有 pi 子进程（关 stdin → 等退出 → 超时 kill） */
function shutdownServices(): void {
  const services = activeServices
  if (!services) return
  activeServices = null
  void services.sessionService.disposeAll().finally(() => {
    void services.connection.dispose()
  })
}

// §7 约束 10：单实例锁，第二实例聚焦已有窗口并退出
const gotSingleInstanceLock = app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  void app.whenReady().then(() => {
    // A45：Windows 系统通知的前提（Toast 归属）；取值与 electron-builder.yml 的 appId 一致
    app.setAppUserModelId('com.pidesktop.app')
    bootstrappedWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) bootstrappedWindow()
    })
  })

  /**
   * A34 / A48：维护作业（更新 / 插件安装 / 引导安装）进行中退出要先问一次。
   *
   * `before-quit` 里**不能** await（Electron 会忽略返回值直接继续退出），所以：
   * 先同步 `preventDefault()`，再在异步回调里弹窗；选「继续退出」时置 `allowQuit`
   * （否则 `app.quit()` 会再次进入本回调、再次弹窗），并先 `cancel()` 结束作业进程。
   *
   * A48 S2 把判定从「只看更新」扩到 `activeMaintenance()`（整条维护链）：
   * 三种作业对磁盘的破坏性相同，退出保护不该只有更新享受。
   */
  app.on('before-quit', (event) => {
    const maintenance = activeMaintenance()
    if (maintenance !== null && !allowQuit) {
      event.preventDefault()
      void (async () => {
        const choice = await dialog.showMessageBox({
          type: 'warning',
          title: maintenance.title,
          message: maintenance.message,
          detail: '建议等作业结束后再退出。若继续退出，将先尝试结束该作业的进程。',
          buttons: ['继续退出', '取消'],
          defaultId: 1,
          cancelId: 1
        })
        if (choice.response !== 0) return
        allowQuit = true
        maintenance.cancel()
        shutdownServices()
        app.quit()
      })()
      return
    }
    shutdownServices()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
