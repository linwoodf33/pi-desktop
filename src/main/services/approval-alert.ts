import { basename } from 'node:path'

import type { BrowserWindow } from 'electron'

import {
  APPROVAL_ALERT_COOLDOWN_MS,
  classifyWindowPresence,
  decideApprovalAlert,
  decideApprovalResolved,
  type AlertAction,
  type ApprovalAlertMode,
  type WindowFacts
} from '../../shared/contracts/approval-alert'
import { classifyExtUi } from '../../shared/contracts/permission'
import type { ExtUiEvent } from '../../shared/contracts/types'

/**
 * 审批提醒执行器（A45，D8）。
 *
 * 职责只有「把 `decideApprovalAlert` 的动作映射成 Electron 副作用」，判定全在 shared 纯函数里。
 *
 * 硬约束：
 * - **提醒失败绝不能让审批本身失败**：全部副作用包 try/catch，最坏退回改动前的行为
 *   （只能靠 renderer 里的弹窗）；
 * - 同一 requestId 只提醒一次（`evt:extui` 可能因重连 / resume 重发）；
 * - 每个 requestId 自设 `timeoutMs + 5s` 兜底定时器（renderer 崩溃时收不到 respond）；
 * - 全局最多一个系统通知（三连审批不该堆三张 Toast）；
 * - 「停闪」有四个入口：`onResolved` / 兜底定时器 / `onWindowFocus` / `dispose`。
 */

export interface ApprovalAlertInput {
  sessionKey: string
  requestId: string
  tool: string
  summary: string
  timeoutMs: number
  /** 工作目录（用于通知里区分任务），可为 undefined */
  workspace?: string
}

export interface ApprovalAlerter {
  /** 由 index.ts 的 emit 闭包调用（`evt:extui`） */
  onExtUi(event: ExtUiEvent, workspace: string | undefined): void
  /** 回答 / 超时 / 取消 / 会话销毁 时调用 */
  onResolved(requestId: string): void
  /** 窗口 focus 事件：立刻 stopFlash（用户回来了） */
  onWindowFocus(): void
  /** 退出 / 窗口销毁 */
  dispose(): void
}

export interface ApprovalAlerterDeps {
  window: () => BrowserWindow | null
  mode: () => ApprovalAlertMode
  notify: (input: {
    title: string
    body: string
    onClick: () => void
  }) => { close(): void } | undefined
  now?: () => number
}

/** 通知标题（E2E 断言锚点） */
export const NOTIFICATION_TITLE = 'pi-desktop：等待工具审批'

/** 去重条目的 TTL 兜底（正常路径由 onResolved 删除）：防止极端情况下 Map 无限增长 */
const ALERTED_TTL_MS = 5 * 60_000
/** 兜底定时器在扩展侧超时之后的余量 */
const FLASH_FALLBACK_EXTRA_MS = 5_000
/** 通知正文上限：避免巨大命令刷屏 */
const BODY_LIMIT = 120

