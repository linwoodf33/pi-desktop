import { spawn } from 'node:child_process'

/**
 * 外部命令作业框架（A48 S1，从 `pi-update` / `pi-package-installer` 抽出的**纯机制层**）。
 *
 * 只回答一个问题的「机制部分」：把一条外部命令跑起来，并把过程整理成调用方可以直接用的形态 ——
 *
 * - spawn：`shell: false` + 参数数组（零 shell 解析面），`prefixArgs` / `commandLine` 两种形态；
 * - 流式日志：按行切分、剥 ANSI、脱敏、单行截断、丢空行、只留尾部 N KB；
 * - 总超时：到点直接 SIGKILL 并把 `timedOut` 标出来；
 * - 取消：幂等，SIGTERM → 宽限期 → SIGKILL；
 * - 杀进程树：Windows 上补 `taskkill /PID <pid> /T /F`（杀掉 node shim 的子进程）；
 * - 终态：`result()` 一次性给出 `code` / `tailBuffer` / `canceled` / `timedOut` / `error`。
 *
 * **不做什么**（这是分层的意义）：
 * - 不做业务判定：退出码意味着什么、要不要复验版本、错误码怎么映射，全部留在调用方的状态机里；
 * - 不读配置、不做 IPC、不 import 任何业务模块（只依赖 `node:child_process`）；
 * - 不排队、不做单飞锁：同一时刻只允许一个作业是调用方的策略（见两处服务的 `active`）。
 *
 * 为什么把 `stripAnsi` / `redactLine` 也搬进来：它们只服务于「日志流」这一个机制，
 * 而 `pi-update` 曾经同时充当「机制宿主」和「业务实现」——两个角色的常量（单行 2000 字符、
 * 尾部 32KB）在两处服务里逐字重复，这就是要收敛的信号。
 */

/** 单行日志上限（IPC 里塞超长行没有意义） */
export const DEFAULT_MAX_LOG_LINE = 2_000
/** 日志尾部上限：只保留最近一段，避免把整段 npm 输出搬进 IPC / 内存 */
export const DEFAULT_LOG_TAIL_LIMIT = 32 * 1024
/** 整个作业的总预算：再慢就该让用户自己开终端了（与 A34 的 `APPLY_TIMEOUT_MS` 同值） */
export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60 * 1000
/** 取消时的宽限期（SIGTERM → 2s → SIGKILL） */
export const DEFAULT_CANCEL_GRACE_MS = 2_000

/** 命中即整行脱敏：安装日志里偶尔会打印 registry token / 代理凭据 */
const SENSITIVE_LINE_RE = /api[_-]?key|token|secret|bearer\s+[A-Za-z0-9._-]{8,}/i
/** 凭证 URL：`https://user:pass@host/...` → `https://***@host/...` */
const CREDENTIAL_URL_RE = /(\/\/)[^\s/@:]+:[^\s/@]+@/g

/* ------------------------------------------------------------------ *
 * 纯函数：清洗 / 脱敏 / 截断（单测直接吃这些）
 * ------------------------------------------------------------------ */

/**
 * 去掉 ANSI 控制符。
 *
 * 为什么必须做：安装/更新过程走 npm，其输出在有 TTY 暗示时带颜色码；这些字符
 * 进了 renderer 的纯文本日志会变成乱码，也会污染 `tailBuffer` 里的关键字匹配。
 */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex -- 匹配 ANSI 转义符（U+001B）是这里的唯一目的
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

/**
 * 单行脱敏。
 *
 * 策略是"宁可错杀"：命中敏感关键字就整行替换成 `[redacted]`，而不是只遮值 ——
 * 日志格式不归我们控制，局部替换很容易漏掉（比如 `token: abc` 与 `token=abc`）。
 */
export function redactLine(line: string): string {
  const withoutCredentials = line.replace(CREDENTIAL_URL_RE, '$1***@')
  return SENSITIVE_LINE_RE.test(withoutCredentials) ? '[redacted]' : withoutCredentials
}

