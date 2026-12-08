import { OnboardingPanel } from '../onboarding/OnboardingPanel'
import type { PiDisplayPhase } from '../../lib/pi-phase'

/**
 * E1 / A12 / A48：无任务时的空态与引导（确认 pi 可用 → 新建任务 → 发消息）。
 *
 * A48 修正：`unknown`（自检还没出结论）是独立的一等状态 —— 这一段只渲染骨架，
 * **不**渲染引导面板，也不出现任何「安装」类文案。只有 `missing` / `failed`
 * （`PiDisplayPhase = 'setup'`）才需要用户动手，才显示 OnboardingPanel。
 *
 * 骨架与引导面板共用同一个 `<li className="onboarding__step--panel">` 位置：
 * 形态切换、不新增区块，尺寸也按面板对齐（见 styles.css 的 --skeleton），
 * 避免自检完成后整块内容高度变化。
 */
export interface EmptyStateProps {
  /** pi 展示形态：检测中 / 已就绪 / 需要用户处理 */
  piPhase: PiDisplayPhase
  locating: boolean
  onNewTask: () => void
  onLocate: () => void
}

export function EmptyState({
  piPhase,
  locating,
  onNewTask,
  onLocate
}: EmptyStateProps): React.JSX.Element {
  const ready = piPhase === 'ready'
  return (
    <div className="empty empty--onboarding" data-testid="empty-state">
      <h3 className="empty__title">开始一个任务</h3>
      <ol className="onboarding">
        <li className={ready ? 'onboarding__step onboarding__step--done' : 'onboarding__step'}>
          <span>1. 确认 pi 可用</span>
          {ready ? (
            <span className="badge badge--ok">已就绪</span>
          ) : piPhase === 'checking' ? (
            // 检测中不给动作：此时点「定位 pi」只会重复一次正在进行的自检
            <span className="badge" data-testid="pi-checking">
              检测中…
            </span>
          ) : (
            <button type="button" className="btn" disabled={locating} onClick={onLocate}>
              {locating ? '检测中…' : '定位 pi'}
            </button>
          )}
        </li>
        {ready ? null : piPhase === 'checking' ? (
          <li className="onboarding__step onboarding__step--panel">
            {/*
              A48 修正：`unknown` 的骨架。角色与 aria-busy 一起说明「还在检测」，
              不写「需要安装」这类结论；无动画（闪动本身不该被换成另一种闪动）。
            */}
            <div
              className="onboarding-panel onboarding-panel--skeleton"
              data-testid="onboarding-skeleton"
              role="status"
              aria-busy="true"
              aria-live="polite"
            >
              <span className="onboarding-panel__title">正在检测 pi 环境…</span>
              <span className="onboarding-skeleton__row" />
              <span className="onboarding-skeleton__box" />
              <span className="onboarding-skeleton__actions" />
            </div>
          </li>
        ) : (
          <li className="onboarding__step onboarding__step--panel">
            {/*
              A48：引导面板（状态 + 一键安装 pi + 日志抽屉 + 手动兜底命令）。
              安装能力随 S2 落地：`missingPi` 时面板给「一键安装 pi」，
              `missingNode` 时只给手动引导（私有 Node 属 S4）。
            */}
            <OnboardingPanel />
          </li>
        )}
        <li className="onboarding__step">
          <span>2. 新建任务并选择工作目录</span>
          <button
            type="button"
            className="btn btn--primary"
            data-testid="empty-new-task"
            onClick={onNewTask}
          >
            新建任务
          </button>
        </li>
        <li className="onboarding__step">
          <span>3. 输入消息，Enter 发送（Shift+Enter 换行）</span>
        </li>
      </ol>
      <p className="empty__hint">
        会话记录以 pi 的 session JSONL 为准：左侧列表来自本地会话索引，选中即回放，不会启动子进程。
      </p>
    </div>
  )
}
