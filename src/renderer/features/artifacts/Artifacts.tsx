import { refreshArtifacts } from '../../lib/artifact-actions'
import { requestReveal } from '../../lib/reveal-bridge'
import { useTodoBoard } from '../../lib/use-todo-board'
import { useArtifactStore } from '../../stores/artifactStore'
import { useRightDockStore } from '../../stores/rightDockStore'
import { useSessionStore } from '../../stores/sessionStore'
import { TodoDock } from '../todo/TodoDock'
import { ArtifactsPanel } from './ArtifactsPanel'

/**
 * Artifacts（§5.5 / §4.1 右栏，A42-R §2.2）：右栏**外壳**——上下两段 + 整栏折叠。
 *
 * 分层（A42-R §2.5 共存规则）：
 * - **整栏折叠**（`artifactStore.collapsed`）＝ 46px 竖 rail，整棵子树卸载（现状不变）；
 * - **段内折叠**（`rightDockStore.artifacts/todo`）＝ 段根 `data-form="open|head"`，
 *   折叠后只剩 28px 恒高横条；子树用 `hidden` 隐藏而不卸载（保留交互位置）。
 * 两个 store 互不写入（R-3），段内折叠永不改写 `.layout` 的 class / 网格列宽（R-2）。
 *
 * 产物面板的内容体已**物理搬移**到 `ArtifactsPanel.tsx`（逻辑 / JSX / testid 一行未改）；
 * 这里只保留外壳关心的读数：整栏折叠位、两段形态、产物计数、扫描在途、选中任务，
 * 以及下段任务清单的数据来源（`sessionStore.chats[selectedId]` → `useTodoBoard`）。
 */
export function Artifacts() {
  const collapsed = useArtifactStore((state) => state.collapsed)
  const toggleCollapsed = useArtifactStore((state) => state.toggleCollapsed)

  const artifactsForm = useRightDockStore((state) => state.artifacts)
  const todoForm = useRightDockStore((state) => state.todo)
  const toggleSegment = useRightDockStore((state) => state.toggle)

  const selectedTaskId = useSessionStore((state) => state.selectedId)
  const list = useArtifactStore((state) =>
    selectedTaskId === undefined ? undefined : state.lists[selectedTaskId]
  )
  const scanning = useArtifactStore((state) =>
    selectedTaskId === undefined ? undefined : state.scanning[selectedTaskId]
  )
  const count = list?.items.length ?? 0

  /**
   * 任务段数据（A42-R §3.4 / §4.2 / 红线 R-5）：只读 `ChatState` 回放，零新 IPC、零落盘。
   * **必须在下面任何早 `return` 之前无条件调用**——整栏折叠的早返回会卸载其余子树，
   * 若把 hook 放进分支就会改变调用顺序。
   */
  const chat = useSessionStore((state) =>
    state.selectedId === undefined ? undefined : state.chats[state.selectedId]
  )
  const historyTruncated = useSessionStore((state) =>
    state.selectedId === undefined ? false : state.truncated[state.selectedId] === true
  )
  const board = useTodoBoard(chat, historyTruncated)

  if (collapsed) {
    return (
      <aside className="pane pane--artifacts pane--artifacts-collapsed" aria-label="产物">
        <button
          type="button"
          className="btn btn--ghost pane__rail"
          data-testid="artifacts-toggle"
          title="展开产物面板"
          onClick={toggleCollapsed}
        >
          产物
        </button>
      </aside>
    )
  }

  return (
    <aside
      className="pane pane--artifacts pane--right-dock"
      aria-label="产物"
      data-testid="right-dock"
    >
      {/* ---- 上段：产物（折叠后贴顶）---- */}
      <section
        className="right-dock__segment right-dock__segment--artifacts"
        data-segment="artifacts"
        data-form={artifactsForm}
        data-testid="right-dock-artifacts"
      >
        {artifactsForm === 'open' ? (
          <header className="pane__header">
            <h2>
              产物
              {count > 0 ? (
                <span className="badge badge--pending artifact-badge" data-testid="artifacts-count">
                  {count}
                </span>
              ) : null}
            </h2>
            <div className="pane__badges">
              <button
                type="button"
                className="btn btn--ghost"
                data-testid="artifacts-refresh"
                title="重新扫描工作区（只在会话结束后自动扫描，其余时候手动刷新）"
                disabled={selectedTaskId === undefined || scanning === true}
                onClick={() => {
                  if (selectedTaskId !== undefined) void refreshArtifacts(selectedTaskId)
                }}
              >
                {scanning === true ? '扫描中…' : '刷新'}
              </button>
              <button
                type="button"
                className="btn btn--ghost right-dock__segment-toggle"
                data-testid="right-dock-artifacts-segment-toggle"
                aria-expanded
                aria-controls="right-dock-artifacts-body"
                title="折叠产物面板到顶部"
                onClick={() => {
                  toggleSegment('artifacts')
                }}
              >
                ⌃
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                data-testid="artifacts-toggle"
                title="折叠产物面板"
                onClick={toggleCollapsed}
              >
                折叠
              </button>
            </div>
          </header>
        ) : (
          /**
           * 折叠态横条 + 整栏折叠入口（R2 遗留修复）：head 本身是 `<button>`
           * （点整条=展开本段），不能再嵌套按钮，所以把两者并排放进 28px 的
           * `.right-dock__head-row`。「段折叠 ⇄ 整栏折叠」任意组合下两个入口都在。
           */
          <div className="right-dock__head-row">
            <button
              type="button"
              className="right-dock__head"
              data-testid="right-dock-artifacts-segment-toggle"
              aria-expanded={false}
              aria-controls="right-dock-artifacts-body"
              title="展开产物面板"
              onClick={() => {
                toggleSegment('artifacts')
              }}
            >
              <span className="right-dock__head-title">产物</span>
              {count > 0 ? <span className="right-dock__head-note">{count}</span> : null}
              <span className="right-dock__caret" aria-hidden="true">
                ⌄
              </span>
            </button>
            <button
              type="button"
              className="btn btn--ghost right-dock__head-action"
              data-testid="artifacts-toggle"
              aria-label="收起整栏（对话区变宽）"
              title="收起整栏（对话区变宽）"
              onClick={toggleCollapsed}
            >
              »
            </button>
          </div>
        )}

        <div
          className="pane__scroll right-dock__body"
          id="right-dock-artifacts-body"
          hidden={artifactsForm === 'head'}
        >
          <ArtifactsPanel />
        </div>
      </section>

      {/* ---- 下段：任务清单（无 todo 事实时整段不渲染：红线 R-12）---- */}
      {board.nodes.length > 0 ? (
        <TodoDock
          board={board}
          form={todoForm}
          onToggleForm={() => {
            toggleSegment('todo')
          }}
          onReveal={(toolCallId, messageKey) => {
            requestReveal({ toolCallId, messageKey })
          }}
        />
      ) : null}
    </aside>
  )
}
