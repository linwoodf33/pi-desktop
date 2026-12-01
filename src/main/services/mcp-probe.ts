import { spawn } from 'node:child_process'

import type { McpProbeResult, McpProbeServer } from '../../shared/contracts/mcp'
import { IpcFailure } from '../../shared/contracts/result'
import type { PiLaunchSpec } from '../transport/types'

import { defaultSpawnPi, stripAnsi } from './pi-update'
import type { SpawnHandle } from './pi-update'

/**
 * MCP 连接探测（`pi mcp list --json`）：只读，供 UI 的「测试连接」按钮使用。
 *
 * 四个必须踩准的点：
 * 1. **exit code 不是结论**。pi 只要有一条启用服务器连不上、或任一条目非法，就 `exit 1`，
 *    但 JSON 仍然完整输出。所以判定成败一律看 `servers[].state` / `errors`；把非 0 退出码
 *    当失败，会让「4 个里连上 3 个」这种正常结论整体消失。
 * 2. `transport` 是 pi 拼出来的**可读串**（如 `npx --yes foo`），不是结构化字段：
 *    原样当摘要展示即可，不要试图解析出 command / args。
 * 3. 探测**必须有上限**：连不上的服务器会让 `pi mcp list` 长时间挂住甚至永不返回。
 *    20s 到点就杀进程树（Windows 补 `taskkill /T /F`，否则 node shim 的子进程会留活口），
 *    并且**照样返回成功结果**（`timedOut: true`）—— 超时是探测结论，不是 IPC 失败。
 * 4. **必须脱敏**：`error` 里经常整段回显服务器配置，含 env / header 里的 token。
 *    调用方把已知密钥字面量传进来，长度 ≥6 的一律换成 `••••`。
 *
 * 本服务只读：只执行 `mcp list`，绝不修改任何配置文件。
 */

/** 探测总预算：给慢服务器留足时间，又不至于让 UI 无限转圈 */
const PROBE_TIMEOUT_MS = 20_000
/** 正常输出只有几 KB；挡住病态输出（某个服务器把大清单打进 stdout） */
const MAX_STDOUT_CHARS = 256 * 1024
/** stderr 只留诊断用的尾巴 */
const MAX_STDERR_CHARS = 32 * 1024
/** 非 JSON 时的尾部摘要（契约 `outputTail`） */
const MAX_OUTPUT_TAIL = 4_000
/** 单条 error 上限：IPC 里塞整段日志没有意义 */
const MAX_ERROR_TEXT = 2_000
/** 太短的「密钥」不替换：否则会把 `abc` 这类正常文本也打成马赛克 */
const MIN_SECRET_LENGTH = 6
const MASK = '••••'

/** 传给 spawn 的可选项（cwd 缺省 = 继承当前进程，env 缺省 = 继承 + 注入） */
export interface McpProbeSpawnOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
}

export interface McpProbeDeps {
  /** 显式 pi 可执行文件（测试与已知路径时用）；省略则走 `launchPi` */
  piPath?: string
  /** 启动描述来源（通常是 pi-locator 的 `launch()`）；拿不到即视为 pi 未定位 */
  launchPi?: () => PiLaunchSpec | undefined | Promise<PiLaunchSpec | undefined>
  /** spawn 注入点（单测用假实现）；省略则用 `defaultSpawnPi` */
  spawnPi?: (spec: PiLaunchSpec, argv: string[], options?: McpProbeSpawnOptions) => SpawnHandle
  /** 探测子进程的工作目录（应在用户项目根，让项目级 mcp.json 参与解析） */
  projectRoot?: string
  /** 追加到子进程环境的变量（继承 `process.env` 之后覆盖） */
  env?: NodeJS.ProcessEnv
  /** 已知密钥字面量（取自两份 mcp.json 的 env / header 值） */
  secrets?: readonly string[]
  /** 覆盖超时（单测压缩时间用） */
  timeoutMs?: number
  now?: () => number
}