function truncateText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/* ------------------------------------------------------------------ *
 * 子进程契约
 * ------------------------------------------------------------------ */

export interface JobExitInfo {
  code: number | null
  signal: string | null
}

/**
 * 子进程句柄抽象（默认 `spawnChild`；单测注入 fake，服务层也透传注入点）。
 *
 * 刻意做成"订阅式"而不是 `EventEmitter`：调用方只需要这四个事件，
 * 测试里的假实现也只需要几个数组，不必模拟 Node 的流。
 */
export interface JobChild {
  readonly pid: number | undefined
  onStdout(listener: (chunk: string) => void): void
  onStderr(listener: (chunk: string) => void): void
  onError(listener: (error: Error) => void): void
  onExit(listener: (info: JobExitInfo) => void): void
  kill(signal: NodeJS.Signals): void
}

export interface JobSpec {
  command: string
  args: readonly string[]
  /** 前导参数（如 `.cmd` 解析出的 node shim：`command = node.exe`、`prefixArgs = [入口脚本]`） */
  prefixArgs?: readonly string[]
  /**
   * 把参数拼成**一条**命令行字符串（`cmd.exe /d /s /c` 兜底形态）。
   * 存在时 `args` 由它负责拼装，`prefixArgs` 只是前导开关 —— 与 `PiLaunchSpec` 语义一致。
   */
  commandLine?: (args: string[]) => string
  /** Windows 上按 verbatim 方式传参（由启动描述决定） */
  windowsVerbatimArguments?: boolean
  /** 默认 `true`（不弹控制台窗口） */
  windowsHide?: boolean
  cwd?: string
  env?: NodeJS.ProcessEnv
}

export type JobEvent =
  | { readonly jobId: string; readonly kind: 'log'; readonly line: string }
  | {
      readonly jobId: string
      readonly kind: 'progress'
      readonly ratio: number
      readonly total?: number
    }

export interface JobOptions {
  /** 调用方生成的作业 id（沿用其事件契约，框架不自己造 id） */
  jobId: string
  /** 只有 `log` / `progress` 两类事件；`progress` 由调用方在 `onStdoutChunk` 里自行发出 */
  emit: (event: JobEvent) => void
  /** 总超时；默认 `DEFAULT_JOB_TIMEOUT_MS`（10 分钟） */
  timeoutMs?: number
  /** 取消宽限期；默认 `DEFAULT_CANCEL_GRACE_MS`（2s） */
  cancelGraceMs?: number
  /** 原始 stdout 分片（下载进度等定制解析用；行级日志仍照常产生） */
  onStdoutChunk?: (chunk: string) => void
  /** 单行上限；默认 `DEFAULT_MAX_LOG_LINE` */
  maxLogLine?: number
  /** 日志尾部上限；默认 `DEFAULT_LOG_TAIL_LIMIT` */
  logTailLimit?: number
  /** spawn 注入点（单测用假实现）；省略则用 `spawnChild`（`node:child_process`） */
  spawnImpl?: (spec: JobSpec) => JobChild
  /** 杀进程树的注入点；省略则 Windows 上 `taskkill /PID <pid> /T /F` */
  killTree?: (pid: number) => void
  /** 平台注入点（单测断言 Windows / 非 Windows 分支）；默认 `process.platform` */
  platform?: NodeJS.Platform
}

export interface JobResult {
  /** 退出码；`null` 表示被信号结束、超时或根本没起来 */
  code: number | null
  /** 已脱敏的行日志尾部（原始形态，调用方自己决定 trim / 截断） */
  tailBuffer: string
  /** 收到过取消请求 */
  canceled: boolean
  /** 因总超时被结束 */
  timedOut: boolean
  /** spawn 层错误（可执行文件不存在等）；此时不会再有 exit */
  error?: Error
  /**
   * `error` 的来源：`spawn` = 调用 spawn 时同步抛错；`child` = 子进程的 `error` 事件。
   *
   * 为什么机制层要区分：调用方对这两种情况的文案不同（"无法启动" vs "启动失败"），
   * 抽取时必须能还原，否则日志会变。
   */
  errorSource?: 'spawn' | 'child'
}

