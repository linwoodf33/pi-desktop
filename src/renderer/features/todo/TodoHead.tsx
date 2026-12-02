import type { SegmentForm } from '../../stores/rightDockStore'

/**
 * TodoHead（A42-R §2.2 / §3.2）：任务段 28px 恒高折叠横条。
 *
 * - 展开与折叠是**同一个** `<button>`：`aria-expanded` 由 `form` 派生，caret 随之翻转
 *   （折叠态是 `⌃`——语义「点这里往上展开」；展开态是 `⌄`）；
 * - 文本 `任务 3/8` + `· 正在「…」`，`nowrap + ellipsis`，`title` 给全文（§5.2 红线）；
 * - `aria-live="polite"` **只**覆盖计数与 activeForm 文本（列表不加 live，避免流式刷屏，A42 §6）。
 */
export interface TodoHeadProps {
  form: SegmentForm
  done: number
  total: number
  /** 进行中任务的 activeForm（回落 subject）；无进行中任务时为 undefined */
  active: string | undefined
  onToggle: () => void
}

export function TodoHead({ form, done, total, active, onToggle }: TodoHeadProps) {
  const summary = `任务 ${done}/${total}`
  const text = active === undefined ? summary : `${summary} · 正在「${active}」`
  const title = `${text}（${form === 'open' ? '点此折叠' : '点此展开'}）`

  return (
    <button
      type="button"
      className="right-dock__head"
      data-testid="todo-dock-toggle"
      aria-expanded={form === 'open'}
      aria-controls="todo-dock-body"
      title={title}
      onClick={onToggle}
    >
      {/* aria-live 只包住「N/M + activeForm」这两个会变的文本节点 */}
      <span className="todo-dock__live" aria-live="polite">
        <span className="right-dock__head-title" data-testid="todo-dock-count">
          {summary}
        </span>
        {active === undefined ? null : (
          <span className="todo-dock__active"> · 正在「{active}」</span>
        )}
      </span>
      <span className="right-dock__caret" aria-hidden="true">
        {form === 'open' ? '⌄' : '⌃'}
      </span>
    </button>
  )
}
