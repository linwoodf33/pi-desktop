import { execSync, spawn } from 'node:child_process'

import type { McpProbeOneResult } from '../../shared/contracts/mcp'

import { redactSecrets } from './mcp-probe'

/**
 * 单台 MCP 服务器的直接握手探测（A43 / v0.18.0）。
 *
 * 为什么不让 pi 干这件事：`pi mcp list` 只能「连全部」——点一次测试会把**所有**启用的
 * 服务器都起一遍（慢、有副作用，而且一台坏就看不出另一台好不好）。所以单台探测由主进程
 * 自己完成：stdio 直接 spawn 并走 JSON-RPC（newline-delimited），http 直接发 `initialize`。
 *
 * 三条边界（写清楚比事后猜好）：
 * 1. **只做三步**：`initialize` → `notifications/initialized` → `tools/list`。不做
 *    `resources/list`、不做 OAuth 登录（http 401/403 直接报「需要登录」）。
 * 2. **不写任何配置**，也不改 `mcp.json`：探测期间起的所有进程结束后一律杀掉进程树。
 * 3. 结论与 `pi mcp list` 的口径对齐（`connected` / `failed`），但**不是 pi 的会话内行为
 *    契约**：扩展接管的 MCP 不在覆盖范围内（那种情况面板顶部已有提示）。
 */

/** 探测目标：从配置原文里解出来的「可直接执行」形态（含明文 env / header） */
export interface McpHandshakeTargetStdio {
  kind: 'stdio'
  command: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
}

export interface McpHandshakeTargetHttp {
  kind: 'http'
  url: string
  headers?: Record<string, string>
}

export type McpHandshakeTarget = McpHandshakeTargetStdio | McpHandshakeTargetHttp

export interface McpHandshakeOptions {
  /** 单次探测总预算（默认 10s：握手通常在 1s 内，慢的多半是起不来） */
  timeoutMs?: number
  /** 已知密钥字面量，用于给错误信息脱敏（与 mcp-probe 同一口径） */
  secrets?: readonly string[]
  /** 客户端自报版本（诊断用；不影响握手结果） */
  clientVersion?: string
  now?: () => number
}

/** MCP stdio 传输是「一行一个 JSON-RPC」，用行切分而不是字节流状态机 */
const INIT_TIMEOUT_HINT = '服务器没有在限定时间内回应 initialize'
const PROTOCOL_VERSION = '2024-11-05'
const MAX_TOOLS_PAGES = 3

interface JsonRpcMessage {
  id?: number | string
  result?: unknown
  error?: { code?: number; message?: string }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 解析配置里的 env / header 值，口径与 pi 一致：
 * - `${VAR}` 引用进程环境变量（缺失时保留原样并记一条警告，而不是静默变成空串）；
 * - 整值 `!command` 表示「执行命令取 stdout」—— pi 在启动服务器前就会执行它，
 *   探测要贴近真实行为，所以这里也执行（超时 3s，仅限配置里显式写的整值）。
 */
function resolveValue(raw: string, warnings: string[]): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('!') && trimmed.length > 1) {
    const command = trimmed.slice(1)
    try {
      const output = execSync(command, {
        // execSync 本身就在 shell 里跑（与 pi 对 `!command` 的处理一致）
        timeout: 3000,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      })
      return output.trim()
    } catch (error) {
      warnings.push(`!命令执行失败：${textOf(error)}`)
      return ''
    }
  }
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => {
    const value = process.env[name]
    if (value === undefined) {
      warnings.push(`环境变量 ${name} 未设置，配置里的引用按原样发送`)
      return whole
    }
    return value
  })
}

/** 把配置里的 env 映射解析成可 spawn 的形态 */
function resolveMap(
  map: Record<string, string> | undefined,
  warnings: string[]
): Record<string, string> | undefined {
  if (map === undefined) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(map)) out[key] = resolveValue(value, warnings)
  return out
}

function killTree(child: ReturnType<typeof spawn>): void {
  try {
    child.kill('SIGKILL')
  } catch {
    /* 已退出 */
  }
  if (process.platform === 'win32' && typeof child.pid === 'number') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      })
    } catch {
      /* taskkill 不可用：SIGKILL 已发 */
    }
  }
}

interface StdioResult {
  serverName?: string
  tools: string[]
  error?: string
}

