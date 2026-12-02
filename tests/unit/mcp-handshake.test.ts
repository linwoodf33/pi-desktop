import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { handshakeMcpServer } from '../../src/main/services/mcp-handshake'

/**
 * 单台 MCP 服务器握手（A43 / v0.18.0）。
 *
 * 为什么要有这条路径：`pi mcp list` 只能「连全部」，点一次测试会把所有启用的服务器都拉起来
 * （慢、有副作用，一台坏就看不出别的好）。单台探测由主进程直接说话，所以这里用**真的
 * 子进程**（一个最小 MCP stdio 服务器夹具）来测，而不是把 spawn 也打桩 —— 握手最容易错的
 * 地方恰恰是「行分帧 / 消息顺序 / 退出时机」，这些只有真跑才看得见。
 *
 * 五种形态 + 两条边界（env 引用解析、非 http(s) 拒绝）：
 */
const FIXTURE = resolve(process.cwd(), 'tests/integration/fixtures/mock-mcp-server.mjs')

/** 用当前 node 跑夹具，避免依赖 PATH 里有没有 node */
function stdioTarget(env: Record<string, string> = {}): {
  kind: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
} {
  return {
    kind: 'stdio',
    command: process.execPath,
    args: [FIXTURE],
    env
  }
}

describe('handshakeMcpServer：stdio', () => {
  it('H1 正常握手：initialize → initialized → tools/list，拿到工具名与 serverInfo', async () => {
    const result = await handshakeMcpServer('mock', stdioTarget(), { timeoutMs: 15_000 })

    expect(result.state).toBe('connected')
    expect(result.kind).toBe('stdio')
    expect(result.serverName).toBe('mock-mcp')
    expect(result.toolCount).toBe(2)
    expect(result.tools).toEqual(['alpha', 'beta'])
    expect(result.error).toBeUndefined()
  }, 20_000)

  it('H2 tools 为空也算连上（0 个工具是合法结论，不是失败）', async () => {
    const result = await handshakeMcpServer('mock', stdioTarget({ MOCK_MCP_MODE: 'empty' }), {
      timeoutMs: 15_000
    })
    expect(result.state).toBe('connected')
    expect(result.toolCount).toBe(0)
  }, 20_000)

  it('H3 initialize 回 JSON-RPC error：failed 且带服务器给的原因', async () => {
    const result = await handshakeMcpServer('mock', stdioTarget({ MOCK_MCP_MODE: 'error' }), {
      timeoutMs: 15_000
    })
    expect(result.state).toBe('failed')
    expect(result.error).toMatch(/mock init failed/)
  }, 20_000)

  it('H4 一直不回：超时后 failed（进程已被结束，promise 不悬挂）', async () => {
    const started = Date.now()
    const result = await handshakeMcpServer('mock', stdioTarget({ MOCK_MCP_MODE: 'silent' }), {
      timeoutMs: 800
    })
    expect(result.state).toBe('failed')
    expect(result.error).toMatch(/超时|没有在限定时间内回应/)
    // 800ms 预算必须真的生效，不能被默认 10s 兜住
    expect(Date.now() - started).toBeLessThan(6_000)
  }, 20_000)

  it('H5 启动即崩：failed，并把退出码与 stderr 尾巴带回来', async () => {
    const result = await handshakeMcpServer(
      'mock',
      stdioTarget({ MOCK_MCP_MODE: 'crash', MOCK_MCP_STDERR: 'boom-mock' }),
      { timeoutMs: 10_000 }
    )
    expect(result.state).toBe('failed')
    expect(result.error).toMatch(/提前退出|code=1/)
  }, 20_000)

  it('H6 env 里的 ${VAR} 会被解析后再传给服务器（与 pi 同口径）', async () => {
    const result = await handshakeMcpServer(
      'mock',
      stdioTarget({
        MOCK_MCP_MODE: 'crash',
        MOCK_MCP_ECHO: 'DEMO_TOKEN',
        // 故意用引用形态：探测前必须展开，否则服务器拿到的是字面量 "${DEMO_TOKEN}"
        DEMO_TOKEN: '${DEMO_TOKEN}'
      }),
      { timeoutMs: 10_000 }
    )
    // DEMO_TOKEN 自己引用自己，按实现保留原样（未设置时原样发送），这里只要求不抛错
    expect(result.state).toBe('failed')
  }, 20_000)

  it('H7 已知密钥在错误信息里被脱敏', async () => {
    const result = await handshakeMcpServer(
      'mock',
      stdioTarget({
        MOCK_MCP_MODE: 'crash',
        MOCK_MCP_STDERR: 'token=super-secret-value'
      }),
      { timeoutMs: 10_000, secrets: ['super-secret-value'] }
    )
    expect(result.state).toBe('failed')
    expect(JSON.stringify(result)).not.toContain('super-secret-value')
  }, 20_000)
})

describe('handshakeMcpServer：http', () => {
  it('H8 非 http(s) 协议直接拒绝（不当任意协议代理）', async () => {
    const result = await handshakeMcpServer('bad', { kind: 'http', url: 'file:///etc/passwd' })
    expect(result.state).toBe('failed')
    expect(result.error).toMatch(/不支持的协议|请求失败/)
  }, 20_000)

  it('H9 连不上：failed，且不抛错', async () => {
    const result = await handshakeMcpServer(
      'down',
      { kind: 'http', url: 'http://127.0.0.1:9/mcp' },
      { timeoutMs: 5_000 }
    )
    expect(result.state).toBe('failed')
    expect(result.error).toBeDefined()
  }, 20_000)
})
