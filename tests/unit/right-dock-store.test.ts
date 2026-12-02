import { beforeEach, describe, expect, it } from 'vitest'

import { useArtifactStore } from '../../src/renderer/stores/artifactStore'
import { useRightDockStore } from '../../src/renderer/stores/rightDockStore'

/**
 * rightDockStore（A42-R §3.3 / §6.1 UR1–UR6）：右栏两段的段内折叠形态。
 *
 * 重点覆盖三件事：
 * 1. 默认两段都展开（首屏即「产物 + 任务」）；
 * 2. 两段状态互相独立（toggle / setForm 只动目标段，幂等往返）；
 * 3. 与 `artifactStore.collapsed`（整栏折叠）互不写入（R-3）。
 */
const INITIAL = { artifacts: 'open', todo: 'open' } as const

beforeEach(() => {
  useRightDockStore.setState({ ...INITIAL })
  useArtifactStore.setState({ collapsed: false })
})

describe('rightDockStore 段内折叠形态', () => {
  it('UR1 初始状态：两段都 open', () => {
    const state = useRightDockStore.getState()
    expect(state.artifacts).toBe('open')
    expect(state.todo).toBe('open')
  })

  it('UR2 toggle(artifacts) 只变上段，下段不变', () => {
    useRightDockStore.getState().toggle('artifacts')
    expect(useRightDockStore.getState().artifacts).toBe('head')
    expect(useRightDockStore.getState().todo).toBe('open')
  })

  it('UR3 toggle(todo) 两次回到 open（幂等往返）', () => {
    useRightDockStore.getState().toggle('todo')
    expect(useRightDockStore.getState().todo).toBe('head')
    useRightDockStore.getState().toggle('todo')
    expect(useRightDockStore.getState().todo).toBe('open')
  })

  it('UR4 setForm(artifacts,head) 后再 toggle(todo)：两段独立，不互相覆盖', () => {
    useRightDockStore.getState().setForm('artifacts', 'head')
    useRightDockStore.getState().toggle('todo')
    expect(useRightDockStore.getState().artifacts).toBe('head')
    expect(useRightDockStore.getState().todo).toBe('head')

    useRightDockStore.getState().setForm('todo', 'open')
    expect(useRightDockStore.getState().artifacts).toBe('head')
    expect(useRightDockStore.getState().todo).toBe('open')
  })

  it('UR5 reset() 两段都回 open', () => {
    useRightDockStore.getState().setForm('artifacts', 'head')
    useRightDockStore.getState().setForm('todo', 'head')
    useRightDockStore.getState().reset()
    expect(useRightDockStore.getState().artifacts).toBe('open')
    expect(useRightDockStore.getState().todo).toBe('open')
  })

  it('UR6 与 artifactStore.collapsed 互不写入（R-3）', () => {
    // 段内折叠不改整栏折叠位
    useRightDockStore.getState().toggle('artifacts')
    useRightDockStore.getState().setForm('todo', 'head')
    useRightDockStore.getState().reset()
    expect(useArtifactStore.getState().collapsed).toBe(false)

    // 整栏折叠 / 展开不清空段状态（展开后回到折叠前的形态）
    useRightDockStore.getState().setForm('artifacts', 'head')
    useArtifactStore.getState().toggleCollapsed()
    expect(useArtifactStore.getState().collapsed).toBe(true)
    expect(useRightDockStore.getState().artifacts).toBe('head')
    useArtifactStore.getState().toggleCollapsed()
    expect(useArtifactStore.getState().collapsed).toBe(false)
    expect(useRightDockStore.getState().artifacts).toBe('head')
    expect(useRightDockStore.getState().todo).toBe('open')
  })
})
