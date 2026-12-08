import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type {
  OnboardingEvent,
  OnboardingManual,
  OnboardingNodeView,
  OnboardingStateFile,
  OnboardingStateName,
  OnboardingStateView
} from '../../shared/contracts/onboarding'
import { onboardingStateFileSchema } from '../../shared/contracts/onboarding'
import type { PiSelfCheckStatus } from '../../shared/contracts/types'

import { redactLine, stripAnsi } from './job-runner'
import type { MaintenanceLock } from './maintenance-lock'
import { resolveNodeExecutable } from './pi-locator'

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
  /** pi 自检（复用 `piLocator.locate()`；单测注入假实现） */
  locatePi: () => Promise<PiSelfCheckStatus>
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
  /** 维护锁（S1 只用于 `isRunning()` 上报；S2 的 start() 靠它单飞） */
  lock?: MaintenanceLock
  /** 手动安装说明的覆盖点（测试 / 企业定制）；缺省用内置 pin 文案 */
  manual?: Partial<OnboardingManual>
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
  isRunning(): boolean
  activeJobId(): string | undefined
}

/* ------------------------------------------------------------------ *
 * 默认实现（可注入替换）
 * ------------------------------------------------------------------ */

/** 默认 npm 包名；S2 会从 `resources/onboarding.json` 读 pin 版本，这里保持同一常量 */
export const DEFAULT_PI_PACKAGE = '@earendil-works/pi-coding-agent'

const DEFAULT_MANUAL: OnboardingManual = {
  piPackage: DEFAULT_PI_PACKAGE,
  piCommand: `npm i -g --ignore-scripts ${DEFAULT_PI_PACKAGE}`,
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

export function createOnboardingService(deps: OnboardingDeps): OnboardingService {
  const manual: OnboardingManual = { ...DEFAULT_MANUAL, ...deps.manual }

  async function locateSafe(): Promise<PiSelfCheckStatus> {
    try {
      return await deps.locatePi()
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

  function toNodeView(fact: NodeFact | undefined): OnboardingNodeView {
    if (fact === undefined) return { found: false }
    return {
      found: true,
      ...(fact.version === undefined ? {} : { version: fact.version }),
      path: fact.path,
      source: fact.source ?? 'path'
    }
  }

  async function state(): Promise<OnboardingStateView> {
    // 只读：不写盘、不 spawn 安装程序；两个探测互不依赖，可并行
    const [pi, nodeFact, file] = await Promise.all([locateSafe(), nodeSafe(), readStateSafe()])
    const facts: OnboardingFacts = { pi: pi.state, nodeFound: nodeFact !== undefined }
    const derived = deriveOnboardingState(facts)

    return {
      state: derived,
      node: toNodeView(nodeFact),
      pi,
      // 播种是 S3：本期恒为零形态，UI 不需要判 undefined
      skills: { seeded: 0, updated: 0, skippedByConflict: 0, suppressed: 0, conflictNames: [] },
      // S1 没有任何安装入口：能力位一律 false（UI 只给手动说明）
      canAutoInstall: false,
      canInstallNode: false,
      dismissed: file?.dismissedAt !== undefined,
      manual
    }
  }

  return {
    state,
    // S1 没有安装入口 → 永远不忙。S2 的 start() 会改为问 deps.lock / 自己的 active 作业。
    isRunning: () => false,
    activeJobId: () => undefined
  }
}
