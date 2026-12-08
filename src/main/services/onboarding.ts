import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type {
  OnboardingEvent,
  OnboardingManual,
  OnboardingNodeView,
  OnboardingRunResult,
  OnboardingStartInput,
  OnboardingStateFile,
  OnboardingStateName,
  OnboardingStateView
} from '../../shared/contracts/onboarding'
import { onboardingStateFileSchema } from '../../shared/contracts/onboarding'
import type { PiSelfCheckStatus } from '../../shared/contracts/types'

import { redactLine, stripAnsi } from './job-runner'
import type { JobChild, JobHandle, JobSpec } from './job-runner'
import type { MaintenanceLock } from './maintenance-lock'
import {
  PINNED_PI_PACKAGE,
  piCandidatesForPrefix,
  piInstallArgs,
  readNpmGlobalPrefix,
  resolveNpmExecutable,
  startPiInstall,
  type PiInstallJob,
  type PiInstallOptions
} from './pi-installer'
import { resolveNodeExecutable } from './pi-locator'
import type { SeedReport } from './skill-seeder'

/**
 * 首次使用引导（onboarding）服务 —— A48 **S1 只读部分**。
 *
 * 本文件只用机器事实回答一个问题：「这台机器现在能不能用」。
 * 它**不安装任何东西**：不下载、不跑 `npm i -g`、不装 node、不播种技能 ——
 * 那些分别是 S2 / S3 / S4，且必须走 `maintenance-lock` + `job-runner`。
 *
 * 三条设计约束（都在文档 §2.1 里）：
 * 1. **状态不落盘**：`state()` 每次现算（`locate()` + node 探测），所以「用户手动装好 pi
 *    之后重启应用」立刻就是 `ready`，不会因为我们记着 `missingPi` 而卡住。
 *    落盘的只有一次性事实（`dismissedAt` / `installedByUs`）。
 * 2. **纯函数 + 注入副作用**：`nextOnboardingState(state, event, facts)` 可以穷举测试，
 *    `state()` 的 I/O 全部来自 deps（单测零真实文件系统、零真实 spawn）。
 * 3. **`failed` 不自动重装**：失败后只允许「重新检测」→ 回到 `checking`，
 *    不允许从 `failed` 直接进 `installing`（自动重装会把用户机器当沙盒反复改）。
 */

/* ------------------------------------------------------------------ *
 * 状态机（纯函数）
 * ------------------------------------------------------------------ */

/**
 * 触发状态迁移的事件。
 *
 * `check-*` 六个事件是 S1 的全部输入；`install-*` / `verify-*` / `seed-*` 先定义好，
 * S2/S3 接线时不需要再改这张表（也就不会改契约）。
 */
export const ONBOARDING_EVENTS = [
  'check-start',
  'check-ok',
  'check-missing-pi',
  'check-missing-node',
  'check-failed',
  'check-unknown',
  'install-start',
  'install-failed',
  'install-canceled',
  'verify-ok',
  'verify-failed',
  'seed-done'
] as const

export type OnboardingEventTag = (typeof ONBOARDING_EVENTS)[number]

/** S1 真正会产生的事件（U48-1 的「6 个事件」就是这六个） */
export const ONBOARDING_CHECK_EVENTS = [
  'check-start',
  'check-ok',
  'check-missing-pi',
  'check-missing-node',
  'check-failed',
  'check-unknown'
] as const

export type OnboardingCheckEventTag = (typeof ONBOARDING_CHECK_EVENTS)[number]

/** 机器事实：状态机的第二输入。`state()` 用它把「自检结果」折成状态名。 */
export interface OnboardingFacts {
  /** `locate()` 的三态（`unknown` 表示「还没测 / 测不出来」） */
  pi: 'ok' | 'missing' | 'failed' | 'unknown'
  nodeFound: boolean
}

/** 事实 → 状态（`ok` 直接 ready；`missing` 再看有没有 node） */
export function deriveOnboardingState(facts: OnboardingFacts): OnboardingStateName {
  if (facts.pi === 'ok') return 'ready'
  if (facts.pi === 'missing') return facts.nodeFound ? 'missingPi' : 'missingNode'
  if (facts.pi === 'failed') return 'failed'
  return 'unknown'
}

/**
 * 合法迁移表：**只列允许的边**，其余一律「保持原态」。
 *
 * 为什么用白名单而不是 switch：非法转移是这里最重要的行为（U48-1），
 * 白名单让「没写 = 不允许」成为默认，漏写只会少一条边、不会多出一条。
 */
const TRANSITIONS: Record<
  OnboardingStateName,
  Partial<Record<OnboardingEventTag, OnboardingStateName>>
