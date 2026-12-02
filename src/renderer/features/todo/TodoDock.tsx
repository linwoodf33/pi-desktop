import { isBlocked, progressOf, type TodoBoard, type TodoNode } from '../../lib/todo'
import type { SegmentForm } from '../../stores/rightDockStore'
import { TodoHead } from './TodoHead'
import { TodoRow } from './TodoRow'

/**
 * TodoDock（A42-R §2.2 / §3.2 / §4.3）：右栏**下段**——当前会话任务清单的只读镜像。
 *
 * 数据：`board` 由外壳（`Artifacts`）用 `useTodoBoard(chat, truncated)` 在外壳任何早
 * `return` 之前算好（红线 R-5：hook 顺序稳定），这里只负责渲染，**不**再读 store、不再
 * 回放一遍（避免同一 board 算两次，A42-R §4.4）。
 *
 * 空态（红线 R-12）：`board.nodes.length === 0` 时外壳整段不渲染；本组件被调用即代表
 * 「至少有一条 todo 事实」，因此不做「任务 0/0」占位。
 */
const TODO_RENDER_LIMIT = 200

export interface TodoDockProps {
  board: TodoBoard
  form: SegmentForm
  onToggleForm: () => void
  /** 「定位」跳转（A42 §6）；缺省时行内按钮禁用 */
  onReveal?: (toolCallId: string, messageKey: string) => void
}

export function TodoDock({ board, form, onToggleForm, onReveal }: TodoDockProps) {
  const { done, total, percent } = progressOf(board)
  const activeText = board.active?.activeForm ?? board.active?.subject
  const nodes = board.nodes.slice(0, TODO_RENDER_LIMIT)
  const overflowCount = board.nodes.length - nodes.length

  return (
    <section
      className="right-dock__segment right-dock__segment--todo todo-dock"
      data-segment="todo"
      data-form={form}
      data-testid="todo-dock"
      aria-label="任务清单"
    >
      <TodoHead form={form} done={done} total={total} active={activeText} onToggle={onToggleForm} />
      <div className="todo-dock__body" id="todo-dock-body" hidden={form === 'head'}>
        <div
          className="todo-dock__progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={done}
          aria-label="任务完成进度"
        >
          <span className="todo-dock__progress-fill" style={{ width: `${percent}%` }} />
        </div>
        {board.truncated ? (
          <p className="todo-dock__note" data-testid="todo-dock-truncated">
            历史被截断，清单可能不完整
          </p>
        ) : null}
        <ul className="todo-dock__list" id="todo-dock-list" role="list" data-testid="todo-list">
          {nodes.map((node) => (
            <TodoRow
              key={node.localKey}
              node={node}
              blocked={isBlocked(node, board)}
              blockedNote={blockedNoteOf(node, board)}
              onReveal={onReveal}
            />
          ))}
        </ul>
        {overflowCount > 0 ? (
          <p className="todo-dock__note">
            仅显示前 {TODO_RENDER_LIMIT}/{board.nodes.length}
          </p>
        ) : null}
        {board.counts.deleted > 0 ? (
          <p className="todo-dock__note">已移除 {board.counts.deleted}</p>
        ) : null}
      </div>
    </section>
  )
}

/**
 * 阻塞徽标文案（A42 §5.1）：`等待 #2` / `依赖未加载` / `依赖已删除`。
 * 只在 `isBlocked` 为真时调用；取第一条未完成依赖作为代表（行内只放一个徽标）。
 */
function blockedNoteOf(node: TodoNode, board: TodoBoard): string | undefined {
  const all = [...board.nodes, ...board.deleted]
  for (const edge of board.edges) {
    if (edge.from !== node.localKey) continue
    if (edge.unknownTarget === true) return '依赖未加载'
    const target = all.find((entry) => entry.localKey === edge.to)
    if (target === undefined) return '依赖未加载'
    if (target.status === 'completed') continue
    if (target.status === 'deleted') return '依赖已删除'
    return `等待 #${target.id ?? '?'}`
  }
  return undefined
}
