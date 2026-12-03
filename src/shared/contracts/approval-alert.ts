/**
 * 审批提醒注册表 + 决策纯函数（单一真源，A45）。
 *
 * 为什么单独一个文件：提醒是「产品策略」（什么情况下抢用户注意力），
 * 与 Electron 的副作用执行完全分离后才能被 unit 直接覆盖。
 * 本文件**零 Electron import**：主进程服务（`src/main/services/approval-alert.ts`）
 * 只负责把这里返回的动作序列映射成 `BrowserWindow` / `Notification` 调用。
 *
 * 决策顺序见 `decideApprovalAlert`：设置档 → 本窗口已聚焦 → 去重 → 冷却 → 全屏降级。
 */

/** 可选提醒档位（顺序即设置页选项顺序） */
export const APPROVAL_ALERT_MODES = ['focus', 'notify', 'off'] as const
export type ApprovalAlertMode = (typeof APPROVAL_ALERT_MODES)[number]

/** 默认档：审批是阻塞式的（agent 停在原地等 120s），默认必须把窗口拉回来 */
export const DEFAULT_APPROVAL_ALERT_MODE: ApprovalAlertMode = 'focus'

/** 设置页选项文案（D6） */
export const APPROVAL_ALERT_MODE_LABELS: Record<ApprovalAlertMode, string> = {
  focus: '跳回窗口并提醒（默认）',
  notify: '只提醒，不切窗口',
  off: '不提醒'
}

/** 冷却窗口：三连审批不反复抢焦点（D4） */
export const APPROVAL_ALERT_COOLDOWN_MS = 20_000

/**
 * 未知值回落默认档（主进程合并补丁 + 设置页回填都用它）。
 *
 * 与 `normalizeChatFontSize` 同风格：不做大小写折叠（`'FOCUS'` 也算未知）。
 */
export function normalizeApprovalAlertMode(value: unknown): ApprovalAlertMode {
  return typeof value === 'string' && (APPROVAL_ALERT_MODES as readonly string[]).includes(value)
    ? (value as ApprovalAlertMode)
    : DEFAULT_APPROVAL_ALERT_MODE
}

/** 窗口存在性 / 可见性快照（主进程从 BrowserWindow 逐项读出） */
export interface WindowFacts {
  exists: boolean
  destroyed: boolean
  minimized: boolean
  visible: boolean
  focused: boolean
}

/** 五态前台判定 */
export type WindowPresence = 'none' | 'minimized' | 'hidden' | 'focused' | 'unfocused'

/**
 * 判定顺序**不能换**（D1）：
 *
 * 1. 不存在 / 已销毁 → `none`
 * 2. 最小化 → `minimized`（先于 visible：部分平台对最小化窗口 `isVisible()` 返回 false，
 *    顺序颠倒会把最小化误判成隐藏）
 * 3. 不可见 → `hidden`（`show:false` 首帧、未来托盘）
 * 4. 有焦点 → `focused`
 * 5. 其余 → `unfocused`
 */
export function classifyWindowPresence(facts: WindowFacts): WindowPresence {
  if (!facts.exists || facts.destroyed) return 'none'
  if (facts.minimized) return 'minimized'
  if (!facts.visible) return 'hidden'
  if (facts.focused) return 'focused'
  return 'unfocused'
}

/** 提醒动作（由主进程服务映射成副作用） */
export type AlertAction =
  'restore' | 'show' | 'focus' | 'flash' | 'notify' | 'stopFlash' | 'closeNotification'

export interface AlertDecisionInput {
  presence: WindowPresence
  mode: ApprovalAlertMode
  /** 本 requestId 已经提醒过（去重） */
  alreadyAlerted: boolean
  /** 距上次提醒 < `APPROVAL_ALERT_COOLDOWN_MS`（只压制新动作） */
  coolingDown: boolean
  /** 当前未决审批总数（>1 时通知文案追加「另有 N 条」） */
  pendingCount: number
  /** 自身窗口处于全屏（全屏时不抢窗口，只 flash + notify） */
  selfFullScreen: boolean
}

/**
 * 决策表（D2，5×3）：
 *
 * ```text
 * presence   | focus                              | notify        | off
 * focused    | []                                 | []            | []
 * unfocused  | focus, flash, notify               | flash, notify | []
 * minimized  | restore, show, focus, flash, notify| flash, notify | []
 * hidden     | show, focus, notify                | notify        | []
 * none       | notify                             | notify        | []
 * ```
 *
 * `focused` 返回空数组是刻意的：用户就在窗口里，弹窗已经出现，再闪/再通知都是噪音。
 */
function baseActions(
  presence: Exclude<WindowPresence, 'focused'>,
  mode: Exclude<ApprovalAlertMode, 'off'>
): readonly AlertAction[] {
  if (mode === 'notify') {
    // 只提醒不切窗口：最小化 / 失焦都只闪 + 通知，留给用户自己决定要不要跳回来。
    // `hidden`（不可见但未最小化）闪任务栏没有意义 —— 没有任务栏按钮可闪，只发通知。
    return presence === 'unfocused' || presence === 'minimized' ? ['flash', 'notify'] : ['notify']
  }
  switch (presence) {
    case 'unfocused':
      // focus 永远与 flash 成对：Windows 前台锁可能拒绝抢前台，闪烁是兜底（D2）
      return ['focus', 'flash', 'notify']
    case 'minimized':
      return ['restore', 'show', 'focus', 'flash', 'notify']
    case 'hidden':
      return ['show', 'focus', 'notify']
    case 'none':
      return ['notify']
  }
}

/**
 * 纯函数：只回答「该做哪些动作」，不看时间、不碰 Electron。
 *
 * 短路顺序即优先级：
 * 1. `off` → 什么都不做
 * 2. 窗口已聚焦 → 什么都不做
 * 3. 同一 requestId 已提醒过 → 什么都不做
 * 4. 冷却中 → 什么都不做（已在闪的任务栏会自己继续闪）
 * 5. 全屏 → 去掉 `restore/show/focus`，只留 `flash + notify`
 */
export function decideApprovalAlert(input: AlertDecisionInput): readonly AlertAction[] {
  if (input.mode === 'off') return []
  if (input.presence === 'focused') return []
  if (input.alreadyAlerted) return []
  if (input.coolingDown) return []

  const base = baseActions(input.presence, input.mode)
  if (!input.selfFullScreen) return base
  // 全屏下 restore() 会破坏用户的展示状态；focus 也可能仍被前台锁拒绝
  return base.filter((action) => action !== 'restore' && action !== 'show' && action !== 'focus')
}

export type ResolveAction = 'stopFlash' | 'closeNotification'

/**
 * 审批收尾要做的动作（回答 / 超时 / 取消 共用）。
 *
 * 写成函数而不是让各处各写一份，是为了让「收尾必须关通知」有测试锚点：
 * Windows 的 `flashFrame(true)` 不会自己停，漏掉会留下「关了应用任务栏还在闪」。
 */
export function decideApprovalResolved(): readonly ResolveAction[] {
  return ['stopFlash', 'closeNotification']
}
