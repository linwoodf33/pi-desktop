import { create } from 'zustand'

/**
 * rightDockStore（A42-R §3.3）：右栏上下两段的**段内**折叠形态。
 *
 * 设计要点（与 `artifactStore.collapsed` 的边界）：
 * - **只存 UI 形态**：不存 todo 数据、不存产物数据，不发起任何 IPC；
 * - 与 `artifactStore.collapsed`（**整栏**折叠成 46px rail）正交：两者互不写入（R-3），
 *   整栏折叠时两段状态原样保留，展开后回到折叠前的形态；
 * - **不按 `taskId` 分桶**：右栏是「视图」而不是会话状态，切会话不该让右栏高度跳变；
 * - **不持久化**（v1）：与 `artifactStore.collapsed` 同寿命（进程内），重启回默认 `open`；
 *   `docs/architecture.md` 只允许偏好进 `config.json`，跨重启记忆列为 P1-2。
 */
export type SegmentForm = 'open' | 'head'

/** 两段的名字（`artifacts` = 上段产物，`todo` = 下段任务清单） */
export type SegmentName = 'artifacts' | 'todo'

export interface RightDockState {
  artifacts: SegmentForm
  todo: SegmentForm
  toggle: (segment: SegmentName) => void
  setForm: (segment: SegmentName, form: SegmentForm) => void
  reset: () => void
}

export const useRightDockStore = create<RightDockState>()((set) => ({
  artifacts: 'open',
  todo: 'open',

  toggle: (segment) => {
    set((state) => ({ [segment]: state[segment] === 'open' ? 'head' : 'open' }))
  },

  setForm: (segment, form) => {
    set({ [segment]: form })
  },

  reset: () => {
    set({ artifacts: 'open', todo: 'open' })
  }
}))
