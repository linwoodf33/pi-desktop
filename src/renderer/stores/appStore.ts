import { create } from 'zustand'

import { DEFAULT_CHAT_FONT_SIZE, type ChatFontSizeId } from '../../shared/contracts/chat-font'
import type { AppConfigView, BootState, PiSelfCheckStatus } from '../../shared/contracts/types'
import type { PiApi } from '../../shared/contracts/api'
import type { Result } from '../../shared/contracts/result'

/**
 * 桥接探测结果：M1 用它验证 preload → main IPC 通路是否真的打通。
 * `error` 只保留错误码与消息，不放大对象（renderer 不记录敏感数据）。
 */
export type BridgeStatus =
  | { phase: 'idle' }
  | { phase: 'probing' }
  | { phase: 'ok'; boot: BootState; sessionCount: number }
  | { phase: 'error'; code: string; message: string }

export interface AppStore {
  bridge: BridgeStatus
  /** 当前生效的偏好（`app:getBoot` 初值 + `config:update` 回写） */
  config: AppConfigView | undefined
  /** 属性式函数类型：避免 unbound-method（store 方法会被解构使用） */
  probeBridge: () => Promise<void>
  setConfig: (config: AppConfigView) => void
  /**
   * A44：设置页里**未保存**的字号预览（undefined = 直接用 `config.chatFontSize`）。
   *
   * 为什么走 store 而不是让面板自己写 DOM：`--chat-font-size` 只能有一个写入者
   * （App 顶层的 `useAppliedChatFont`），否则面板关闭后变量会残留。
   */
  chatFontPreview: ChatFontSizeId | undefined
  setChatFontPreview: (size: ChatFontSizeId | undefined) => void
  /**
   * 回写一次自检结果（A12 收口 / A48 竞态修正）。
   *
   * 为什么需要：`piStatus` 原本只在 `app:getBoot` 里取一次，而主进程的启动自检是
   * **异步**的（`void piLocator.locate(...)`），renderer 探测经常早于自检完成 → 头部
   * 一直显示 `pi unknown`；用户点「定位 pi」明明自检通过，界面也毫无变化（既没有
   * 「已就绪」，也没有提示），A12 的「三步内解除阻塞」实际卡在第一步。
   *
   * 现在主进程会在每次自检完成时推 `evt:piStatus`（见 `lib/client.ts` 的订阅），
   * 这里负责把它折进 `boot.piStatus` —— 与 `app:getBoot` 是**同一个真源**
   * （主进程 `piLocator.status()`）的两次读取，后到的覆盖先到的。
   *
   * 语义边界：只更新**已有** boot 视图；桥接未就绪时**不伪造 boot**，而是把这条推送
   * 暂存起来，等 `probeBridge()` 落地成 `ok` 后合并（A48 回归：自检快于首次探测时，
   * 首探拿到的仍是 `unknown` 快照，丢掉这条推送就会永久停在 `unknown`）。
   */
  setPiStatus: (piStatus: PiSelfCheckStatus) => void
}

export interface BridgeProbeDeps {
  /** 便于单测注入；生产环境取 globalThis.pi（preload 注入） */
  api?: PiApi | undefined
}

/** 读取 preload 暴露的 `window.pi`；类型上用 globalThis 访问，避免依赖 DOM 库 */
function getGlobalPi(): PiApi | undefined {
  return (globalThis as { pi?: PiApi }).pi
}

/**
 * 探测 preload 桥接：调用一次 `app:getBoot` 与 `session:list`（架构文档 §5.4）。
 *
 * 返回纯数据，由 store 保存；这里不触碰 React，便于单测。
 */
