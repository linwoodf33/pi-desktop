/**
 * 「定位」跳转的跨栏桥（A42-R §3.2 行内定位 / A42 §6）。
 *
 * 为什么需要它：任务段在**右栏**（`features/artifacts/Artifacts.tsx`），而滚动容器
 * （`.pane__scroll`）与虚拟滚动控制（`timelineControls.scrollToTurn`）在**中栏**
 * （`features/chat/Conversation.tsx`）。两者是 grid 的兄弟节点，`App.tsx` 按方案
 * 保持零改动，因此用「Conversation 注册处理器、TodoRow 发起请求」的单向桥传递。
 *
 * 约束：
 * - **不渲染 UI、不发起 IPC、不落盘、不读写 store**（只传 `toolCallId` / `messageKey`）；
 * - 同一时刻只有一个处理器（Conversation 挂载时安装，卸载时注销）；
 * - 没有处理器（例如无任务）时静默返回 `false`，调用方可据此忽略（不弹错）。
 */
export interface RevealTarget {
  /** 工具调用的唯一 id（`ToolCard` 根节点上的 `data-tool-call-id`） */
  toolCallId: string
  /** 该工具调用所在历史消息的 key；流式期没有（无法定位） */
  messageKey: string
}

type RevealHandler = (target: RevealTarget) => void

let handler: RevealHandler | undefined

/** 安装处理器（Conversation）；返回注销函数 */
export function installRevealHandler(next: RevealHandler): () => void {
  handler = next
  return () => {
    if (handler === next) handler = undefined
  }
}

/** 发起定位请求；返回是否有人接（`false` = 中栏当前不可定位） */
export function requestReveal(target: RevealTarget): boolean {
  if (handler === undefined) return false
  handler(target)
  return true
}
