/**
 * `ChatState` → 当前会话清单（A42 §2.1 方案 B / A42-R §4.2）。
 *
 * 数据通路（零新 IPC、零落盘）：
 *   `sessionStore.chats[taskId]` → `messages[].tools[]` → `streamingTools`
 *   → `flattenTodoTools` → `replayTodo` → `useTodoBoard`。
 *
 * `board.truncated === true` 即「历史回放被截断，清单可能不完整」标志位：
 * 此时 `board.complete` 恒为 `false`（A42 §2.5）。
 */
import { useMemo } from 'react'

import type { ChatMessage, ChatState, ToolItem } from './reducer'
import { replayTodo, type TodoBoard, type TodoToolEntry } from './todo'

/**
 * 拼接顺序：`messages` 依次 `flatMap(m => m.tools ?? [])`，再接 `streamingTools`
 * （与 reducer 的追加语义一致，A42-R §4.1）。
 * 只保留 `toolName === 'todo'` 的条目（一次 O(T) 过滤）。
 */
export function flattenTodoTools(chat: ChatState | undefined): TodoToolEntry[] {
  if (chat === undefined) return []
  return flattenParts(chat.messages, chat.streamingTools)
}

function flattenParts(
  messages: readonly ChatMessage[],
  streamingTools: readonly ToolItem[]
): TodoToolEntry[] {
  const tools: TodoToolEntry[] = []
  for (const message of messages) {
    if (message.tools === undefined) continue
    for (const tool of message.tools) {
      if (tool.toolName !== 'todo') continue
      tools.push({
        toolCallId: tool.toolCallId,
        toolName: tool.toolName,
        argsText: tool.argsText,
        output: tool.output,
        messageKey: message.key
      })
    }
  }
  for (const tool of streamingTools) {
    if (tool.toolName !== 'todo') continue
    tools.push({
      toolCallId: tool.toolCallId,
      toolName: tool.toolName,
      argsText: tool.argsText,
      output: tool.output
    })
  }
  return tools
}

/** 纯函数选择器（无 hook，便于单测与其他派生逻辑复用） */
export function selectTodoBoard(chat: ChatState | undefined, truncated: boolean): TodoBoard {
  return replayTodo(flattenTodoTools(chat), { truncated })
}

/**
 * 组件用 hook。
 *
 * 复用策略落进 `useMemo` 的依赖里而不是 ref（`react-hooks/refs` 禁止渲染期读写 ref）：
 * - `messages` / `streamingTools` 的身份只在工具事件变化时改变，流式**文本** delta 不变，
 *   因此绝大多数 delta 不会触发重算（A42 §2.1 的两层优化）；
 * - 依赖三元组不变时 React 直接返回上次的 `TodoBoard`，`TodoRow` 不会重挂。
 */
export function useTodoBoard(chat: ChatState | undefined, truncated: boolean): TodoBoard {
  const messages = chat === undefined ? undefined : chat.messages
  const streamingTools = chat === undefined ? undefined : chat.streamingTools
  return useMemo(
    () =>
      messages === undefined || streamingTools === undefined
        ? replayTodo([], { truncated })
        : replayTodo(flattenParts(messages, streamingTools), { truncated }),
    [messages, streamingTools, truncated]
  )
}