interface AlertedEntry {
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

/** 通知正文：`tool · summary` + 工作目录末段 + （另有 N 条待审批） */
function notificationBody(input: ApprovalAlertInput, pendingCount: number): string {
  const head = input.summary.length > 0 ? `${input.tool} · ${input.summary}` : input.tool
  const workspace =
    input.workspace === undefined || input.workspace.length === 0 ? '' : basename(input.workspace)
  const extra = pendingCount > 1 ? `（另有 ${String(pendingCount - 1)} 条待审批）` : ''
  const body = workspace.length > 0 ? `${head}\n${workspace}${extra}` : `${head}${extra}`
  return body.length > BODY_LIMIT ? `${body.slice(0, BODY_LIMIT - 1)}…` : body
}

export function createApprovalAlerter(deps: ApprovalAlerterDeps): ApprovalAlerter {
  const now = deps.now ?? Date.now
  /** requestId → 登记（去重 + 兜底定时器） */
  const alerted = new Map<string, AlertedEntry>()
  let lastAlertAt = 0
  let notification: { close(): void } | undefined

  function currentWindow(): BrowserWindow | null {
    try {
      return deps.window()
    } catch {
      return null
    }
  }

  function factsOf(win: BrowserWindow | null): WindowFacts {
    if (win === null) {
      return { exists: false, destroyed: true, minimized: false, visible: false, focused: false }
    }
    try {
      return {
        exists: true,
        destroyed: win.isDestroyed(),
        minimized: win.isMinimized(),
        visible: win.isVisible(),
        focused: win.isFocused()
      }
    } catch {
      return { exists: false, destroyed: true, minimized: false, visible: false, focused: false }
    }
  }

  function selfFullScreen(win: BrowserWindow | null): boolean {
    if (win === null) return false
    try {
      return win.isFullScreen()
    } catch {
      return false
    }
  }

  function closeNotification(): void {
    const current = notification
    notification = undefined
    if (current === undefined) return
    try {
      current.close()
    } catch {
      /* 通知已被系统回收：忽略 */
    }
  }

  function notifyNow(input: ApprovalAlertInput, pendingCount: number): void {
    // 全局最多一个通知实例：先关旧的
    closeNotification()
    let created: { close(): void } | undefined
    try {
      created = deps.notify({
        title: NOTIFICATION_TITLE,
        body: notificationBody(input, pendingCount),
        onClick: () => {
          const target = currentWindow()
          if (target === null) return
          try {
            target.show()
            if (target.isMinimized()) target.restore()
            target.focus()
          } catch {
            /* 点击回调里窗口已销毁：忽略 */
          }
        }
      })
    } catch {
      // 通知不可用（系统权限 / 专注助手）时静默跳过：任务栏闪烁才是兜底（D5）
      created = undefined
    }
    notification = created
  }

  function perform(
    action: AlertAction,
    win: BrowserWindow | null,
    info?: { input: ApprovalAlertInput; pendingCount: number }
  ): void {
    try {
      switch (action) {
        case 'restore':
          win?.restore()
          break
        case 'show':
          win?.show()
          break
        case 'focus':
          win?.focus()
          break
        case 'flash':
          win?.flashFrame(true)
          break
        case 'stopFlash':
          win?.flashFrame(false)
          break
        case 'notify':
          if (info !== undefined) notifyNow(info.input, info.pendingCount)
          break
        case 'closeNotification':
          closeNotification()
          break
      }
    } catch {
      /* 提醒是尽力而为：任何一步失败都不能影响审批链路 */
    }
  }

  function clearEntry(requestId: string): boolean {
    const entry = alerted.get(requestId)
    if (entry === undefined) return false
    alerted.delete(requestId)
    // `clearTimeout` 对任意参数都是安全的（已触发 / 已清理的定时器也接受），不需要 try/catch：
    // 这里再包一层只会把真实缺陷藏起来
    clearTimeout(entry.timer)
    return true
  }

  function prune(): void {
    const timestamp = now()
    for (const id of [...alerted.keys()]) {
      const entry = alerted.get(id)
      if (entry === undefined) continue
      if (entry.expiresAt > timestamp) continue
      clearEntry(id)
    }
  }

  function onResolved(requestId: string): void {
    try {
      // 没提醒过的请求不需要收尾（否则会误停别的请求的闪烁）
      if (!clearEntry(requestId)) return
      const win = currentWindow()
      for (const action of decideApprovalResolved()) perform(action, win)
    } catch {
      /* 同上：收尾失败不影响审批 */
    }
  }

  function onExtUi(event: ExtUiEvent, workspace: string | undefined): void {
    try {
      // extension_ui_cancel：pi 撤销了请求（扩展侧超时兜底 / 会话关闭）→ 直接当收尾
      if (event.request['type'] === 'extension_ui_cancel') {
        const id = event.request['id']
        if (typeof id === 'string' && id.length > 0) onResolved(id)
        return
      }

      const classified = classifyExtUi(event)
      // 非审批（版本握手 / 其他扩展的 UI 请求）不提醒
      if (classified.kind !== 'approval') return

      const request = classified.request
      prune()
      const input: ApprovalAlertInput = {
        sessionKey: event.sessionKey,
        requestId: request.requestId,
        tool: request.meta.tool,
        summary: request.meta.summary,
        timeoutMs: request.timeoutMs,
        ...(workspace === undefined ? {} : { workspace })
      }

      const alreadyAlerted = alerted.has(request.requestId)
      if (!alreadyAlerted) {
        // 兜底：renderer 崩溃 / 会话销毁时收不到 respond，定时器负责停闪 + 关通知
        const timer = setTimeout(() => {
          onResolved(request.requestId)
        }, request.timeoutMs + FLASH_FALLBACK_EXTRA_MS)
        timer.unref?.()
        alerted.set(request.requestId, { expiresAt: now() + ALERTED_TTL_MS, timer })
      }

      const win = currentWindow()
      const actions = decideApprovalAlert({
        presence: classifyWindowPresence(factsOf(win)),
        mode: deps.mode(),
        alreadyAlerted,
        coolingDown: now() - lastAlertAt < APPROVAL_ALERT_COOLDOWN_MS,
        pendingCount: alerted.size,
        selfFullScreen: selfFullScreen(win)
      })
      // 冷却 / 已聚焦 / off：不产生动作，但仍登记（计数与收尾要准）
      if (actions.length === 0) return
      for (const action of actions) {
        perform(action, win, { input, pendingCount: alerted.size })
      }
      lastAlertAt = now()
    } catch {
      /* 提醒失败退回改动前的行为：弹窗仍在 renderer 里 */
    }
  }

  function onWindowFocus(): void {
    try {
      currentWindow()?.flashFrame(false)
    } catch {
      /* 窗口已销毁：忽略 */
    }
  }

  function dispose(): void {
    try {
      for (const id of [...alerted.keys()]) clearEntry(id)
      const win = currentWindow()
      for (const action of decideApprovalResolved()) perform(action, win)
    } catch {
      /* 退出路径不抛异常 */
    }
  }

  return { onExtUi, onResolved, onWindowFocus, dispose }
}