export interface JobHandle {
  readonly pid: number | undefined
  /** 终态（只 resolve 一次；不 reject） */
  result(): Promise<JobResult>
  /** 取消（幂等）：SIGTERM → 宽限期 → SIGKILL；未 spawn 时只置标记 */
  cancel(): void
  isDone(): boolean
}

/* ------------------------------------------------------------------ *
 * 默认实现：spawn / killTree
 * ------------------------------------------------------------------ */

/** 拼装最终 argv：`commandLine` 存在时由它负责参数部分（`prefixArgs` 仍在最前） */
export function composeArgv(spec: JobSpec): string[] {
  const prefix = spec.prefixArgs ?? []
  return spec.commandLine !== undefined
    ? [...prefix, spec.commandLine([...spec.args])]
    : [...prefix, ...spec.args]
}

/**
 * 默认 spawn：`shell: false` + 参数数组（零 shell 解析面）。
 *
 * `options.cwd` / `options.env` 均可选：不传就与改造前**完全一致**（继承当前进程的 cwd
 * 与环境）。之所以要能传：`mcp list` 这类只读探测必须跑在用户项目根，让项目级
 * `.mcp.json` 参与解析；`npm i -g` 则要注入私有 Node 的 PATH。
 */
export function spawnChild(spec: JobSpec): JobChild {
  const child = spawn(spec.command, composeArgv(spec), {
    shell: false,
    windowsHide: spec.windowsHide ?? true,
    ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
    ...(spec.env === undefined ? {} : { env: spec.env }),
    ...(spec.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
    stdio: ['ignore', 'pipe', 'pipe']
  })

  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')

  return {
    pid: child.pid,
    onStdout: (listener) => {
      child.stdout?.on('data', (chunk: string) => {
        listener(chunk)
      })
    },
    onStderr: (listener) => {
      child.stderr?.on('data', (chunk: string) => {
        listener(chunk)
      })
    },
    onError: (listener) => {
      child.once('error', listener)
    },
    onExit: (listener) => {
      child.once('close', (code, signal) => {
        listener({ code, signal })
      })
    },
    kill: (signal) => {
      try {
        child.kill(signal)
      } catch {
        /* 进程可能已退出：忽略 */
      }
    }
  }
}

/** Windows：杀掉整棵进程树（node shim 真正干活的子进程不在我们手上） */
function defaultKillTree(pid: number): void {
  try {
    // pid 只来自 spawn 句柄的数字；参数走数组、shell:false，不拼命令行
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore'
    })
  } catch {
    /* taskkill 不可用：SIGKILL 已经发了 */
  }
}

