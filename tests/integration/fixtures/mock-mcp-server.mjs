#!/usr/bin/env node
/**
 * 最小 MCP stdio 服务器（测试夹具）。
 *
 * 只实现单台探测用到的那三步：`initialize` → `notifications/initialized` → `tools/list`。
 * 传输是 MCP stdio 的标准形态：**一行一个 JSON-RPC**（不是 LSP 的 Content-Length 分帧）。
 *
 * `MOCK_MCP_MODE`：
 * - `ok`（默认）：回 initialize（serverInfo.name = mock-mcp）+ 两个工具；
 * - `empty`：回 initialize，但 tools/list 返回空数组；
 * - `error`：initialize 直接回 JSON-RPC error；
 * - `silent`：什么都不回（用来测超时）；
 * - `crash`：收到 initialize 就退出（模拟启动即崩）。
 * `MOCK_MCP_STDERR`：启动时先往 stderr 写一行（测错误尾巴）。
 */
const mode = process.env['MOCK_MCP_MODE'] ?? 'ok'

if (process.env['MOCK_MCP_STDERR']) {
  process.stderr.write(`${process.env['MOCK_MCP_STDERR']}\n`)
}

// 把某个环境变量的值写到 stderr，用来验证「配置里的 ${VAR} 会被解析」
if (process.env['MOCK_MCP_ECHO']) {
  const key = process.env['MOCK_MCP_ECHO']
  process.stderr.write(`ECHO ${key}=${process.env[key] ?? '<unset>'}
`)
}

let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  const lines = buffer.split('\n')
  buffer = lines.pop() ?? ''
  for (const line of lines) {
    const text = line.trim()
    if (text.length === 0) continue
    let message
    try {
      message = JSON.parse(text)
    } catch {
      continue
    }
    handle(message)
  }
})
// 父进程关闭 stdin 就退出，避免测试里留下僵尸
process.stdin.on('end', () => process.exit(0))

function reply(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function handle(message) {
  if (mode === 'silent') return
  if (message.method === 'initialize') {
    if (mode === 'crash') process.exit(1)
    if (mode === 'error') {
      reply({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: 'mock init failed' }
      })
      return
    }
    reply({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp', version: '0.0.1' }
      }
    })
    return
  }
  if (message.method === 'notifications/initialized') return
  if (message.method === 'tools/list') {
    reply({
      jsonrpc: '2.0',
      id: message.id,
      result:
        mode === 'empty'
          ? { tools: [] }
          : {
              tools: [
                { name: 'alpha', description: 'first mock tool', inputSchema: { type: 'object' } },
                { name: 'beta', description: 'second mock tool', inputSchema: { type: 'object' } }
              ]
            }
    })
  }
}
