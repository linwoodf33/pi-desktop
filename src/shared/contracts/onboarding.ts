import { z } from 'zod'

import { piSelfCheckStatusSchema } from './types'

/**
 * 首次使用引导（onboarding）契约 —— A48。
 *
 * 边界（S1 只读版）：
 * - 这里的 `state` 是**现算**的机器事实（不落盘为「当前态」），所以「用户手动装好 pi
 *   后重启应用」不会因为我们记着 `missingPi` 而卡住；
 * - 落盘的只有「一次性事实」：`dismissedAt` / `installedByUs`（见 `onboardingStateFileSchema`）；
 * - `installing` / `verifying` / `seeding` 三个态**本期不会出现**（没有安装入口），
 *   但类型里先占位，避免 S2/S4 改契约。
 */

/** 引导状态机的全部状态（S1 只会产出 unknown/ready/missingNode/missingPi/failed） */
export const ONBOARDING_STATES = [
  'unknown',
  'checking',
  'ready',
  'missingNode',
  'missingPi',
  'installing',
  'verifying',
  'seeding',
  'failed'
] as const

export const onboardingStateNameSchema = z.enum(ONBOARDING_STATES)

export type OnboardingStateName = z.infer<typeof onboardingStateNameSchema>

/**
 * node 探测结果（只读）。
 *
 * `source` 区分「系统 PATH 里找到的」与「我们装在 <userData>/node 的私有运行时」——
 * 后者属于 S4，本期只会出现 `path`。
 */
export const onboardingNodeViewSchema = z.object({
  found: z.boolean(),
  version: z.string().optional(),
  path: z.string().optional(),
  source: z.enum(['path', 'private']).optional()
})

export type OnboardingNodeView = z.infer<typeof onboardingNodeViewSchema>

/**
 * 内置技能播种摘要。
 *
 * S1 全程为零（播种是 S3），但面板要能直接渲染，所以先给出稳定的空形态，
 * 而不是让 UI 到处判 `undefined`。
 */
export const onboardingSkillsViewSchema = z.object({
  bundledVersion: z.string().optional(),
  seeded: z.number().int().min(0),
  updated: z.number().int().min(0),
  /** 用户改过 / 用户自建同名而被跳过的数量 */
  skippedByConflict: z.number().int().min(0),
  /** 被 tombstone 抑制的数量（用户主动删掉的内置技能） */
  suppressed: z.number().int().min(0),
  conflictNames: z.array(z.string()),
  lastError: z.string().optional()
})

export type OnboardingSkillsView = z.infer<typeof onboardingSkillsViewSchema>

/**
 * 手动安装说明（S1 面板的主要输出）。
 *
 * 为什么由主进程给字符串，而不是 renderer 拼：
 * 包名与版本 pin 是「我们认定要装的东西」，S2 的一键安装用的是同一份 pin；
 * 两处各写一遍就会出现「点按钮装 1.2.3、手动命令装 latest」的分裂。
 */
export const onboardingManualSchema = z.object({
  /** 要装的 npm 包名（含版本时形如 `name@1.2.3`） */
  piPackage: z.string(),
  /** 可直接粘贴到终端执行的命令（整行，不由客户端拼 shell） */
  piCommand: z.string(),
  /** 官方下载页（无 node 时的唯一去处） */
  nodeUrl: z.string(),
  /** pi 自身的文档 / 安装说明 */
  docsUrl: z.string()
})

export type OnboardingManual = z.infer<typeof onboardingManualSchema>

/**
 * `onboarding:state` 出参（也是 `evt:onboarding` 终态后被重新拉取的视图）。
 *
 * `canAutoInstall` / `canInstallNode` 在 S1 **恒为 false**：本期没有任何执行入口
 * （不下载、不跑 npm、不装 node），UI 只能给手动引导。S2/S4 接上安装能力后才会变 true。
 */
export const onboardingStateViewSchema = z.object({
  state: onboardingStateNameSchema,
  node: onboardingNodeViewSchema,
  /** 直接复用 pi 自检的三态视图（ok/missing/failed/unknown），与设置页同源 */
  pi: piSelfCheckStatusSchema,
  skills: onboardingSkillsViewSchema,
  canAutoInstall: z.boolean(),
  canInstallNode: z.boolean(),
  dismissed: z.boolean(),
  jobId: z.string().optional(),
  manual: onboardingManualSchema
})