> = {
  unknown: { 'check-start': 'checking' },
  checking: {
    'check-ok': 'ready',
    'check-missing-pi': 'missingPi',
    'check-missing-node': 'missingNode',
    'check-failed': 'failed',
    'check-unknown': 'unknown'
  },
  ready: { 'check-start': 'checking' },
  missingPi: { 'check-start': 'checking', 'install-start': 'installing' },
  missingNode: { 'check-start': 'checking', 'install-start': 'installing' },
  installing: {
    'install-failed': 'failed',
    'verify-ok': 'verifying',
    'verify-failed': 'failed'
  },
  verifying: { 'verify-ok': 'seeding', 'verify-failed': 'failed' },
  // 播种失败不阻断（A48-8）：仍然回到 ready，只带一条可关闭的提示
  seeding: { 'seed-done': 'ready', 'check-start': 'checking' },
  // `failed` 只允许「重新检测」：没有任何边直接指向 installing
  failed: { 'check-start': 'checking' }
}

/**
 * 状态机（纯函数）。
 *
 * - 非法转移 → 原样返回 `current`（调用方不需要自己判合法）；
 * - `install-canceled` 是唯一需要看事实的边（U48-6：取消后回到 `missingPi` / `missingNode`），
 *   实现为「按当前事实重算」；没给事实时保守地留在原地，由调用方补一次 `state()`。
 */
export function nextOnboardingState(
  current: OnboardingStateName,
  event: OnboardingEventTag,
  facts?: OnboardingFacts
): OnboardingStateName {
  if (event === 'install-canceled') {
    if (current !== 'installing' && current !== 'verifying') return current
    return facts === undefined ? current : deriveOnboardingState(facts)
  }
  return TRANSITIONS[current][event] ?? current
}

/* ------------------------------------------------------------------ *
 * 日志清洗（复用 job-runner，不复制）
 * ------------------------------------------------------------------ */

/** 单行日志上限：与 `job-runner` 的 `DEFAULT_MAX_LOG_LINE` 同值，避免两套阈值 */
const MAX_LOG_LINE = 2_000

/**
 * 把 npm / node 的原始输出行整理成可推送的 `evt:onboarding` 事件。
 *
 * 清洗顺序是固定的：先剥 ANSI（否则脱敏正则会被颜色码打断），再脱敏，最后截断
 * （U48-10）。**不要**在调用点自己写 `replace`：这里已经是唯一实现。
 */
export function toOnboardingLogEvent(jobId: string, rawLine: string): OnboardingEvent {
  const cleaned = redactLine(stripAnsi(rawLine))
  const line = cleaned.length > MAX_LOG_LINE ? `${cleaned.slice(0, MAX_LOG_LINE)}…` : cleaned
  return { jobId, phase: 'log', line }
}

/* ------------------------------------------------------------------ *
 * 依赖契约
 * ------------------------------------------------------------------ */

/** node 探测结果（机器事实） */
export interface NodeFact {
  path: string
  version?: string
  source?: 'path' | 'private'
}