export async function runBridgeProbe(deps: BridgeProbeDeps = {}): Promise<BridgeStatus> {
  const api = 'api' in deps ? deps.api : getGlobalPi()

  if (!api) {
    return {
      phase: 'error',
      code: 'NO_BRIDGE',
      message: 'window.pi 不存在：preload 未加载或 contextIsolation 配置异常'
    }
  }

  try {
    const boot: Result<BootState> = await api.app.getBoot()
    if (!boot.ok) {
      return { phase: 'error', code: boot.error.code, message: boot.error.message }
    }

    const sessions = await api.session.list()
    if (!sessions.ok) {
      return { phase: 'error', code: sessions.error.code, message: sessions.error.message }
    }

    return { phase: 'ok', boot: boot.data, sessionCount: sessions.data.items.length }
  } catch (error) {
    return {
      phase: 'error',
      code: 'IPC_FAILED',
      message: error instanceof Error ? error.message : '未知的 IPC 失败'
    }
  }
}

/**
 * zustand store（§5.5 stores 的 M1 最小版本）。
 * 只保存桥接探测状态；会话/运行态 store 从 M3 起逐步加入。
 */
export function createAppStore(probe: () => Promise<BridgeStatus> = () => runBridgeProbe()) {
  /**
   * 桥接尚未 `ok` 时收到的自检推送（A48 竞态修正）。
   *
   * 时序：`subscribeEvents()` → `probeBridge()`，而主进程自检可能在这两者之间的任意时刻
   * 完成。此时 `bridge` 还是 `probing`，直接 `set` 会无可写的 boot；若丢弃这条推送，
   * 首探的 `app:getBoot` 快照又恰好停在 `unknown`，界面就再也翻不了身。
   * 所以先暂存，`probeBridge()` 落地时合并（推送晚于 getBoot 的读，取它更可靠）。
   */
  let pendingPiStatus: PiSelfCheckStatus | undefined

  return create<AppStore>()((set, get) => ({
    bridge: { phase: 'idle' },
    config: undefined,
    chatFontPreview: undefined,
    probeBridge: async () => {
      set({ bridge: { phase: 'probing' } })
      const next = await probe()
      // 推送与 getBoot 是同一真源的两次读取：推送晚于这次读时它才是更新值，
      // 更早时两者本就相同 —— 所以合并永远取到较新的那份，不会倒退。
      // 唯一例外：`unknown`（「尚未自检」）不代表新事实，不覆盖探测到的任何结论。
      const buffered =
        pendingPiStatus === undefined || pendingPiStatus.state === 'unknown'
          ? undefined
          : pendingPiStatus
      const merged: BridgeStatus =
        next.phase === 'ok' && buffered !== undefined
          ? { ...next, boot: { ...next.boot, piStatus: buffered } }
          : next
      pendingPiStatus = undefined
      set({
        bridge: merged,
        ...(merged.phase === 'ok' ? { config: merged.boot.config } : {})
      })
    },
    setConfig: (config) => {
      set({ config })
    },
    setChatFontPreview: (size) => {
      set({ chatFontPreview: size })
    },
    setPiStatus: (piStatus) => {
      const current = get().bridge
      if (current.phase !== 'ok') {
        // 不伪造 boot：先暂存，等 probeBridge() 落地后再合并。
        // `unknown` 不是新事实（只是「还没自检」），暂存它只会盖掉探测到的结论
        pendingPiStatus = piStatus.state === 'unknown' ? undefined : piStatus
        return
      }
      pendingPiStatus = undefined
      set({ bridge: { ...current, boot: { ...current.boot, piStatus } } })
    }
  }))
}

export const useAppStore = createAppStore()

/**
 * A46：对话字号档位的唯一表达式。
 *
 * 头部快捷控件、设置页下拉、`--chat-font-size` 的写入来源（App）共用它，
 * 避免同一表达式写四份后漂移。优先级：未保存预览 > 已保存配置 > 默认中档。
 */
export function selectChatFontLevel(
  state: Pick<AppStore, 'chatFontPreview' | 'config'>
): ChatFontSizeId {
  return state.chatFontPreview ?? state.config?.chatFontSize ?? DEFAULT_CHAT_FONT_SIZE
}
