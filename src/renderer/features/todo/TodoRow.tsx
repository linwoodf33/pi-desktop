import type { TodoNode, TodoStatus } from '../../lib/todo'

/**
 * TodoRow（A42 §5 / A42-R §2.2）：清单单行。
 *
 * 字段顺序（密度优先，268px 下按 §7.2 裁剪）：
 * `glyph` → `#id` → `subject`（单行省略 + title 全文）→ 阻塞徽标 → 状态文字 → 「定位」。
 *
 * 语义：
 * - **不可勾选**：`role="listitem"`，不用 checkbox / `aria-checked`（假可勾选会造成
 *   「点了没生效」的缺陷报告，A42 §6）；
 * - 进行中的行带 `aria-current="step"`（唯一活性定位点）；
 * - `placeholder`（截断孤儿）整行灰显，`title` 说明「历史未加载」；
 * - 「定位」在流式期（`messageKey` 为空）禁用，`title` 说明原因（A42 §6）。
 */
const GLYPH: Record<TodoStatus, string> = {
  pending: '○',
  in_progress: '●',
  completed: '✓',
  deleted: '⊘'
}

const STATUS_LABEL: Record<TodoStatus, string> = {
  pending: '待开始',
  in_progress: '进行中',
  completed: '已完成',
  deleted: '已移除'
}

export interface TodoRowProps {
  node: TodoNode
  /** 是否被未完成的依赖阻塞（`isBlocked`，正交于 status） */
  blocked: boolean
  /** 阻塞徽标文案（`等待 #2` / `依赖未加载` / `依赖已删除`）；无阻塞时 undefined */
  blockedNote: string | undefined
  onReveal: ((toolCallId: string, messageKey: string) => void) | undefined
}

export function TodoRow({ node, blocked, blockedNote, onReveal }: TodoRowProps) {
  const messageKey = node.messageKey
  const canReveal =
    onReveal !== undefined && messageKey !== undefined && node.lastToolCallId.length > 0
  const title = [
    node.subject,
    node.description === undefined ? undefined : node.description,
    node.placeholder === true ? '（历史未加载）' : undefined
  ]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join('\n')

  return (
    <li
      className={[
        'todo-item',
        `todo-item--${node.status}`,
        node.placeholder === true ? 'todo-item--placeholder' : undefined
      ]
        .filter((name): name is string => name !== undefined)
        .join(' ')}
      role="listitem"
      data-testid="todo-item"
      data-status={node.status}
      data-local-key={node.localKey}
      aria-current={node.status === 'in_progress' ? 'step' : undefined}
      title={title}
    >
      <span className="todo-item__glyph" aria-hidden="true">
        {node.placeholder === true ? '?' : GLYPH[node.status]}
      </span>
      <span className="todo-item__id">#{node.id ?? '?'}</span>
      <span className="todo-item__subject">{node.subject}</span>
      {blocked && blockedNote !== undefined ? (
        <span className="todo-item__blocked" title={`依赖：${blockedNote}`}>
          ⛓ {blockedNote}
        </span>
      ) : null}
      <span className="todo-item__meta">
        {node.placeholder === true ? '历史未加载' : STATUS_LABEL[node.status]}
      </span>
      <button
        type="button"
        className="todo-item__reveal"
        data-testid="todo-reveal"
        disabled={!canReveal}
        aria-label="定位到工具调用"
        title={canReveal ? `定位到「${node.subject}」的工具调用` : '消息尚未落定'}
        onClick={() => {
          if (onReveal !== undefined && messageKey !== undefined) {
            onReveal(node.lastToolCallId, messageKey)
          }
        }}
      >
        <span className="todo-item__reveal-icon" aria-hidden="true">
          ⌖
        </span>
        <span className="todo-item__reveal-text">定位</span>
      </button>
    </li>
  )
}