export interface OnboardingDeps {
  /** 平台事实（`createNodeProbe` 用它；S4 的私有 Node 落位也按平台分支） */
  platform: NodeJS.Platform
  /** 环境事实（PATH / PATHEXT / PI_CODING_AGENT_DIR）；S1 只透传给 node 探测 */
  env: NodeJS.ProcessEnv
  /**
   * pi 自检（复用 `piLocator.locate()`；单测注入假实现）。
   *
   * `explicitPath` 用于「装完之后按 npm prefix 再找一次」（R2：企业把全局 prefix
   * 改到 `D:
pm-global` 时，常见路径命中不了）。省略 = 走 locator 自己的默认解析。
   */
  locatePi: (explicitPath?: string) => Promise<PiSelfCheckStatus>
  /** node 探测（默认 `createNodeProbe`：只查文件是否存在，不 spawn） */
  probeNode: () => Promise<NodeFact | undefined>
  /** 一次性事实（`<userData>/onboarding.json`）；缺省视为「从未记录」 */
  readState: () => Promise<OnboardingStateFile | undefined>
  /**
   * 写一次性事实。
   *
   * S1 只读 → 本服务**不会**调用它；接口先就位是为了让 `index.ts` 的装配在 S2 加上
   * `dismiss()` / `installedByUs` 时不需要改这一处（也就不会漏接线）。
   */
  writeState?: (next: OnboardingStateFile) => Promise<void>
  /** 推送 `evt:onboarding`（S1 无作业，故不会有事件） */
  emit?: (event: OnboardingEvent) => void
  /** 维护锁（与 `pi update` / `pi install` 共用同一实例；`start()` 靠它单飞） */
  lock?: MaintenanceLock
  /** 手动安装说明的覆盖点（测试 / 企业定制）；缺省用内置 pin 文案 */
  manual?: Partial<OnboardingManual>
  /**
   * npm 定位（默认 `resolveNpmExecutable`：node 旁边 → PATH）。
   *
   * 注入点存在的理由：单测要能在**零真实文件系统**下断言「找不到 npm」这条分支，
   * 同时保留生产路径（由 `probeNode()` 给出的 `nodePath` 做锚点）原样可跑。
   */
  resolveNpm?: (node: NodeFact | undefined) => Promise<string | undefined>
  /**
   * 读 npm 全局 prefix（默认 `readNpmGlobalPrefix`）。失败返回 `undefined`，不抛错。
   *
   * 只在「装完但 locator 直接找不到」时才调用：常见 per-user 安装根本不会走这里。
   */
  readNpmPrefix?: (npmCommand: string) => Promise<string | undefined>
  /**
   * 起安装作业（默认 `startPiInstall` → `job-runner`）。
   *
   * 换掉它等于换掉整条执行链（含 argv 构造），因此**不要**在测试里用它伪造成功：
   * U48-3 的回归锁断言的是传进 spawn 的真实 argv。
   */
  startInstall?: (options: PiInstallOptions) => PiInstallJob
  /** `job-runner` 的 spawn 注入点（单测给假子进程；生产省略 = 真 spawn） */
  spawnImpl?: (spec: JobSpec) => JobChild
  /** `job-runner` 的杀进程树注入点（单测断言取消真的杀了进程树） */
  killTree?: (pid: number) => void
  /** 时间源（`dismissedAt` / jobId 生成）；默认 `new Date()` */
  now?: () => Date
  /**
   * A48 S3：播种一次内置技能。
   *
   * **必须 fail-soft**：实现方（skill-seeder）已把异常收敛成 `ok:false` 报告，
   * 这里即使抛错也只记日志、不改变「pi 已就绪」这个结论（装好 pi 是主目标，
   * 技能是附加价值；A48-8 明确要求播种失败不阻断）。
   */
  seedSkills?: () => Promise<SeedReport>
  /**
   * A48 S3：**恢复**内置技能（清 tombstone 后重播）—— 设置页「恢复内置技能」的唯一入口。
   *
   * 为什么不让 `reseed()` 复用 `seedSkills()`（返工阻塞-1 的根因）：
   * `seedSkills()` 是「装完 pi 顺手播一次」，语义上**必须尊重 tombstone**（用户删掉的
   * 技能不能在下次装机时自己回来）；而 `reseed()` 是用户显式的「我反悔了」。把两者塞进
   * 同一个回调，调用点长得一模一样，差异只剩一个没人传的布尔参数 —— 上一版就是这么漏的
   * （handler → reseed → seedSkills → `run()` 无 force，被删技能永远不回来）。
   * 拆成两个依赖后，**装机路径拿不到 force**，恢复路径也拿不到「不 force」的形态。
   */
  restoreSkills?: () => Promise<SeedReport>
  /**
   * A48 S3：读取当前播种状态（只读，供引导面板显示 N/M）。
   *
   * 单独一个依赖而不是复用 `seedSkills()`：`state()` 会被面板频繁调用，
   * 不能每次调用都真的去播种。
   */
  seedStatus?: () => Promise<OnboardingSeedStatus>
}

/** 播种状态（主进程的 skill-seeder 计划 → 面板字段的映射结果） */
export interface OnboardingSeedStatus {
  bundledVersion?: string
  /** 当前已装且未被改动的内置技能数 */
  installed: number
  /** 最近一次播种新增 + 升级的数量 */
  updated: number
  /** 用户改过 / 用户自建同名的数量 */
  skippedByConflict: number
  suppressed: number
  conflictNames: string[]
  lastError?: string
}

/**
 * S1 的对外面：**只读**。
 *
 * `isRunning()` / `activeJobId()` 现在就位（恒 false / undefined）是刻意的：
 * `handlers.assertNoMaintenance()` 只认这一组方法，S2 接上安装时不需要改 handler。
 */