export interface McpProbe {
  /** 永不因「探测结论为坏」而抛错；只有 pi 未定位才抛 `IpcFailure('PI_NOT_FOUND')` */
  probe(): Promise<McpProbeResult>
}

/** 字符级截断（加省略号，便于 UI 看出「这里被切了」） */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 脱敏 + 剥 ANSI。
 *
 * 为什么整串替换而不是只遮一部分：这些字面量就是要被隐藏的值本身，出现几次遮几次最省心。
 * 先剥 ANSI 再替换，否则颜色码会把密钥从中间劈开（`s\x1b[0mecret`）。
 */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  const cleaned = stripAnsi(text)
  if (secrets.length === 0) return cleaned
  // 长的先替换：先换短串会把长串切碎，剩下的碎片再也匹配不上
  const ordered = [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length)
  let result = cleaned
  for (const secret of ordered) result = result.split(secret).join(MASK)
  return result
}

const readText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined

/** 单条服务器：字段缺失一律降级，未知字段忽略（pi 随时可能加字段） */
function normalizeServer(entry: unknown, secrets: readonly string[]): McpProbeServer | undefined {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
  const record = entry as Record<string, unknown>

  const rawName = readText(record['name'])
  // 没有名字的条目无从展示、也无法归并，直接丢
  if (rawName === undefined) return undefined

  const scope = record['scope']
  const tools = record['tools']
  const rawError = readText(record['error'])
  // state 缺失时退化成「看得懂但不猜」的值；enabled:false 是最有信息量的那一种
  const state = readText(record['state']) ?? (record['enabled'] === false ? 'disabled' : 'unknown')

  return {
    name: redactSecrets(rawName, secrets),
    ...(scope === 'user' || scope === 'project' ? { scope } : {}),
    state,
    toolCount: Array.isArray(tools) ? tools.length : 0,
    ...(rawError === undefined
      ? {}
      : { error: truncate(redactSecrets(rawError, secrets), MAX_ERROR_TEXT) })
  }
}

interface ParsedProbeList {
  servers: McpProbeServer[]
  errors: string[]
}

