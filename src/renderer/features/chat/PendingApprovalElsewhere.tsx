import { selectTask } from '../../lib/actions'
import {
  usePermissionStore,
  type PendingApproval,
  type SessionPermissionState
} from '../../stores/permissionStore'
import { useSessionStore } from '../../stores/sessionStore'

/**
 * 「其他任务待审批」跳转条（A45，D3）。
 *
 * 主进程的窗口动作救不了「窗口在前台、用户正看着另一个任务」这一情形，
 * 所以在对话区顶部补一条可操作提示。**不做自动切换**：审批可能来自后台会话，
 * 用户正在另一个任务里输入，自动切走会打断输入（D3）。
 *
 * 数据全部来自 `permissionStore`（它按 sessionKey 存了所有会话的未决请求），零新增 IPC。
 */
export interface PendingApprovalElsewhereProps {
  selectedId: string | undefined
}

/** 找第一条「属于其他任务」的未决审批 */
function findElsewhere(
  sessions: Record<string, SessionPermissionState>,
  selectedId: string | undefined
): PendingApproval | undefined {
  for (const session of Object.values(sessions)) {
    for (const item of session.pending) {
      if (item.taskId === undefined) continue
      if (item.taskId === selectedId) continue
      return item
    }
  }
  return undefined
}

export function PendingApprovalElsewhere({ selectedId }: PendingApprovalElsewhereProps) {
  const sessions = usePermissionStore((state) => state.sessions)
  const tasks = useSessionStore((state) => state.tasks)

  const hit = findElsewhere(sessions, selectedId)
  if (hit === undefined || hit.taskId === undefined) return null

  const targetId = hit.taskId
  const title = tasks.find((task) => task.id === targetId)?.title ?? '其他任务'

  return (
    <div className="approval-elsewhere" data-testid="approval-elsewhere" role="status">
      <span>{`任务《${title}》正在等待批准 ${hit.request.meta.tool}`}</span>
      <button
        type="button"
        className="btn btn--primary"
        data-testid="approval-elsewhere-jump"
        onClick={() => {
          void selectTask(targetId)
        }}
      >
        查看
      </button>
    </div>
  )
}
