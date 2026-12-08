import { afterEach, describe, expect, it } from 'vitest'

import type { PiApi } from '../../src/shared/contracts/api'
import type { BootState, PiSelfCheckStatus } from '../../src/shared/contracts/types'
import { subscribeEvents } from '../../src/renderer/lib/client'
import { createAppStore, useAppStore } from '../../src/renderer/stores/appStore'

/**
 * A48 竞态修正：自检结果必须能回写到 `boot.piStatus`，且**不能**因为时序丢掉。
 *
 * 真实事故：已装 pi 的机器上，主进程的启动自检 20s 后才完成；renderer 首次
 * `app:getBoot` 拿到的是 `unknown` 快照，于是顶栏停在 `pi unknown`、空状态还渲染出
 * 「没装 pi」的引导面板（点一次「定位 pi」才恢复）。这里把三条时序都钉死。
 */

const bootWithUnknown: BootState = {
  appVersion: '0.0.0-test',
  config: {
    piCommand: 'pi',
    workspaceRoots: [],
    maxActiveSessions: 3,
    idleRecycleMinutes: 30,
    theme: 'system',
    chatFontSize: 'medium',
    approvalAlert: 'focus',
    permission: {
      enabled: true,
      tools: ['bash', 'powershell', 'write', 'edit'],
      timeoutMs: 120_000,
      noUi: 'deny'
    }
  },
  piStatus: { state: 'unknown', message: '尚未自检 pi' }
}

const readyStatus: PiSelfCheckStatus = { state: 'ok', version: '1.7.0', path: 'C:/bin/pi.cmd' }

describe('appStore.setPiStatus（A12 / A48）', () => {
  it('桥接已就绪 → 收到自检结果后 boot.piStatus 被覆盖', async () => {
    const store = createAppStore(() =>
      Promise.resolve({ phase: 'ok', boot: bootWithUnknown, sessionCount: 0 })
    )
    await store.getState().probeBridge()

    store.getState().setPiStatus(readyStatus)

    const bridge = store.getState().bridge
    expect(bridge.phase).toBe('ok')
    if (bridge.phase !== 'ok') return
    expect(bridge.boot.piStatus).toEqual(readyStatus)
  })

  it('桥接未就绪 → 不伪造 boot（phase 保持不变，也没有 sessionCount/boot）', () => {
    const store = createAppStore(() =>
      Promise.resolve({ phase: 'ok', boot: bootWithUnknown, sessionCount: 0 })
    )

    store.getState().setPiStatus(readyStatus)

    expect(store.getState().bridge).toEqual({ phase: 'idle' })
  })

  it('桥接未就绪时收到的推送会被暂存，probeBridge 落地后合并（不丢）', async () => {
    const store = createAppStore(() =>
      Promise.resolve({ phase: 'ok', boot: bootWithUnknown, sessionCount: 0 })
    )

    store.getState().setPiStatus(readyStatus)
    await store.getState().probeBridge()

    const bridge = store.getState().bridge
    expect(bridge.phase).toBe('ok')
    if (bridge.phase !== 'ok') return
    expect(bridge.boot.piStatus).toEqual(readyStatus)
    expect(store.getState().config).toEqual(bootWithUnknown.config)
  })
})

describe('appStore.setPiStatus：unknown 不是新事实', () => {
  it('探测期间收到 unknown 推送 → 不覆盖 getBoot 已拿到的具体结论', async () => {
    let resolveProbe:
      ((value: { phase: 'ok'; boot: BootState; sessionCount: number }) => void) | undefined
    const store = createAppStore(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve
        })
    )

    const probing = store.getState().probeBridge()
    store.getState().setPiStatus({ state: 'unknown', message: '尚未自检 pi' })
    resolveProbe?.({
      phase: 'ok',
      boot: { ...bootWithUnknown, piStatus: readyStatus },
      sessionCount: 0
    })
    await probing

    const bridge = store.getState().bridge
    expect(bridge.phase).toBe('ok')
    if (bridge.phase !== 'ok') return
    expect(bridge.boot.piStatus.state).toBe('ok')
  })
})

