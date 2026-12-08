import { existsSync, readFileSync } from 'node:fs'
import { posix, win32 } from 'node:path'

import { buildCmdCommandLine } from '../transport/local-connection'

import {
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_JOB_TIMEOUT_MS,
  runJob,
  type JobChild,
  type JobEvent,
  type JobHandle,
  type JobResult,
  type JobSpec
} from './job-runner'
import { extractNodeShimScript } from './pi-locator'

/**
 * `npm i -g` 安装 pi（A48 S2 的**唯一**执行面）。
 *
 * 为什么单独一个模块，而不是塞进 `onboarding.ts`：
 * 1. **argv 是安全边界**：这条命令会以当前用户身份写全局目录，参数必须永远是
 *    「数组 + `shell: false`」，且版本 pin 只能来自本文件的常量（绝不 `latest`、绝不拼串）。
 *    把它关在一个文件里，回归锁（单测逐项断言 argv）就有了唯一目标；
 * 2. `.cmd` 的可执行性：Windows 上 `npm.cmd` **不能**在 `shell: false` 下直接 spawn
 *    （Node 20.12+ 直接 EINVAL）。这里复用 pi-locator 的 node-shim 解析：
 *    `npm.cmd` → `node.exe <npm-cli.js>`，参数仍是数组，零 shell 解析面；
 * 3. `npm config get prefix` 的结果要喂给 locator（R2：企业常把 prefix 改到 `D:\npm-global`，
 *    此时 `%APPDATA%\npm\pi.cmd` 这条常见路径并不成立）。
 *
 * 本模块不认识「引导状态机」，只回答：命令怎么拼、进程怎么起、prefix 是哪个。
 */

/** pi 的 npm 包名（不带版本） */
export const DEFAULT_PI_PACKAGE = '@earendil-works/pi-coding-agent'

/**
 * 一键安装的**版本 pin**。
 *
 * 为什么不用 `latest`：这个按钮是「让一台没有 pi 的机器能用起来」的第一跳，
 * 它装的版本必须是我们验证过的那一个 —— `latest` 会在某天悄悄变成未验证的新版本，
 * 而我们没有任何机会在用户机器上回滚。升级走 A34 的 `pi update`。
 */
export const PINNED_PI_VERSION = '1.7.0'

/** 安装目标（`name@version`）：与 `manual.piCommand` 用的是**同一份** pin */
export const PINNED_PI_PACKAGE = `${DEFAULT_PI_PACKAGE}@${PINNED_PI_VERSION}`

/**
 * `npm i -g` 的固定前缀参数。
 *
 * `--ignore-scripts`：npm 默认会执行包里的 `postinstall`。我们只想要 pi 的 JS 入口，
 * 不需要它临时跑任意脚本；少一次执行面，也少一类「装完机器上多出个东西」。
 */
export const PI_INSTALL_ARGS_PREFIX = ['i', '-g', '--ignore-scripts'] as const

/** 完整 argv（不含 `npm` 自身）：单测的回归锁断言的就是这个数组 */
export function piInstallArgs(packageSpec: string = PINNED_PI_PACKAGE): string[] {
  return [...PI_INSTALL_ARGS_PREFIX, packageSpec]
}

/* ------------------------------------------------------------------ *
 * npm 可执行文件定位
 * ------------------------------------------------------------------ */

const NPM_NAMES_WIN = ['npm.cmd', 'npm.exe', 'npm'] as const
const NPM_NAMES_POSIX = ['npm'] as const

type PathModule = typeof win32

/**
 * 在某个目录里找一个 npm 可执行文件。
 *
 * 先用「文件名直拼 + `fileExists`」，再退回目录列表的**大小写不敏感**匹配：
 * Windows 上 `NPM.CMD` 与 `npm.cmd` 是同一个文件，但字符串比较不是。
 */
function findNpmInDir(
  p: PathModule,
  dir: string,
  names: readonly string[],
  fileExists: (path: string) => boolean,
  listDir: (path: string) => string[]
): string | undefined {
  for (const name of names) {
    const candidate = p.join(dir, name)
    if (fileExists(candidate)) return candidate
  }
  let entries: string[]
  try {
    entries = listDir(dir)
  } catch {
    return undefined
  }
  const wanted = new Set(names.map((name) => name.toLowerCase()))
  const hit = entries.find((entry) => wanted.has(entry.toLowerCase()))
  if (hit === undefined) return undefined
  const full = p.join(dir, hit)
  return fileExists(full) ? full : undefined
}