/* ------------------------------------------------------------------ *
 * 作业本体
 * ------------------------------------------------------------------ */

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => {}
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve
  })
  return {
    promise,
    resolve: (value: T) => {
      resolveFn(value)
    }
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * 跑一条外部命令。
 *
 * 返回的 `JobHandle` 立即可用：`pid` 可能还是 `undefined`（spawn 抛错时永远没有），
 * `result()` 是**唯一的终态出口**（不 reject：spawn 错误也走 `result().error`）。
 */
export function runJob(spec: JobSpec, options: JobOptions): JobHandle {
  const jobId = options.jobId
  const maxLogLine = options.maxLogLine ?? DEFAULT_MAX_LOG_LINE
  const tailLimit = options.logTailLimit ?? DEFAULT_LOG_TAIL_LIMIT
  const timeoutMs = options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS
  const platform = options.platform ?? process.platform
  const killTree = options.killTree ?? defaultKillTree
  const spawnImpl = options.spawnImpl ?? spawnChild

  const deferred = createDeferred<JobResult>()
  let child: JobChild | undefined
  let canceled = false
  let settled = false
  /** 已清洗的行日志尾部（最多 `tailLimit`） */
  let tailBuffer = ''
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined

  function emitSafe(event: JobEvent): void {
    try {
      options.emit(event)
    } catch {
      /* renderer 可能已销毁：事件丢失不影响作业本身 */
    }
  }

  /* ---------------------------------------------------------------- *
   * 日志流
   * ---------------------------------------------------------------- */

  function emitLogLine(raw: string): void {
    const cleaned = stripAnsi(raw).replace(/\r+$/, '')
    const redacted = redactLine(cleaned)
    const line = truncateText(redacted, maxLogLine)
    // 空行不推给 renderer（npm 输出里大量空行只会把日志撑长）
    if (line.trim().length === 0) return

    tailBuffer += `${line}\n`
    if (tailBuffer.length > tailLimit) {
      tailBuffer = tailBuffer.slice(-tailLimit)
    }
    emitSafe({ jobId, kind: 'log', line })
  }

  /** 按行切分流式输出（chunk 边界可能落在一行中间，必须留 buffer） */
  function attachStream(subscribe: (listener: (chunk: string) => void) => void): void {
    let buffer = ''
    subscribe((chunk) => {
      buffer += chunk
      const parts = buffer.split(/\r?\n/)
      buffer = parts.pop() ?? ''
      for (const part of parts) emitLogLine(part)
    })
  }

  function clearTimers(): void {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
  }

  /** 结束进程：先给 SIGTERM；Windows 上再补一刀 taskkill /T（杀掉 node shim 的子进程树） */
  function killJob(signal: NodeJS.Signals): void {
    const target = child
    if (target === undefined) return
    try {
      target.kill(signal)
    } catch {
      /* 已退出 */
    }
    if (platform === 'win32' && typeof target.pid === 'number') {
      killTree(target.pid)
    }
  }

  /** 唯一终态出口（`settled` 保证只 resolve 一次） */
  function finish(result: Omit<JobResult, 'tailBuffer' | 'canceled'>): void {
    if (settled) return
    settled = true
    clearTimers()
    deferred.resolve({ ...result, tailBuffer, canceled })
  }

  function cancel(): void {
    // 幂等：已结束 / 已取消都直接返回
    if (settled || canceled) return
    canceled = true
    // 还没 spawn 时只置标记（调用方在 spawn 之后才可能拿到句柄）
    if (child === undefined) return
    killJob('SIGTERM')
    killTimer = setTimeout(() => {
      if (settled) return
      killJob('SIGKILL')
    }, cancelGraceMs)
    killTimer.unref?.()
  }

  const handle: JobHandle = {
    get pid() {
      return child?.pid
    },
    result: () => deferred.promise,
    cancel,
    isDone: () => settled
  }

  /* ---------------------------------------------------------------- *
   * 启动
   * ---------------------------------------------------------------- */

  try {
    child = spawnImpl(spec)
  } catch (error) {
    // spawn 抛错（参数非法、路径为空等）：不会有 exit，直接以 error 收尾
    finish({ code: null, timedOut: false, error: toError(error), errorSource: 'spawn' })
    return handle
  }

  const spawned = child

  // 流式日志（stdout / stderr 同格式清洗后都推给调用方）
  attachStream((listener) => {
    spawned.onStdout(listener)
  })
  attachStream((listener) => {
    spawned.onStderr(listener)
  })
  if (options.onStdoutChunk !== undefined) {
    const onChunk = options.onStdoutChunk
    spawned.onStdout((chunk) => {
      onChunk(chunk)
    })
  }

  // 总超时：卡死的 npm 不该把作业一直挂着
  timeoutTimer = setTimeout(() => {
    if (settled) return
    killJob('SIGKILL')
    finish({ code: null, timedOut: true })
  }, timeoutMs)
  timeoutTimer.unref?.()

  // spawn 层错误（可执行文件不存在等）：不会再有 exit
  spawned.onError((error) => {
    if (settled) return
    finish({ code: null, timedOut: false, error, errorSource: 'child' })
  })

  spawned.onExit((info) => {
    if (settled) return
    finish({ code: info.code, timedOut: false })
  })

  return handle
}