/** stdio 握手：initialize → initialized → tools/list（必要时跟一两次分页游标） */
function handshakeStdio(
  target: McpHandshakeTargetStdio,
  options: McpHandshakeOptions,
  warnings: string[]
): Promise<StdioResult> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const clientVersion = options.clientVersion ?? '0.0.0'

  return new Promise<StdioResult>((resolve) => {
    const child = spawn(target.command, target.args, {
      shell: false,
      windowsHide: true,
      ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
      env: { ...process.env, ...(resolveMap(target.env, warnings) ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let settled = false
    let stdout = ''
    let stderr = ''
    let nextId = 1
    const initId = nextId++
    let toolsId: number | undefined
    const state: { serverName?: string; tools: string[]; pages: number } = {
      tools: [],
      pages: 0
    }

    const finish = (result: StdioResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killTree(child)
      resolve(result)
    }

    const timer = setTimeout(() => {
      finish({
        tools: state.tools,
        ...(state.serverName === undefined ? {} : { serverName: state.serverName }),
        error: toolsId === undefined ? INIT_TIMEOUT_HINT : `tools/list 超时（${timeoutMs}ms）`
      })
    }, timeoutMs)
    timer.unref()

    const send = (payload: unknown): void => {
      try {
        child.stdin?.write(`${JSON.stringify(payload)}\n`)
      } catch (error) {
        finish({ tools: state.tools, error: `写入 stdin 失败：${textOf(error)}` })
      }
    }

    const requestTools = (cursor?: string): void => {
      toolsId = nextId++
      send({
        jsonrpc: '2.0',
        id: toolsId,
        method: 'tools/list',
        ...(cursor === undefined ? {} : { params: { cursor } })
      })
    }

    const handleMessage = (message: JsonRpcMessage): void => {
      if (message.error !== undefined) {
        finish({
          tools: state.tools,
          error: `服务器返回错误：${message.error.message ?? '未知错误'}`
        })
        return
      }
      const result = asRecord(message.result)
      if (message.id === initId) {
        const serverInfo = asRecord(result?.['serverInfo'])
        const name = typeof serverInfo?.['name'] === 'string' ? serverInfo['name'] : undefined
        if (name !== undefined) state.serverName = name
        // 握手第二步：通知服务器「已初始化」，然后才允许 tools/list
        send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        requestTools()
        return
      }
      if (message.id === toolsId) {
        const list = result?.['tools']
        if (Array.isArray(list)) {
          for (const item of list) {
            const tool = asRecord(item)
            if (typeof tool?.['name'] === 'string') state.tools.push(tool['name'])
          }
        }
        const cursor = typeof result?.['nextCursor'] === 'string' ? result['nextCursor'] : undefined
        state.pages += 1
        if (cursor !== undefined && state.pages < MAX_TOOLS_PAGES) {
          requestTools(cursor)
          return
        }
        finish({
          tools: state.tools,
          ...(state.serverName === undefined ? {} : { serverName: state.serverName })
        })
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      const lines = stdout.split('\n')
      // 末尾那段可能是不完整的行，留到下一次 data
      stdout = lines.pop() ?? ''
      for (const line of lines) {
        const text = line.trim()
        if (text.length === 0) continue
        try {
          handleMessage(JSON.parse(text) as JsonRpcMessage)
        } catch {
          /* 非 JSON 行（日志）忽略：stdio 传输只认 JSON-RPC 行 */
        }
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4096)
    })
    child.on('error', (error) => {
      finish({ tools: state.tools, error: `启动失败：${textOf(error)}` })
    })
    child.on('exit', (code) => {
      // 已经拿到 tools 的算成功（有些服务器回完就退出）；否则把退出码与 stderr 尾巴交出去
      const early =
        state.tools.length > 0
          ? {}
          : {
              error: `服务器提前退出（code=${String(code)}）${
                stderr.trim().length === 0 ? '' : `：${stderr.trim().slice(-400)}`
              }`
            }
      finish({
        tools: state.tools,
        ...(state.serverName === undefined ? {} : { serverName: state.serverName }),
        ...early
      })
    })

    send({
      jsonrpc: '2.0',
      id: initId,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'pi-desktop', version: clientVersion }
      }
    })
  })
}

/** 从 SSE 文本里取最后一条 `data:` 的 JSON-RPC 消息（streamable HTTP 允许用 SSE 回包） */
function lastSseMessage(text: string): JsonRpcMessage {
  const lines = text.split('\n')
  let payload: string | undefined
  for (const line of lines) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith('data:')) continue
    const data = trimmed.slice(5).trim()
    if (data.length > 0) payload = data
  }
  if (payload === undefined) throw new Error('SSE 回包里没有 data 行')
  return toMessage(JSON.parse(payload))
}

/** 边界解析：只取我们认识的字段，形状不对就当空消息（由调用方按 error / result 处理） */
function toMessage(value: unknown): JsonRpcMessage {
  const record = asRecord(value)
  if (record === undefined) return {}
  const message: JsonRpcMessage = {}
  const id = record['id']
  if (typeof id === 'number' || typeof id === 'string') message.id = id
  if (record['error'] !== undefined) {
    const error = asRecord(record['error'])
    message.error = {
      ...(typeof error?.['code'] === 'number' ? { code: error['code'] } : {}),
      ...(typeof error?.['message'] === 'string' ? { message: error['message'] } : {})
    }
  }
  if (record['result'] !== undefined) message.result = record['result']
  return message
}