export type OnboardingStateView = z.infer<typeof onboardingStateViewSchema>

/**
 * 落盘的「一次性事实」（默认 `<userData>/onboarding.json`）。
 *
 * 只有这两类字段：**不记录当前态**。否则用户手工装好 pi 后重启，界面仍会显示
 * `missingPi`（状态必须能从机器事实重算）。
 */
export const onboardingStateFileSchema = z.object({
  /** 用户点过「以后再说」：只影响是否自动弹出，不影响任何能力 */
  dismissedAt: z.string().optional(),
  /** 这台机器上的 pi 是我们装的（S2 写入，用于「我们装的才提供卸载」） */
  installedByUs: z.boolean().optional()
})

export type OnboardingStateFile = z.infer<typeof onboardingStateFileSchema>

/**
 * 引导过程事件（`evt:onboarding`）—— 与 A34 / A37 的事件同构，
 * 便于复用同一套日志组件（`packages.ts` 头注释的同一口径）。
 *
 * 所有 `line` 都已在主进程 `stripAnsi` + 脱敏 + 截断（复用 `job-runner` 的实现，
 * 不复制）。S1 不产生任何事件（没有作业），通道先接好，S2 直接开始推。
 */
export const onboardingEventSchema = z.discriminatedUnion('phase', [
  z.object({
    jobId: z.string(),
    phase: z.literal('started'),
    step: z.enum(['node', 'pi']),
    message: z.string()
  }),
  z.object({
    jobId: z.string(),
    phase: z.literal('log'),
    line: z.string()
  }),
  z.object({
    jobId: z.string(),
    phase: z.literal('progress'),
    step: z.enum(['node', 'pi']),
    receivedBytes: z.number().int().min(0),
    totalBytes: z.number().int().min(0).optional()
  }),
  z.object({
    jobId: z.string(),
    phase: z.literal('step-done'),
    step: z.enum(['node', 'pi']),
    message: z.string()
  }),
  z.object({
    jobId: z.string(),
    phase: z.literal('done'),
    message: z.string()
  }),
  z.object({
    jobId: z.string(),
    phase: z.literal('failed'),
    message: z.string()
  }),
  z.object({
    jobId: z.string(),
    phase: z.literal('canceled'),
    message: z.string()
  })
])

export type OnboardingEvent = z.infer<typeof onboardingEventSchema>

/**
 * `onboarding:start` 入参（S2 才接线；S1 只白名单化通道 + 校验形态）。
 *
 * `kind: 'node'` 表示「只装私有 Node」，`'pi'` 表示「只装 pi」，`'auto'` 由状态机决定。
 * `allowSystemNode` 明确表达「允许用系统 node 而不是装私有运行时」，默认不允许 —
 * 在用户机器上偷偷跑系统 node 会让「装出来能不能用」依赖我们没验证过的环境。
 */
export const onboardingStartInputSchema = z
  .object({
    kind: z.enum(['auto', 'pi', 'node']),
    allowSystemNode: z.boolean().optional()
  })
  .strict()

export type OnboardingStartInput = z.infer<typeof onboardingStartInputSchema>

/**
 * `onboarding:start` 的出参（A48 S2）。
 *
 * 两种形态混在一个对象里，是因为 UI 需要的信息都在这里，而**错误码**属 IPC 层：
 * - `accepted: true`：作业跑完了，`state` 是终态（`ready` / `failed`）或取消后的回落态；
 * - `accepted: false`：作业**没有**起跑（busy / 已经是 ready / 没 node / pi 已装坏），
 *   `reason` 说明为什么，`message` 给用户看。
 *
 * `manualCommand` 只在「装不成功」时出现：就是我们写进 `manual.piCommand` 的那一条，
 * 用户可以直接粘贴（与一键安装用同一份 pin）。
 */
export const onboardingRunResultSchema = z.object({
  accepted: z.boolean(),
  reason: z.enum(['busy', 'not-needed', 'pi-unhealthy', 'no-node', 'node-unsupported']).optional(),
  /** 终态（`accepted: false` 时也可能带：比如「已经是 ready」） */
  state: onboardingStateNameSchema.optional(),
  message: z.string(),
  /** 失败时的手动兜底命令（可复制） */
  manualCommand: z.string().optional(),
  /** 失败时的日志尾部（已 stripAnsi + 脱敏） */
  logTail: z.string().optional()
})

export type OnboardingRunResult = z.infer<typeof onboardingRunResultSchema>