/** 宽松解析：只认 `servers` / `errors` 两个数组，其余字段（含未来新增）一律忽略 */
function parseListOutput(stdout: string, secrets: readonly string[]): ParsedProbeList | undefined {
  let payload: unknown
  try {
    payload = JSON.parse(stdout) as unknown
  } catch {
    return undefined
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>

  const rawServers = record['servers']
  const rawErrors = record['errors']
  const servers = Array.isArray(rawServers)
    ? rawServers.flatMap((entry) => {
        const normalized = normalizeServer(entry, secrets)
        return normalized === undefined ? [] : [normalized]
      })
    : []
  const errors = Array.isArray(rawErrors)
    ? rawErrors.flatMap((item) => {
        const text = readText(item)
        return text === undefined ? [] : [truncate(redactSecrets(text, secrets), MAX_ERROR_TEXT)]
      })
    : []

  return { servers, errors }
}

/** 结束进程树：SIGKILL +（Windows）taskkill /T /F，口径与 pi-update 的 killJob 一致 */
function killProcessTree(handle: SpawnHandle): void {
  try {
    handle.kill('SIGKILL')
  } catch {
    /* 进程可能已退出：忽略 */
  }
  if (process.platform === 'win32' && typeof handle.pid === 'number') {
    try {
      // pid 来自 spawn 句柄的数字，参数走数组 + shell:false，不拼命令行
      spawn('taskkill', ['/PID', String(handle.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      })
    } catch {
      /* taskkill 不可用：SIGKILL 已经发了 */
    }
  }
}

/** 追加并封顶：超限后继续丢弃，绝不因为输出爆炸抛错 */
function appendCapped(buffer: string, chunk: string, max: number): string {
  if (buffer.length >= max) return buffer
  return (buffer + chunk).slice(0, max)
}

export function createMcpProbe(deps: McpProbeDeps = {}): McpProbe {
  const now = deps.now ?? (() => Date.now())
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS
  const spawnFn = deps.spawnPi ?? defaultSpawnPi
  const secrets = deps.secrets ?? []

  async function resolveSpec(): Promise<PiLaunchSpec> {
    const explicit = deps.piPath?.trim()
    if (explicit !== undefined && explicit.length > 0) return { command: explicit }
    const spec = await deps.launchPi?.()
    if (spec === undefined) {
      throw new IpcFailure(
        'PI_NOT_FOUND',
        '未定位到 pi 可执行文件：请在「设置」里指定 pi 路径（或先用顶栏「诊断」确认 pi 状态），再重试探测'
      )
    }
    return spec
  }

  async function probe(): Promise<McpProbeResult> {
    const startedAt = now()
    const spec = await resolveSpec()

    // 用对象而不是散装 let：属性由回调赋值，读的时候不会被控制流分析当成「恒为初值」
    const state: { exitCode: number | null; timedOut: boolean; spawnError?: string } = {
      exitCode: null,
      timedOut: false
    }
    let stdout = ''
    let stderr = ''

    const child = spawnFn(spec, ['mcp', 'list', '--json'], {
      ...(deps.projectRoot === undefined ? {} : { cwd: deps.projectRoot }),
      env: deps.env === undefined ? process.env : { ...process.env, ...deps.env }
    })

    await new Promise<void>((resolve) => {
      let settled = false
      // 用持有者对象而不是 let：settle 需要提前引用定时器，而「先声明后赋值」会被 prefer-const 拦下
      const holder: { timeout?: ReturnType<typeof setTimeout> } = {}

      const settle = (): void => {
        if (settled) return
        settled = true
        clearTimeout(holder.timeout)
        resolve()
      }

      holder.timeout = setTimeout(() => {
        // 已等满预算：不再给宽限期（见文件头第 3 条：超时也是一次成功的探测）
        state.timedOut = true
        killProcessTree(child)
        settle()
      }, timeoutMs)
      // 不拖住进程退出：诊断探测不该成为进程存活的原因
      holder.timeout.unref()

      child.onStdout((chunk) => {
        stdout = appendCapped(stdout, chunk, MAX_STDOUT_CHARS)
      })
      child.onStderr((chunk) => {
        stderr = appendCapped(stderr, chunk, MAX_STDERR_CHARS)
      })
      child.onError((error) => {
        state.spawnError = error.message
        settle()
      })
      child.onExit((info) => {
        state.exitCode = info.code
        settle()
      })
    })

    const elapsedMs = Math.max(0, Math.round(now() - startedAt))
    const parsed = parseListOutput(stdout, secrets)
    const spawnNote =
      state.spawnError === undefined
        ? undefined
        : truncate(redactSecrets(state.spawnError, secrets), MAX_ERROR_TEXT)

    if (parsed === undefined) {
      // 解析失败不是 IPC 失败：输出可能被日志污染，也可能被超时切断。
      // 结论是「这次没读到 JSON」，把 stdout 尾部留给 UI 做诊断。
      const stderrNote =
        stderr.trim().length === 0
          ? undefined
          : truncate(redactSecrets(stderr, secrets), MAX_ERROR_TEXT)
      const note = spawnNote ?? stderrNote
      const tail = truncate(redactSecrets(stdout, secrets), MAX_OUTPUT_TAIL)
      return {
        exitCode: state.exitCode,
        elapsedMs,
        timedOut: state.timedOut,
        servers: [],
        errors: note === undefined ? [] : [note],
        ...(tail.trim().length === 0 ? {} : { outputTail: tail })
      }
    }

    return {
      exitCode: state.exitCode,
      elapsedMs,
      timedOut: state.timedOut,
      servers: parsed.servers,
      errors: spawnNote === undefined ? parsed.errors : [...parsed.errors, spawnNote]
    }
  }

  return { probe }
}