/**
 * 由 `node.exe` 所在目录推导 npm。
 *
 * 顺序：**node 旁边的 npm**（官方安装器把两者放同一目录，这是唯一能保证
 * 「node 与 npm 版本匹配」的来源）→ PATH。
 *
 * 为什么不先查 PATH：`process.env.PATH` 是进程启动时的快照（R3）。用户刚装完 Node
 * 就点我们的按钮时，PATH 里还没有它；而 `probeNode()` 用的是「文件存在性」探测，
 * 同一个 `nodePath` 就是最可靠的锚点。全程**绝对路径**，不依赖 PATH 查找。
 */
export function resolveNpmExecutable(
  platform: NodeJS.Platform,
  nodePath: string | undefined,
  env: NodeJS.ProcessEnv,
  fileExists: (path: string) => boolean,
  listDir: (path: string) => string[]
): string | undefined {
  const p = platform === 'win32' ? win32 : posix
  const names: readonly string[] = platform === 'win32' ? NPM_NAMES_WIN : NPM_NAMES_POSIX

  if (nodePath !== undefined && nodePath.length > 0) {
    const besideNode = findNpmInDir(p, p.dirname(nodePath), names, fileExists, listDir)
    if (besideNode !== undefined) return besideNode
  }

  const delimiter = platform === 'win32' ? ';' : ':'
  const pathValue = env['PATH'] ?? env['Path'] ?? ''
  for (const raw of pathValue.split(delimiter)) {
    const dir = raw.trim()
    if (dir.length === 0) continue
    const hit = findNpmInDir(p, dir, names, fileExists, listDir)
    if (hit !== undefined) return hit
  }
  return undefined
}

/* ------------------------------------------------------------------ *
 * 作业描述（纯函数，注入齐全时零 I/O）
 * ------------------------------------------------------------------ */

export interface NpmSpecOptions {
  npmCommand: string
  args: readonly string[]
  platform: NodeJS.Platform
  /** `npm.cmd` 旁边的 `node.exe`（win32 走 node shim 时必须能解析到） */
  nodePath?: string
  comspec?: string
  fileExists?: (path: string) => boolean
  readText?: (path: string) => string | undefined
}

/**
 * 把「跑一次 npm」翻译成 `job-runner` 的 `JobSpec`。
 *
 * 两条路径，最终都由 `job-runner` 以 `shell: false` 启动：
 * 1. Windows 的 `.cmd/.bat`：解析出 npm 的 JS 入口 → `node.exe <npm-cli.js> <args...>`，
 *    参数是数组，绕过 cmd.exe 的引号 / `%` 展开语义；
 * 2. 解析不到（非标准 shim）：退回 `cmd.exe /d /s /c`，整行由 `buildCmdCommandLine`
 *    拼装并**逐个校验**实参（含 `"` / `%` / 换行直接抛 VALIDATION）。这里的实参全是
 *    常量，仍然走同一条校验 —— 不让「反正是常量」成为将来的漏洞。
 */
export function buildNpmCommandSpec(options: NpmSpecOptions): JobSpec {
  const { npmCommand, args, platform } = options
  const p = platform === 'win32' ? win32 : posix
  const fileExists = options.fileExists ?? ((path: string): boolean => existsSync(path))
  const readText =
    options.readText ??
    ((path: string): string | undefined => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return undefined
      }
    })

  const lower = npmCommand.toLowerCase()
  if (platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    const text = readText(npmCommand)
    const rel = text === undefined ? undefined : extractNodeShimScript(text)
    if (rel !== undefined) {
      const scriptPath = p.resolve(p.dirname(npmCommand), rel)
      const nodePath = options.nodePath ?? p.join(p.dirname(npmCommand), 'node.exe')
      if (fileExists(scriptPath) && fileExists(nodePath)) {
        return {
          command: nodePath,
          prefixArgs: [scriptPath],
          args: [...args],
          windowsHide: true
        }
      }
    }
    return {
      command: options.comspec ?? 'cmd.exe',
      prefixArgs: ['/d', '/s', '/c'],
      args: [...args],
      windowsVerbatimArguments: true,
      commandLine: (values: string[]) => buildCmdCommandLine(npmCommand, values),
      windowsHide: true
    }
  }

  return { command: npmCommand, args: [...args], windowsHide: true }
}

/* ------------------------------------------------------------------ *
 * `npm config get prefix`
 * ------------------------------------------------------------------ */

export interface NpmPrefixOptions {
  platform?: NodeJS.Platform
  nodePath?: string
  comspec?: string
  timeoutMs?: number
  spawnImpl?: (spec: JobSpec) => JobChild
  killTree?: (pid: number) => void
  fileExists?: (path: string) => boolean
  readText?: (path: string) => string | undefined
}

