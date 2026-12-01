import { describe, expect, it } from 'vitest'

import type { AgentCatalogView } from '../../src/shared/contracts/agents'
import {
  agentProbeTimeoutMs,
  describeAgentProbeFailure,
  shouldOfferAgentProbeRetry
} from '../../src/renderer/lib/agent-probe'

/**
 * 探测失败文案（A43 返工 2）。
 *
 * 核心约束：**不要写死超时数字**。主进程的 `probeTimeoutMs` 可被
 * `PI_DESKTOP_AGENT_PROBE_TIMEOUT_MS` 覆盖，renderer 里固定写「25s」会在
 * note 里出现 10000ms 时自相矛盾；解析不到就只说「检测超时」。
 */
function view(overrides: Partial<AgentCatalogView>): AgentCatalogView {
  return { agents: [], supportsAgentFlag: false, probe: 'unknown', ...overrides }
}

describe('describeAgentProbeFailure 三态文案', () => {
  it('unsupported → 指向 pi-open-agents（沿用主进程 note）', () => {
    const text = describeAgentProbeFailure(
      view({ probe: 'unsupported', note: 'pi 未注册 --agent（需要安装 pi-open-agents 扩展）' })
    )
    expect(text).toContain('pi-open-agents')
  })

  it('unsupported 且没有 note → 有兜底文案，仍提 pi-open-agents', () => {
    expect(describeAgentProbeFailure(view({ probe: 'unsupported' }))).toContain('pi-open-agents')
  })

  it('unknown + note 含真实 timeoutMs → 输出该数字（而不是写死的 25s）', () => {
    const note =
      '检测 --agent 超时（10000ms）：launchKind=node-shim displayPath=C:/pi/pi.cmd elapsedMs=10001 bytes=0 timedOut=true'
    const text = describeAgentProbeFailure(view({ note }))
    expect(text).toContain('10000')
    // 旧实现写死 `检测超时（25s）`，覆盖超时后就与 note 矛盾
    expect(text).not.toContain('25s')
    expect(text).toContain('重试')
  })

  it('unknown + note 是超时但没有毫秒 → 只说「检测超时」，不出现任何固定数字', () => {
    const text = describeAgentProbeFailure(view({ note: '检测 --agent 超时（超时失败）' }))
    expect(text).toContain('检测超时')
    expect(text).not.toContain('25s')
    expect(text).not.toMatch(/超时（\d+ms）/)
  })

  it('unknown 且没有 note → 通用失败文案，不含 25s', () => {
    const text = describeAgentProbeFailure(view({}))
    expect(text).toContain('检测 --agent 失败')
    expect(text).not.toContain('25s')
  })

  it('unknown 且 note 是 spawn 失败（非超时）→ 不谎称超时', () => {
    const text = describeAgentProbeFailure(
      view({ note: '探测 --agent 失败：spawn ENOENT · launchKind=direct elapsedMs=3' })
    )
    expect(text).toContain('spawn ENOENT')
    expect(text).not.toContain('检测超时')
  })
})

describe('重试入口的渲染条件（unknown 与 unsupported 都要有）', () => {
  it('undefined（还没探测）→ 不给重试，避免和「正在检测…」抢注意力', () => {
    expect(shouldOfferAgentProbeRetry(undefined)).toBe(false)
  })

  it('unknown（超时 / spawn 失败）→ 给重试', () => {
    expect(shouldOfferAgentProbeRetry(view({ probe: 'unknown' }))).toBe(true)
  })

  it('unsupported（未装 pi-open-agents）→ 也给重试（600s 缓存要有出口）', () => {
    expect(shouldOfferAgentProbeRetry(view({ probe: 'unsupported' }))).toBe(true)
  })

  it('ok → 不给重试', () => {
    expect(
      shouldOfferAgentProbeRetry(view({ probe: 'ok', supportsAgentFlag: true, agents: [] }))
    ).toBe(false)
  })
})

describe('两态失败文案都必须提「重试」', () => {
  it('unknown → 文案含重试', () => {
    expect(describeAgentProbeFailure(view({ probe: 'unknown' }))).toContain('重试')
  })

  it('unsupported → 保留 pi-open-agents 事实，并含「安装后点重试」', () => {
    const text = describeAgentProbeFailure(view({ probe: 'unsupported' }))
    expect(text).toContain('pi-open-agents')
    expect(text).toContain('重试')
  })
})

describe('已 force 重试过仍失败 → 文案体现「已重试」（不能像没反应）', () => {
  it('unknown + retried → 「已重试，仍无法确认」', () => {
    const text = describeAgentProbeFailure(view({ probe: 'unknown' }), { retried: true })
    expect(text).toContain('已重试')
    expect(text).toContain('仍无法确认')
  })

  it('unknown 超时 + retried → 仍是「已重试，仍无法确认」，且保留真实毫秒', () => {
    const note = '检测 --agent 超时（10000ms）：launchKind=node-shim elapsedMs=10001'
    const text = describeAgentProbeFailure(view({ note }), { retried: true })
    expect(text).toContain('已重试')
    expect(text).toContain('10000')
  })

  it('unsupported + retried → 「已重试，仍未检测到 --agent」，仍指向 pi-open-agents', () => {
    const text = describeAgentProbeFailure(view({ probe: 'unsupported' }), { retried: true })
    expect(text).toContain('已重试')
    expect(text).toContain('pi-open-agents')
  })

  it('retried 缺省（false）时旧文案不变（不会出现「已重试」）', () => {
    expect(describeAgentProbeFailure(view({ probe: 'unknown' }))).not.toContain('已重试')
    expect(describeAgentProbeFailure(view({ probe: 'unsupported' }))).not.toContain('已重试')
  })
})

describe('agentProbeTimeoutMs', () => {
  it('从 note 里解析真实超时毫秒', () => {
    expect(agentProbeTimeoutMs('检测 --agent 超时（25000ms）：launchKind=direct')).toBe(25000)
    expect(agentProbeTimeoutMs('检测 --agent 超时（超时 10000ms）：launchKind=direct')).toBe(10000)
  })

  it('不是超时 / 没有毫秒 / 没有 note → undefined', () => {
    expect(agentProbeTimeoutMs(undefined)).toBeUndefined()
    expect(agentProbeTimeoutMs('探测 --agent 失败：spawn ENOENT')).toBeUndefined()
    expect(agentProbeTimeoutMs('检测 --agent 超时（超时失败）')).toBeUndefined()
  })
})
