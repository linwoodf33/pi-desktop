import type { PiSelfCheckStatus } from '../../shared/contracts/types'

/**
 * 空状态里 pi 的展示形态（A48 修正）。
 *
 * 关键：`unknown`（主进程自检还没给出结论）是**独立的一等状态**，不能折进
 * 「pi 不可用」。把它当成不可用会让空状态在启动后那 100 多毫秒里渲染出
 * 「需要安装 pi」的引导面板，自检一完成又消失 —— 用户看到一次误导性闪动。
 *
 * - `checking`：`unknown` / 启动信息还没到 → 骨架，不给任何「安装」「定位」动作；
 * - `ready`：`ok` → 已就绪；
 * - `setup`：`missing` / `failed` → 才需要用户动手（引导面板）。
 */
export type PiDisplayPhase = 'checking' | 'ready' | 'setup'

/** 把自检状态（可能还没拿到）折成空状态的展示形态 */
export function resolvePiDisplayPhase(status: PiSelfCheckStatus | undefined): PiDisplayPhase {
  if (status === undefined || status.state === 'unknown') return 'checking'
  if (status.state === 'ok') return 'ready'
  return 'setup'
}