/**
 * 出站 URL 校验（SSRF 边界）。
 *
 * URL 来自**用户自己的** mcp.json（与 pi 同级信任），但仍要卡死协议与形态：只允许 http/https、
 * 不允许内嵌凭据（`https://u:p@host`）、不接受 `file:` / `data:` 这类非网络协议。
 * 这样「测试连接」不会被当成任意协议代理。
 */
function assertProbeUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('url 不是合法地址')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支持的协议：${parsed.protocol}`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('url 里不允许内嵌凭据（请改用 headers）')
  }
  return parsed.toString()
}

/** http 握手：POST initialize（带 session id）→ POST tools/list */
async function handshakeHttp(
  target: McpHandshakeTargetHttp,
  options: McpHandshakeOptions,
  warnings: string[]
): Promise<StdioResult> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(resolveMap(target.headers, warnings) ?? {})
    }
    const initBody = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'pi-desktop', version: options.clientVersion ?? '0.0.0' }
      }
    }

    const url = assertProbeUrl(target.url)
    const initResponse = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(initBody),
      signal: controller.signal
    })
    if (initResponse.status === 401 || initResponse.status === 403) {
      return { tools: [], error: '需要登录（请在 pi 的 /mcp 或 `pi mcp login` 完成授权后重试）' }
    }
    if (!initResponse.ok) {
      return { tools: [], error: `initialize 失败：HTTP ${String(initResponse.status)}` }
    }
    const sessionId = initResponse.headers.get('mcp-session-id') ?? undefined
    const initText = await initResponse.text()
    const initMessage =
      initResponse.headers.get('content-type')?.includes('text/event-stream') === true
        ? lastSseMessage(initText)
        : toMessage(JSON.parse(initText))
    if (initMessage.error !== undefined) {
      return { tools: [], error: `服务器返回错误：${initMessage.error.message ?? '未知错误'}` }
    }
    const serverInfo = asRecord(asRecord(initMessage.result)?.['serverInfo'])
    const serverName = typeof serverInfo?.['name'] === 'string' ? serverInfo['name'] : undefined

    const listResponse = await fetch(url, {
      method: 'POST',
      headers: {
        ...headers,
        ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }),
        'mcp-protocol-version': PROTOCOL_VERSION
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      signal: controller.signal
    })
    if (!listResponse.ok) {
      return {
        tools: [],
        ...(serverName === undefined ? {} : { serverName }),
        error: `tools/list 失败：HTTP ${String(listResponse.status)}`
      }
    }
    const listText = await listResponse.text()
    const listMessage =
      listResponse.headers.get('content-type')?.includes('text/event-stream') === true
        ? lastSseMessage(listText)
        : toMessage(JSON.parse(listText))
    if (listMessage.error !== undefined) {
      return {
        tools: [],
        ...(serverName === undefined ? {} : { serverName }),
        error: `服务器返回错误：${listMessage.error.message ?? '未知错误'}`
      }
    }
    const list = asRecord(listMessage.result)?.['tools']
    const tools: string[] = []
    if (Array.isArray(list)) {
      for (const item of list) {
        const tool = asRecord(item)
        if (typeof tool?.['name'] === 'string') tools.push(tool['name'])
      }
    }
    return { tools, ...(serverName === undefined ? {} : { serverName }) }
  } catch (error) {
    const message = controller.signal.aborted ? `超时（${timeoutMs}ms）` : textOf(error)
    return { tools: [], error: `请求失败：${message}` }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 直接和一台 MCP 服务器握手。**永不抛错**：连不上也是结论（`state: 'failed'`）。
 */
export async function handshakeMcpServer(
  name: string,
  target: McpHandshakeTarget,
  options: McpHandshakeOptions = {}
): Promise<McpProbeOneResult> {
  const now = options.now ?? (() => Date.now())
  const startedAt = now()
  const warnings: string[] = []
  const outcome =
    target.kind === 'stdio'
      ? await handshakeStdio(target, options, warnings)
      : await handshakeHttp(target, options, warnings)

  const secrets = options.secrets ?? []
  const elapsedMs = Math.max(0, Math.round(now() - startedAt))
  const rawError =
    outcome.error === undefined ? undefined : [outcome.error, ...warnings].join('；').slice(0, 800)
  const error = rawError === undefined ? undefined : redactSecrets(rawError, secrets)

  return {
    name,
    kind: target.kind,
    state: error === undefined ? 'connected' : 'failed',
    ...(outcome.serverName === undefined ? {} : { serverName: outcome.serverName }),
    toolCount: outcome.tools.length,
    tools: outcome.tools.slice(0, 64),
    ...(error === undefined ? {} : { error }),
    elapsedMs
  }
}