export interface OnboardingService {
  /** 只读：现算，不写盘、不 spawn 任何安装程序 */
  state(): Promise<OnboardingStateView>
  /**
   * 一键安装（S2 只支持 `kind: 'pi'`：有 node、没 pi）。
   *
   * 单飞：第二次点击立刻拿到 `busy`，**不排队**（排队只会让用户点两下装两遍）。
   * 返回值不用 `Result<T>`：错误码属于 IPC 层，这里只给可判信号 + 一句人话。
   */
  start(input: OnboardingStartInput): Promise<OnboardingRunResult>
  /** 取消（幂等）：杀进程树 → 回落到 `missingPi`/`missingNode`，可立即重跑 */
  cancel(): void
  /** 「以后再说」：只记 `dismissedAt`，**不改**任何机器事实 */
  dismiss(): Promise<void>
  isRunning(): boolean
  activeJobId(): string | undefined
  /**
   * A48 S3：恢复内置技能（设置页「恢复内置技能」；不拿安装作业的单飞锁语义）。
   *
   * 语义 = 「清掉内置技能的 tombstone 后按判定矩阵重播」，**不是**强制覆盖：
   * 用户改过内容（`skippedUserModified`）或自建同名目录（`skippedUserOwned`）仍原样保留。
   */
  reseed(): Promise<SeedReport>
}

/* ------------------------------------------------------------------ *
 * 默认实现（可注入替换）
 * ------------------------------------------------------------------ */

/**
 * 包名与版本 pin 的唯一真源在 `pi-installer.ts`。
 *
 * re-export 只是让既有引用点（面板文案 / 单测）不必改 import 路径；
 * 两处各写一遍就会出现「点按钮装 1.7.0、手动命令装 latest」的分裂。
 */
export { DEFAULT_PI_PACKAGE, PINNED_PI_PACKAGE, PINNED_PI_VERSION } from './pi-installer'

const DEFAULT_MANUAL: OnboardingManual = {
  // 包名带 pin：手动命令与一键安装必须是**同一份**版本
  piPackage: PINNED_PI_PACKAGE,
  piCommand: `npm i -g --ignore-scripts ${PINNED_PI_PACKAGE}`,
  nodeUrl: 'https://nodejs.org/zh-cn/download',
  docsUrl: 'https://pi.dev'
}

export interface NodeProbeDeps {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  fileExists?: (path: string) => boolean
  listDir?: (path: string) => string[]
}

/**
 * 默认 node 探测：**只查文件**（`resolveNodeExecutable`），不跑 `node --version`。
 *
 * 为什么不在 S1 读版本：`state()` 会被面板随时调用，为了一个可选的版本号去 spawn
 * 一个子进程（进了 PATH 扫描后的第一次调用可能是几百 ms）不值；版本要等到 S2
 * 「确认装好」那一步用 `runJob` 抓，顺手就有了。
 */
export function createNodeProbe(deps: NodeProbeDeps): () => Promise<NodeFact | undefined> {
  // 默认走真实文件系统（与 `createPiLocator` 同一口径）；单测一律注入，保证零 I/O
  const fileExists = deps.fileExists ?? ((path: string) => existsSync(path))
  const listDir =
    deps.listDir ??
    ((path: string) => {
      try {
        return readdirSync(path)
      } catch {
        return []
      }
    })
  return () =>
    Promise.resolve(
      (() => {
        const path = resolveNodeExecutable(deps.platform, deps.env, fileExists, listDir)
        return path === undefined ? undefined : { path, source: 'path' as const }
      })()
    )
}

/**
 * 默认的一次性事实存储（`<userData>/onboarding.json`）。
 *
 * 容错口径：文件缺失 / 损坏 / 字段非法一律当作「从未记录」——
 * 这只是 UI 提示开关，不能因为它读不出来就让引导流程报错。
 */
export function createFileOnboardingState(filePath: string): {
  read: () => Promise<OnboardingStateFile | undefined>
  write: (next: OnboardingStateFile) => Promise<void>
} {
  return {
    read: async () => {
      let text: string
      try {
        text = await readFile(filePath, 'utf8')
      } catch {
        return undefined
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return undefined
      }
      const result = onboardingStateFileSchema.safeParse(parsed)
      return result.success ? result.data : undefined
    },
    write: async (next) => {
      await mkdir(dirname(filePath), { recursive: true })
      // 不追加结尾换行：这份文件只被我们自己读，少一个字符就少一处平台差异
      await writeFile(filePath, JSON.stringify(next, null, 2), 'utf8')
    }
  }
}

/* ------------------------------------------------------------------ *
 * 服务本体
 * ------------------------------------------------------------------ */

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 作业阶段：与契约里的 `installing` / `verifying` 同名（`seeding` 属 S3） */
type OnboardingJobPhase = 'installing' | 'verifying' | 'seeding'

interface ActiveOnboardingJob {
  id: string
  phase: OnboardingJobPhase
  canceled: boolean
  settled: boolean
  /** spawn 之后才有；`cancel()` 靠它真杀进程 */
  handle?: JobHandle
}

/** 失败时把日志尾部带出去（诊断用；内容已由 `job-runner` 脱敏） */
const MAX_LOG_TAIL = 4_000