/**
 * 读 npm 的全局 prefix（失败即 `undefined`，不抛错）。
 *
 * 用途只有一个：装完之后 pi 不在 PATH 里时，去 `<prefix>/pi.cmd` 再找一次（R2）。
 * 所以这里失败**不是**安装失败 —— 常见路径命中时根本不会调用它。
 */
export async function readNpmGlobalPrefix(
  npmCommand: string,
  options: NpmPrefixOptions = {}
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform
  const spec = buildNpmCommandSpec({
    npmCommand,
    args: ['config', 'get', 'prefix'],
    platform,
    ...(options.nodePath === undefined ? {} : { nodePath: options.nodePath }),
    ...(options.comspec === undefined ? {} : { comspec: options.comspec }),
    ...(options.fileExists === undefined ? {} : { fileExists: options.fileExists }),
    ...(options.readText === undefined ? {} : { readText: options.readText })
  })

  let stdout = ''
  const prefixHandle = runJob(spec, {
    jobId: 'onboarding-npm-prefix',
    // 这条探测的输出不进日志抽屉：它只是一条路径，失败也没有可操作的诊断
    emit: () => {},
    timeoutMs: options.timeoutMs ?? 15_000,
    onStdoutChunk: (chunk) => {
      stdout += chunk
    },
    ...(options.spawnImpl === undefined ? {} : { spawnImpl: options.spawnImpl }),
    ...(options.killTree === undefined ? {} : { killTree: options.killTree })
  })

  const result = await prefixHandle.result()
  if (result.code !== 0) return undefined
  // npm 偶尔会先打印一行警告：取第一个「看起来是绝对路径」的行
  const p = platform === 'win32' ? win32 : posix
  return stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && p.isAbsolute(entry))
}

/** prefix → 可能落着 pi 的路径（Windows 上 `npm i -g` 生成 `pi.cmd`） */
export function piCandidatesForPrefix(prefix: string, platform: NodeJS.Platform): string[] {
  const dir = prefix.trim()
  if (dir.length === 0) return []
  const p = platform === 'win32' ? win32 : posix
  return platform === 'win32' ? [p.join(dir, 'pi.cmd'), p.join(dir, 'pi.exe')] : [p.join(dir, 'pi')]
}

/* ------------------------------------------------------------------ *
 * 执行
 * ------------------------------------------------------------------ */

export interface PiInstallOptions {
  jobId: string
  npmCommand: string
  platform: NodeJS.Platform
  /** 作业日志（已由 `job-runner` 剥 ANSI + 脱敏）；调用方负责映射到自己的事件契约 */
  emit: (event: JobEvent) => void
  packageSpec?: string
  nodePath?: string
  comspec?: string
  timeoutMs?: number
  cancelGraceMs?: number
  /** 注入点（单测拿假子进程；生产省略） */
  spawnImpl?: (spec: JobSpec) => JobChild
  killTree?: (pid: number) => void
  fileExists?: (path: string) => boolean
  readText?: (path: string) => string | undefined
}

export interface PiInstallJob {
  handle: JobHandle
  result: Promise<JobResult>
}

/**
 * 起一个 `npm i -g --ignore-scripts <pin>` 作业。
 *
 * **同步返回句柄**是刻意的：`onboarding.cancel()` 可能在任何 `await` 之间被调用，
 * 它必须拿到 `handle` 才能真的杀进程（而不是只置一个标记等作业自己结束）。
 */
export function startPiInstall(options: PiInstallOptions): PiInstallJob {
  const spec = buildNpmCommandSpec({
    npmCommand: options.npmCommand,
    args: piInstallArgs(options.packageSpec ?? PINNED_PI_PACKAGE),
    platform: options.platform,
    ...(options.nodePath === undefined ? {} : { nodePath: options.nodePath }),
    ...(options.comspec === undefined ? {} : { comspec: options.comspec }),
    ...(options.fileExists === undefined ? {} : { fileExists: options.fileExists }),
    ...(options.readText === undefined ? {} : { readText: options.readText })
  })

  const handle = runJob(spec, {
    jobId: options.jobId,
    emit: options.emit,
    timeoutMs: options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
    cancelGraceMs: options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
    ...(options.spawnImpl === undefined ? {} : { spawnImpl: options.spawnImpl }),
    ...(options.killTree === undefined ? {} : { killTree: options.killTree })
  })

  return { handle, result: handle.result() }
}