describe('回归锁：启动时 locate 慢于 renderer 首次探测（A48）', () => {
  it('首探拿到 unknown、自检随后完成 → 最终是 ok，而不是停在 unknown', async () => {
    const store = createAppStore(() =>
      Promise.resolve({ phase: 'ok', boot: bootWithUnknown, sessionCount: 0 })
    )

    // ① renderer 先探测：主进程自检还没跑完，快照只能是 unknown
    await store.getState().probeBridge()
    const first = store.getState().bridge
    expect(first.phase === 'ok' && first.boot.piStatus.state).toBe('unknown')

    // ② 20s 后自检完成，主进程推 evt:piStatus → renderer 回写
    store.getState().setPiStatus(readyStatus)

    const after = store.getState().bridge
    expect(after.phase).toBe('ok')
    if (after.phase !== 'ok') return
    expect(after.boot.piStatus.state).toBe('ok')
    // 派生态（App.tsx 的 piReady = boot.piStatus.state === 'ok'）因此翻面：
    // 引导面板随之卸载
    expect(after.boot.piStatus.state === 'ok').toBe(true)
  })

  it('自检恰好落在 probing 窗口内（介于订阅与 getBoot 落地之间）→ 同样不会丢', async () => {
    // 探测挂起，模拟管道上的竞态窗口
    let resolveProbe: ((value: Awaited<ReturnType<typeof fakeProbe>>) => void) | undefined
    const fakeProbe = (): Promise<{ phase: 'ok'; boot: BootState; sessionCount: number }> =>
      new Promise((resolve) => {
        resolveProbe = resolve
      })
    const store = createAppStore(fakeProbe)

    const probing = store.getState().probeBridge()
    expect(store.getState().bridge.phase).toBe('probing')

    // getBoot 已经发出（会回 unknown），自检结果在这之后到达
    store.getState().setPiStatus(readyStatus)

    resolveProbe?.({ phase: 'ok', boot: bootWithUnknown, sessionCount: 0 })
    await probing

    const bridge = store.getState().bridge
    expect(bridge.phase).toBe('ok')
    if (bridge.phase !== 'ok') return
    expect(bridge.boot.piStatus).toEqual(readyStatus)
  })
})

describe('client：evt:piStatus 订阅接线', () => {
  type Handler = (payload: unknown) => void
  const pristine = useAppStore.getState()

  afterEach(() => {
    useAppStore.setState(pristine, true)
  })

  function fakeApi(): { api: PiApi; emitPiStatus: (status: PiSelfCheckStatus) => void } {
    const unsubscribe = (): void => undefined
    let handler: Handler | undefined
    const api = {
      events: {
        onRecord: () => unsubscribe,
        onStatus: () => unsubscribe,
        onExtUi: () => unsubscribe,
        onDiagnostic: () => unsubscribe,
        onPiStatus: (cb: Handler) => {
          handler = cb
          return unsubscribe
        }
      }
    } as unknown as PiApi
    return {
      api,
      emitPiStatus: (status) => {
        if (handler === undefined) throw new Error('onPiStatus 未注册')
        handler(status)
      }
    }
  }

  it('收到推送 → 调 useAppStore.setPiStatus，boot.piStatus 更新', () => {
    useAppStore.setState({
      bridge: { phase: 'ok', boot: bootWithUnknown, sessionCount: 0 }
    })
    const { api, emitPiStatus } = fakeApi()
    const off = subscribeEvents(api)

    emitPiStatus(readyStatus)

    const bridge = useAppStore.getState().bridge
    expect(bridge.phase).toBe('ok')
    if (bridge.phase !== 'ok') return
    expect(bridge.boot.piStatus).toEqual(readyStatus)
    off()
  })

  it('订阅返回值注销后不再回写（App 卸载不留悬挂订阅）', () => {
    useAppStore.setState({
      bridge: { phase: 'ok', boot: bootWithUnknown, sessionCount: 0 }
    })
    const { api } = fakeApi()
    const off = subscribeEvents(api)
    off()

    // 只断言注销函数被调用后 store 保持原状：handler 在 fake 里仍可被调用，
    // 真实 ipcRenderer 的 removeListener 才是关键（preload 单测覆盖通道绑定）
    const bridge = useAppStore.getState().bridge
    expect(bridge.phase === 'ok' && bridge.boot.piStatus.state).toBe('unknown')
  })
})