function tailOf(buffer: string): string | undefined {
  const trimmed = buffer.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.length > MAX_LOG_TAIL ? `…${trimmed.slice(-MAX_LOG_TAIL)}` : trimmed
}

/** 维护锁被别的作业占着时，说清楚「在等什么」（与 A34 的 busy 文案同一口径） */
function busyMessage(kind: 'pi-update' | 'pkg-install' | 'onboarding' | undefined): string {
  if (kind === 'pi-update') return '正在更新 pi，请等更新结束后再安装'
  if (kind === 'pkg-install') return '正在安装插件，请等安装结束后再安装 pi'
  return '有其它维护作业在执行（更新 pi / 安装插件），请等它结束'
}

export function createOnboardingService(deps: OnboardingDeps): OnboardingService {
  const manual: OnboardingManual = { ...DEFAULT_MANUAL, ...deps.manual }
  const platform = deps.platform
  const now = deps.now ?? ((): Date => new Date())

  let active: ActiveOnboardingJob | undefined
  let sequence = 0

  const nextJobId = (): string => {
    sequence += 1
    return `onboarding-${now().getTime().toString(36)}-${String(sequence)}`
  }

  /** 事件推送：renderer 可能已销毁，事件丢失不影响作业本身 */
  const emit = (event: OnboardingEvent): void => {
    try {
      deps.emit?.(event)
    } catch {
      /* renderer 已销毁 */
    }
  }

  async function locateSafe(explicitPath?: string): Promise<PiSelfCheckStatus> {
    try {
      return await deps.locatePi(explicitPath)
    } catch (error) {
      // 自检本身抛错 = 「不知道」，不是「装坏了」：不能让 UI 把探测故障说成 failed
      return { state: 'unknown', message: `自检失败：${describeError(error)}` }
    }
  }

  async function nodeSafe(): Promise<NodeFact | undefined> {
    try {
      return await deps.probeNode()
    } catch {
      return undefined
    }
  }

  async function readStateSafe(): Promise<OnboardingStateFile | undefined> {
    try {
      return await deps.readState()
    } catch {
      return undefined
    }
  }

  /** 写一次性事实：写不进去（只读盘 / 权限）不该让安装结果作废 */
  async function writeStateSafe(next: OnboardingStateFile): Promise<void> {
    try {
      await deps.writeState?.(next)
    } catch {
      /* 一次性事实只是 UI 提示开关 */
    }
  }

  function toNodeView(fact: NodeFact | undefined): OnboardingNodeView {
    if (fact === undefined) return { found: false }
    return {
      found: true,
      ...(fact.version === undefined ? {} : { version: fact.version }),
      path: fact.path,
      source: fact.source ?? 'path'
    }
  }

  /** npm 定位：默认「node 旁边 → PATH」，单测可整体注入 */
  async function resolveNpmSafe(nodeFact: NodeFact | undefined): Promise<string | undefined> {
    try {
      if (deps.resolveNpm !== undefined) return await deps.resolveNpm(nodeFact)
      return resolveNpmExecutable(platform, nodeFact?.path, deps.env, existsSync, (path) => {
        try {
          return readdirSync(path)
        } catch {
          return []
        }
      })
    } catch {
      return undefined
    }
  }

  /** 读 npm 全局 prefix（失败即 undefined：这条路只用于「常见路径没命中」的兜底） */
  async function readPrefixSafe(
    npmCommand: string,
    nodeFact: NodeFact | undefined
  ): Promise<string | undefined> {
    try {
      if (deps.readNpmPrefix !== undefined) return await deps.readNpmPrefix(npmCommand)
      return await readNpmGlobalPrefix(npmCommand, {
        platform,
        ...(nodeFact === undefined ? {} : { nodePath: nodeFact.path }),
        ...(deps.spawnImpl === undefined ? {} : { spawnImpl: deps.spawnImpl }),
        ...(deps.killTree === undefined ? {} : { killTree: deps.killTree })
      })
    } catch {
      return undefined
    }
  }

  /**
   * 装完之后「到底装上了没有」：**只有 locator 说 `ok` 才算成功**。
   *
   * 顺序：先按 locator 自己的解析找（常见 per-user 安装走这里，只花一次自检）；
   * 找不到才去问 `npm config get prefix`，把 `<prefix>/pi.cmd` 作为显式路径再找一次（R2）。
   * 两次都不 ok 时保留**信息量更大**的那个结论：`failed`（装上了但跑不起来）比
   * `missing`（根本没找到）更该让用户看到。
   */
  async function verifyInstalled(
    npmCommand: string,
    nodeFact: NodeFact | undefined
  ): Promise<PiSelfCheckStatus> {
    const direct = await locateSafe()
    if (direct.state === 'ok') return direct

    const prefix = await readPrefixSafe(npmCommand, nodeFact)
    if (prefix === undefined) return direct

    let best = direct
    for (const candidate of piCandidatesForPrefix(prefix, platform)) {
      const status = await locateSafe(candidate)
      if (status.state === 'ok') return status
      if (status.state === 'failed') best = status
    }
    return best
  }

  /** 取消后的视图：按**当前事实**回到 `missingPi` / `missingNode`（U48-6） */
  function canceledRunResult(nodeFound: boolean, message: string): OnboardingRunResult {
    const facts: OnboardingFacts = { pi: 'missing', nodeFound }
    return {
      accepted: true,
      state: nextOnboardingState('installing', 'install-canceled', facts),
      message
    }
  }

  /** 播种状态（只读；读不出来就当「零形态」，不能因为技能面板拖垮整个引导视图） */
  async function seedStatusSafe(): Promise<OnboardingSeedStatus | undefined> {
    const status = deps.seedStatus
    if (status === undefined) return undefined
    try {
      return await status()
    } catch {
      return undefined
    }
  }

  /**
   * 播种一次，返回一行可推送的日志文案。
   *
   * 三种结局都只体现在日志里：成功给统计，失败给原因，没接线则什么都不说。
   * **不抛错**——装好 pi 已经是成功，技能播种是附加价值（A48-8）。
   */
  async function seedOnce(): Promise<string | undefined> {
    const seed = deps.seedSkills
    if (seed === undefined) return undefined
    try {
      const report = await seed()
      const skipped = report.skippedUserModified.length + report.skippedUserOwned.length
      if (report.status === 'busy') {
        return `内置技能：${report.message ?? '另有维护作业在执行'}，本次未播种`
      }
      if (!report.ok) {
        return `内置技能播种失败（不影响使用）：${report.message ?? '未知原因'}`
      }
      return `内置技能：新增 ${String(report.seeded.length)} 个，更新 ${String(report.upgraded.length)} 个，跳过 ${String(skipped)} 个`
    } catch (error) {
      return `内置技能播种失败（不影响使用）：${describeError(error)}`
    }
  }

  async function state(): Promise<OnboardingStateView> {
    // 只读：不写盘、不 spawn 安装程序；三个探测互不依赖，可并行
    const [pi, nodeFact, file, seed] = await Promise.all([
      locateSafe(),
      nodeSafe(),
      readStateSafe(),
      seedStatusSafe()
    ])
    const facts: OnboardingFacts = { pi: pi.state, nodeFound: nodeFact !== undefined }
    const derived = deriveOnboardingState(facts)
    const running = active

    return {
      // 作业进行中时视图跟着作业走（installing / verifying），否则是机器事实
      state: running === undefined ? derived : running.phase,
      node: toNodeView(nodeFact),
      pi,
      // 播种状态：没接线时恒为零形态，UI 不需要判 undefined
      skills:
        seed === undefined
          ? { seeded: 0, updated: 0, skippedByConflict: 0, suppressed: 0, conflictNames: [] }
          : {
              ...(seed.bundledVersion === undefined ? {} : { bundledVersion: seed.bundledVersion }),
              seeded: seed.installed,
              updated: seed.updated,
              skippedByConflict: seed.skippedByConflict,
              suppressed: seed.suppressed,
              conflictNames: seed.conflictNames,
              ...(seed.lastError === undefined ? {} : { lastError: seed.lastError })
            },
      // 能力位：只有「有 node、没 pi」且当前没有作业时才给一键安装
      canAutoInstall: running === undefined && derived === 'missingPi',
      // 无 node 属 S4：本期 UI 只给手动引导
      canInstallNode: false,
      dismissed: file?.dismissedAt !== undefined,
      ...(running === undefined ? {} : { jobId: running.id }),
      manual
    }
  }

  /**
   * 一键安装（S2：只做 `kind: 'pi'` 这条路径）。
   *
   * 单飞点有两层：本地 `active`（同步段判定，两次点击必分胜负）+ 共享 `maintenanceLock`
   * （与 `pi update` / `pi install` 互斥）。二者都在任何 `await` 之前完成，
   * 所以「连点 5 次」只可能有一个作业起跑（A48-10）。
   */
  async function start(input: OnboardingStartInput): Promise<OnboardingRunResult> {
    if (active !== undefined) {
      return { accepted: false, reason: 'busy', message: '已有引导安装任务在执行，请等它结束' }
    }

    const job: ActiveOnboardingJob = {
      id: nextJobId(),
      phase: 'installing',
      canceled: false,
      settled: false
    }
    active = job

    const lock = deps.lock
    if (lock !== undefined && !lock.tryAcquire('onboarding', job.id)) {
      active = undefined
      return { accepted: false, reason: 'busy', message: busyMessage(lock.holder()?.kind) }
    }

    const release = (): void => {
      job.settled = true
      if (active === job) active = undefined
      // 只有 jobId 的持有者能放锁：迟到的 release 不会把别人的锁放掉
      lock?.release(job.id)
    }

    try {
      // ① 事实：node + pi（与 state() 同一套现算，不读落盘状态）
      const nodeFact = await nodeSafe()
      const pi = await locateSafe()

      if (pi.state === 'ok') {
        release()
        return {
          accepted: false,
          reason: 'not-needed',
          state: 'ready',
          message: `pi 已可用${pi.version === undefined ? '' : `（${pi.version}）`}，不需要安装`
        }
      }
      // `failed` 不自动重装：改机器之前先让用户知道「已经有一份装坏了」
      if (pi.state === 'failed') {
        release()
        return {
          accepted: false,
          reason: 'pi-unhealthy',
          state: 'failed',
          message: `pi 存在但无法执行，不做自动重装：${pi.message ?? '请检查安装是否完整'}`
        }
      }
      // 只有「明确找不到 pi」才装：`unknown`（自检本身没跑通）先让用户重新检测，
      // 不能拿一次探测故障当安装理由（那是把用户的机器当沙盒）
      if (pi.state !== 'missing') {
        release()
        return {
          accepted: false,
          reason: 'not-needed',
          state: 'unknown',
          message: '无法确认 pi 的当前状态，请先点「重新检测」'
        }
      }
      if (nodeFact === undefined || input.kind === 'node') {
        release()
        const noNode = nodeFact === undefined
        return {
          accepted: false,
          reason: noNode ? 'no-node' : 'node-unsupported',
          state: noNode ? 'missingNode' : deriveOnboardingState({ pi: pi.state, nodeFound: true }),
          message: noNode
            ? `没有找到 Node.js（也就没有 npm）。请先安装 Node.js：${manual.nodeUrl}`
            : '自动安装 Node.js 属后续版本；当前请先手动安装 Node.js'
        }
      }

      // 取消可能落在上面的 await 之间：没有任何副作用时直接收尾
      if (job.canceled) {
        release()
        return canceledRunResult(true, '已取消；安装尚未开始')
      }

      const npmCommand = await resolveNpmSafe(nodeFact)
      if (npmCommand === undefined) {
        const message = `找不到 npm（node 所在目录与 PATH 里都没有）。请重装 Node.js，或手动执行：${manual.piCommand}`
        emit({ jobId: job.id, phase: 'failed', message })
        release()
        return { accepted: true, state: 'failed', message, manualCommand: manual.piCommand }
      }
      if (job.canceled) {
        release()
        return canceledRunResult(true, '已取消；安装尚未开始')
      }

      emit({
        jobId: job.id,
        phase: 'started',
        step: 'pi',
        message: `开始安装 ${PINNED_PI_PACKAGE}`
      })
      // 把「我们要执行的到底是什么」原样写进日志：用户能一眼确认不是 latest
      emit({ jobId: job.id, phase: 'log', line: `npm ${piInstallArgs().join(' ')}` })

      const install = (deps.startInstall ?? startPiInstall)({
        jobId: job.id,
        npmCommand,
        platform,
        nodePath: nodeFact.path,
        // 作业日志已由 job-runner 剥 ANSI + 脱敏，直接映射成引导事件
        emit: (event) => {
          if (event.kind !== 'log') return
          emit({ jobId: job.id, phase: 'log', line: event.line })
        },
        ...(deps.spawnImpl === undefined ? {} : { spawnImpl: deps.spawnImpl }),
        ...(deps.killTree === undefined ? {} : { killTree: deps.killTree })
      })
      job.handle = install.handle
      // 取消可能刚好落在「已 spawn 但还没赋句柄」的几微秒里
      if (job.canceled) install.handle.cancel()

      const result = await install.result
      const logTail = tailOf(result.tailBuffer)

      // ② 终态：取消 → 超时 → spawn 层错误 → 非零退出（顺序即优先级）
      if (result.canceled || job.canceled) {
        const message = '已取消；安装可能不完整，建议重跑一次'
        emit({ jobId: job.id, phase: 'canceled', message })
        release()
        return canceledRunResult(true, message)
      }
      if (result.timedOut) {
        const message = '安装超时（超过 10 分钟），已结束进程'
        emit({ jobId: job.id, phase: 'failed', message })
        release()
        return { accepted: true, state: 'failed', message, manualCommand: manual.piCommand }
      }
      if (result.error !== undefined) {
        const message = `无法启动 npm：${describeError(result.error)}`
        emit({ jobId: job.id, phase: 'failed', message })
        release()
        return { accepted: true, state: 'failed', message, manualCommand: manual.piCommand }
      }
      if (result.code !== 0) {
        const message = `npm 安装失败（退出码 ${String(result.code)}）。可手动执行：${manual.piCommand}`
        emit({ jobId: job.id, phase: 'failed', message })
        release()
        return {
          accepted: true,
          state: 'failed',
          message,
          manualCommand: manual.piCommand,
          ...(logTail === undefined ? {} : { logTail })
        }
      }

      // ③ 复检：exit 0 不等于「装好了」，只有 locator 说 ok 才算（A48-2）
      job.phase = 'verifying'
      emit({ jobId: job.id, phase: 'log', line: '安装完成，正在复检 pi…' })
      const verified = await verifyInstalled(npmCommand, nodeFact)

      if (verified.state === 'ok') {
        const previous = (await readStateSafe()) ?? {}
        await writeStateSafe({ ...previous, installedByUs: true })

        // ④ 播种内置技能：显式 await（用户正等着「装好可用」），但失败不阻断
        job.phase = 'seeding'
        emit({ jobId: job.id, phase: 'log', line: 'pi 已就绪，正在播种内置技能…' })
        const seedLine = await seedOnce()
        if (seedLine !== undefined) emit({ jobId: job.id, phase: 'log', line: seedLine })

        const message =
          verified.version === undefined ? 'pi 已安装并就绪' : `pi ${verified.version} 已安装并就绪`
        emit({ jobId: job.id, phase: 'step-done', step: 'pi', message })
        emit({ jobId: job.id, phase: 'done', message })
        release()
        return { accepted: true, state: 'ready', message }
      }

      // 装完还找不到 = 路径 / 权限问题；**不自动重试**（重试只会重复写全局目录）
      const message =
        verified.state === 'failed'
          ? `pi 已安装但自检失败：${verified.message ?? '无法执行 pi'}`
          : `安装命令已成功，但仍找不到 pi（全局安装目录可能不在 PATH，或权限不足）。请重启终端后重试，或手动执行：${manual.piCommand}`
      emit({ jobId: job.id, phase: 'failed', message })
      release()
      return {
        accepted: true,
        state: 'failed',
        message,
        ...(verified.state === 'failed' ? {} : { manualCommand: manual.piCommand }),
        ...(logTail === undefined ? {} : { logTail })
      }
    } catch (error) {
      // 兜底：任何漏网异常都必须收敛成终态视图，且锁一定要放掉
      const message = `安装流程异常：${describeError(error)}`
      emit({ jobId: job.id, phase: 'failed', message })
      release()
      return { accepted: true, state: 'failed', message, manualCommand: manual.piCommand }
    }
  }

  function cancel(): void {
    const job = active
    // 幂等：没有任务 / 已取消 / 已结束都直接返回
    if (job === undefined || job.settled || job.canceled) return
    job.canceled = true
    const handle = job.handle
    // 还没 spawn 时只置标记，由 start() 在各个 await 之间收尾
    if (handle === undefined) return
    emit({ jobId: job.id, phase: 'log', line: '收到取消请求，正在结束安装进程…' })
    // SIGTERM → 2s → SIGKILL（Windows 再补 taskkill /T）全在 job-runner 里
    handle.cancel()
  }

  async function dismiss(): Promise<void> {
    const write = deps.writeState
    if (write === undefined) throw new Error('引导状态存储未接线（writeState 缺失）')
    const previous = (await readStateSafe()) ?? {}
    // 只记「一次性事实」：绝不写当前态，否则用户手工装好 pi 后会被这个标记挡住
    await write({ ...previous, dismissedAt: now().toISOString() })
  }

  /**
   * A48 S3：恢复内置技能（设置页「恢复内置技能」）。
   *
   * **只走 `restoreSkills`**：没有接线时明确报「未接线」，绝不回退到 `seedSkills()` ——
   * 那条路径不带 force，回退就等于又造出「点了按钮什么都不发生」的假成功。
   */
  async function reseed(): Promise<SeedReport> {
    const restore = deps.restoreSkills
    if (restore === undefined) {
      return {
        ok: false,
        status: 'error',
        seeded: [],
        upgraded: [],
        skippedUserModified: [],
        skippedUserOwned: [],
        suppressed: [],
        unchanged: [],
        failed: [],
        recovered: [],
        agentDir: '',
        message: '内置技能恢复未接线（restoreSkills 缺失）'
      }
    }
    return restore()
  }

  return {
    state,
    start,
    cancel,
    dismiss,
    reseed,
    isRunning: () => active !== undefined,
    activeJobId: () => active?.id
  }
}
