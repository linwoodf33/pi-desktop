import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { MCP_EXPOSURE_VALUES, buildMcpEntry, maskMcpValue } from '../../shared/contracts/mcp'
import type {
  McpCatalogView,
  McpRemoveInput,
  McpRuntimeView,
  McpServerView,
  McpSetEnabledInput,
  McpTransportView,
  McpUpsertInput,
  McpWriteResult
} from '../../shared/contracts/mcp'
import { IpcFailure } from '../../shared/contracts/result'
// 单台探测的可执行配置类型：定义在握手服务里（含明文 env / header，不进 IPC）
import type { McpHandshakeTarget } from './mcp-handshake'

/**
 * MCP 服务配置读写（pi 的 `<agent-dir>/mcp.json` 与 `<project>/.pi/mcp.json`）。
 *
 * 硬约束：
 * 1. 两份文件合并成一份只读目录视图：用户级与项目级按 name 求并集，同名时项目级优先。
 *    项目级条目**可以只写 enabled / exposure** 表示「覆盖用户级设置」——这是合法条目，
 *    不是坏配置，绝不能给它挂 invalidReason。
 * 2. 密钥只进不出：env / header 的值只以 maskMcpValue 的掩码提示出现在视图里，返回值中
 *    不存在任何明文（不进 IPC、不进日志、不进审计）。
 * 3. 坏 JSON 拒改：目标文件解析失败直接 IpcFailure('VALIDATION')，文件字节保持不变 ——
 *    静默重写成空文件才是真正的数据损失。读视图时降级为空 + 可读文案，不抛异常。
 * 4. 写入可回退：同目录临时文件 + rename（同卷原子），覆盖前留
 *    mcp.json.bak-<yyyymmddHHMMSS>，只保留最近 MAX_BACKUPS 份；内容无变化不写盘、不备份。
 * 5. 绝不碰 mcp-auth.json：那是 OAuth 令牌存储，读写它会引入凭证泄漏面。
 *
 * 三个容易写错的字段语义：
 * - timeout 单位是**秒**（1–3600），不是毫秒；
 * - command 是**单个可执行文件**，不是 shell 串（不过 shell，传 "npx -y x" 会找不到程序）；
 * - 省略 enabled 等价于 true，所以「开启」一律用删键表达，避免留下 enabled: true 噪声。
 *
 * 生效时机：pi 在建立连接时读这些文件，改动对已连接的会话不生效，UI 需提示。
 */

/** 备份保留份数：够回退两次误操作，又不至于把 agent 目录塞满 */
export const MAX_BACKUPS = 3

interface JsonObject {
  [key: string]: unknown
}

export interface McpConfigStoreOptions {
  /** 覆盖 pi 的 agent 目录（默认 PI_CODING_AGENT_DIR 或 ~/.pi/agent） */
  agentDir?: string
  /**
   * pi 是否已定位。
   *
   * 允许传函数：定位是异步的、也可能在运行期才成功（用户先去设置里填路径），
   * 创建 store 时的布尔快照会一直停在 false。
   */
  piAvailable?: boolean | (() => boolean)
  env?: NodeJS.ProcessEnv
  homeDir?: string
}

export interface McpStorePaths {
  agentDir: string
  globalPath: string
  /** 未提供 projectRoot 时不存在 */
  projectPath?: string
}

export interface McpConfigStore {
  paths: (projectRoot?: string) => McpStorePaths
  /** 两份文件合并后的只读视图（env / header 只有掩码） */
  read: (projectRoot?: string) => McpCatalogView
  upsert: (input: McpUpsertInput, projectRoot?: string) => McpWriteResult
  remove: (input: McpRemoveInput, projectRoot?: string) => McpWriteResult
  setEnabled: (input: McpSetEnabledInput, projectRoot?: string) => McpWriteResult
  /**
   * **仅供主进程内部使用**：两份 mcp.json 里所有可能是密钥的字面量（env / headers 的值）。
   *
   * 为什么需要它：合并视图里只有 `key` + `hint`，明文只存在于文件原文；
   * 而 `pi mcp list --json` 的 error 经常整段回显配置（含 token），探测前必须拿到这些字面量
   * 才能脱敏。返回值**绝不**进入任何 IPC 出参。
   */
  secretsForRedaction: (projectRoot?: string) => string[]
  /**
   * **仅供主进程内部使用**：某台合并后的服务器的「可直接执行配置」（含 env / header 明文）。
   *
   * 单台探测要真的 spawn / 发请求，必须拿到明文；返回值**绝不**进 IPC 出参。
   * 返回 undefined = 条目不存在、形态不明（既没有 command 也没有 url）或不是对象。
   */
  handshakeTargetFor: (name: string, projectRoot?: string) => McpHandshakeTarget | undefined
}

/** 已建模字段；其余键（oauth / type / 自定义）算「额外字段」，写回时原样保留 */
const KNOWN_MCP_FIELDS = new Set([
  'command',
  'args',
  'cwd',
  'url',
  'env',
  'headers',
  'enabled',
  'exposure',
  'toolExposure',
  'timeout',
  'description'
])
const EXPOSURE_VALUES = new Set<string>(MCP_EXPOSURE_VALUES)

type Exposure = NonNullable<McpServerView['exposure']>
type TransportKind = 'stdio' | 'http'
type Warn = (message: string) => void

/** 一份 settings.json 的读取结果（不存在不是错误，坏 JSON 才记 error） */
interface SettingsState {
  path: string
  config: JsonObject | undefined
  error: string | undefined
}

/** 某份文件里某个 name 的存在性（JSON 没有 undefined 值，所以必须显式带 present） */
interface SideEntry {
  present: boolean
  value: unknown
}

interface FileState {
  exists: boolean
  config: JsonObject | undefined
  error: string | undefined
}

interface LoadedFile {
  path: string
  exists: boolean
  /** 原始文本；文件不存在时 undefined（用于「内容无变化不写盘」的逐字比较） */
  text: string | undefined
  config: JsonObject
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function typeName(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  return typeof value
}

function errText(prefix: string, error: unknown): string {
  return `${prefix}：${error instanceof Error ? error.message : '未知错误'}`
}

/** 未建模字段名：UI 需提示「这些字段客户端不解释，但写回会保留」 */
function extraFields(entry: JsonObject): string[] {
  return Object.keys(entry)
    .filter((key) => !KNOWN_MCP_FIELDS.has(key))
    .sort()
}

/** 传输方式判定：type 是旧式声明，结构字段（command / url）优先 */
function detectKind(entry: JsonObject): TransportKind | undefined {
  if (asString(entry['command']) !== undefined) return 'stdio'
  if (asString(entry['url']) !== undefined) return 'http'
  const type = asString(entry['type'])
  if (type === 'stdio') return 'stdio'
  if (
    type === 'http' ||
    type === 'sse' ||
    type === 'streamable-http' ||
    type === 'streamableHttp'
  ) {
    return 'http'
  }
  return undefined
}

/** 条目是否自己声明了传输方式：决定它是独立条目还是「只改 enabled / exposure」的覆盖条目 */
function declaresTransport(entry: JsonObject): boolean {
  return (
    asString(entry['command']) !== undefined ||
    asString(entry['url']) !== undefined ||
    asString(entry['type']) !== undefined
  )
}

/** env / header 的键名 + 掩码提示（永不返回明文；非字符串值一律全遮） */
function secretKeys(value: unknown): { key: string; hint: string }[] {
  if (!isObject(value)) return []
  return Object.keys(value)
    .sort()
    .map((key) => {
      const raw = value[key]
      return { key, hint: typeof raw === 'string' ? maskMcpValue(raw) : '••••' }
    })
}

function transportView(entry: JsonObject, kind: TransportKind): McpTransportView | undefined {
  if (kind === 'http') {
    const url = asString(entry['url'])
    return url === undefined
      ? undefined
      : { kind: 'http', url, headerKeys: secretKeys(entry['headers']) }
  }
  const command = asString(entry['command'])
  // 只有 type: stdio 没有 command：渲染不出有效视图，交给调用方给 invalidReason
  if (command === undefined) return undefined
  const rawArgs = entry['args']
  const args = Array.isArray(rawArgs)
    ? rawArgs.filter((i): i is string => typeof i === 'string')
    : []
  return {
    kind: 'stdio',
    command,
    args,
    hasCwd: asString(entry['cwd']) !== undefined,
    envKeys: secretKeys(entry['env'])
  }
}

/** url 摘要去掉 query / hash：令牌常藏在 query 里，摘要不能把它带进 UI 与日志 */
function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname)
  } catch {
    return url.length > 80 ? `${url.slice(0, 77)}…` : url
  }
}

/** 「你覆盖了什么」摘要：只给可辨认信息，不给完整参数与凭证 */
function summarize(entry: JsonObject, kind: TransportKind): string {
  if (kind === 'http') return `http：${sanitizeUrl(asString(entry['url']) ?? '(未声明 url)')}`
  const command = asString(entry['command']) ?? '(未声明 command)'
  const rawArgs = entry['args']
  const count = Array.isArray(rawArgs) ? rawArgs.length : 0
  return count > 0 ? `stdio：${command}（${count} 个参数）` : `stdio：${command}`
}

function normalizeExposure(value: unknown, warn: Warn): Exposure | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  // 历史值 codemode-deferred 等价于 codemode；pi 只认 MCP_EXPOSURE_VALUES 里的四个值
  if (value === 'codemode-deferred') {
    warn('exposure 值 “codemode-deferred” 已按 “codemode” 处理')
    return 'codemode'
  }
  if (EXPOSURE_VALUES.has(value)) return value as Exposure
  warn(`exposure 值 “${value}” 无法识别，已按未设置展示`)
  return undefined
}

function toToolExposure(value: unknown, warn: Warn): Record<string, Exposure> | undefined {
  if (!isObject(value)) return undefined
  const result: Record<string, Exposure> = {}
  let dropped = 0
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string' && EXPOSURE_VALUES.has(raw)) result[key] = raw as Exposure
    else dropped += 1
  }
  if (dropped > 0) warn(`toolExposure 有 ${dropped} 条无法识别的值，已忽略`)
  return Object.keys(result).length > 0 ? result : undefined
}

/** timeout 单位是秒（1–3600）；越界按未设置处理，绝不猜成毫秒 */
function toTimeout(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined
  return value >= 1 && value <= 3600 ? value : undefined
}

/** 把可跳过字段塞进视图（三个分支共用，避免三处重复） */
function applyOptionalFields(view: McpServerView, entry: JsonObject, warn: Warn): void {
  const exposure = normalizeExposure(entry['exposure'], warn)
  if (exposure !== undefined) view.exposure = exposure
  const toolExposure = toToolExposure(entry['toolExposure'], warn)
  if (toolExposure !== undefined) view.toolExposure = toolExposure
  const timeout = toTimeout(entry['timeout'])
  if (timeout !== undefined) view.timeout = timeout
  const description = asString(entry['description'])
  if (description !== undefined) view.description = description
}

function missingTransportReason(kind: TransportKind | undefined): string {
  return kind === undefined
    ? '缺少 command 或 url，pi 无法据此建立连接'
    : '声明了 type 但没有对应的 command / url'
}

/** 只有一侧存在：用户级条目，或项目级独立条目（也可能是坏条目） */
function standaloneView(
  name: string,
  entry: JsonObject,
  scope: 'user' | 'project',
  sourcePath: string,
  warn: Warn
): McpServerView {
  const view: McpServerView = {
    name,
    scope,
    // 省略 enabled = pi 默认 true
    enabled: entry['enabled'] !== false,
    overridesUser: false,
    overrideOnly: false,
    hasExtraFields: extraFields(entry),
    sourcePath
  }
  applyOptionalFields(view, entry, warn)
  const kind = detectKind(entry)
  const transport = kind === undefined ? undefined : transportView(entry, kind)
  if (transport !== undefined) view.transport = transport
  else view.invalidReason = missingTransportReason(kind)
  if (scope === 'project' && kind === undefined) {
    warn('项目级条目只设置了 enabled / exposure 之类的字段，但用户级没有同名服务，这条覆盖不会生效')
  }
  return view
}

/** 两侧都有、且项目级条目自己声明了传输方式：项目级整体优先 */
function overridingView(
  name: string,
  userEntry: JsonObject,
  projectEntry: JsonObject,
  projectPath: string,
  warn: Warn
): McpServerView {
  const view: McpServerView = {
    name,
    scope: 'project',
    enabled: projectEntry['enabled'] !== false,
    overridesUser: true,
    overrideOnly: false,
    hasExtraFields: extraFields(projectEntry),
    sourcePath: projectPath
  }
  applyOptionalFields(view, projectEntry, warn)
  const kind = detectKind(projectEntry)
  const transport = kind === undefined ? undefined : transportView(projectEntry, kind)
  if (transport !== undefined) view.transport = transport
  else view.invalidReason = missingTransportReason(kind)
  const userKind = detectKind(userEntry)
  if (userKind === undefined) warn('用户级同名条目无法识别传输方式，无法给出「被覆盖了什么」摘要')
  else view.inherited = { kind: userKind, summary: summarize(userEntry, userKind) }
  return view
}

/**
 * 两侧都有、但项目级条目没有声明传输方式：这是「只改 enabled / exposure / timeout」的
 * 覆盖条目，生效字段 = {...user, ...project}。条目本身合法，绝不给 invalidReason。
 */
function overrideOnlyView(
  name: string,
  userEntry: JsonObject,
  projectEntry: JsonObject,
  projectPath: string,
  warn: Warn
): McpServerView {
  const effective: JsonObject = { ...userEntry, ...projectEntry }
  const view: McpServerView = {
    name,
    scope: 'project',
    enabled: effective['enabled'] !== false,
    overridesUser: true,
    overrideOnly: true,
    // 两侧额外字段都列出：用户要知道 pi 到底会读到哪些未建模的键
    hasExtraFields: Array.from(
      new Set([...extraFields(projectEntry), ...extraFields(userEntry)])
    ).sort(),
    sourcePath: projectPath,
    transport: { kind: 'override' }
  }
  applyOptionalFields(view, effective, warn)
  return view
}

/** 覆盖条目是否已等价于「继承用户级默认」：空对象，或只剩 enabled: true */
function isInheritEquivalent(entry: JsonObject): boolean {
  const keys = Object.keys(entry)
  return (
    keys.length === 0 || (keys.length === 1 && keys[0] === 'enabled' && entry['enabled'] === true)
  )
}

/** 省略 enabled = pi 默认 true，所以「开启」用删键表达 */
function applyEnabled(entry: JsonObject, enabled: boolean): void {
  if (enabled) delete entry['enabled']
  else entry['enabled'] = false
}

/**
 * 名字只差 - / _ 的冲突：pi 按名字区分服务，但这类名字在模型眼里几乎同形，
 * 极易「以为改的是另一个」——不阻塞，只在 warnings 里点出来。
 */
function addNamingWarnings(names: string[], warnings: string[]): void {
  const groups = new Map<string, string[]>()
  for (const name of names) {
    // names 已排序，组内顺序稳定
    const key = name.replace(/[_-]/g, '').toLowerCase()
    const list = groups.get(key)
    if (list === undefined) groups.set(key, [name])
    else list.push(name)
  }
  for (const group of groups.values()) {
    if (group.length > 1)
      warnings.push(`名称只差 “-” / “_” 的服务可能互相覆盖：${group.join('、')}`)
  }
}

export function createMcpConfigStore(options: McpConfigStoreOptions = {}): McpConfigStore {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const agentDir = resolve(
    options.agentDir ?? asString(env['PI_CODING_AGENT_DIR']) ?? join(home, '.pi', 'agent')
  )
  const globalPath = join(agentDir, 'mcp.json')
  const piAvailableOption = options.piAvailable ?? true
  const isPiAvailable = (): boolean =>
    typeof piAvailableOption === 'function' ? piAvailableOption() : piAvailableOption

  function normalizeRoot(projectRoot: string | undefined): string | undefined {
    if (projectRoot === undefined) return undefined
    const trimmed = projectRoot.trim()
    return trimmed.length === 0 ? undefined : resolve(trimmed)
  }

  function projectPathOf(root: string | undefined): string | undefined {
    return root === undefined ? undefined : join(root, '.pi', 'mcp.json')
  }

  function paths(projectRoot?: string): McpStorePaths {
    const result: McpStorePaths = { agentDir, globalPath }
    const projectPath = projectPathOf(normalizeRoot(projectRoot))
    if (projectPath !== undefined) result.projectPath = projectPath
    return result
  }

  /** 视图读取：任何失败都降级为空 + 可读文案，不抛异常（用户还得看到另一半配置） */
  function readForView(path: string, label: string): FileState {
    if (!existsSync(path)) return { exists: false, config: undefined, error: undefined }
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      return { exists: true, config: undefined, error: errText(`无法读取 ${label}`, error) }
    }
    if (text.trim() === '') return { exists: true, config: {}, error: undefined }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return { exists: true, config: undefined, error: errText(`${label} 不是合法 JSON`, error) }
    }
    if (!isObject(parsed)) {
      const error = `${label} 顶层不是 JSON 对象（实际是${typeName(parsed)}）`
      return { exists: true, config: undefined, error }
    }
    return { exists: true, config: parsed, error: undefined }
  }

  function serversOfLenient(
    config: JsonObject | undefined,
    label: string,
    warnings: string[]
  ): JsonObject {
    const raw = config === undefined ? undefined : config['mcpServers']
    if (raw === undefined) return {}
    if (!isObject(raw)) {
      warnings.push(`${label} 的 mcpServers 不是对象（实际是${typeName(raw)}），已按空处理`)
      return {}
    }
    return raw
  }

  /**
   * 会话内 MCP 到底由谁提供（A43 补丁）。
   *
   * 只读 `settings.json`，做两条**保守**判定：
   * 1. `extensions` 里出现 `-builtin:mcp` → 内置 MCP 被显式关闭（权威信号）；
   * 2. `packages` 里出现注册 `/mcp` 的适配器（目前按名字认 `mcp-adapter`）→ 会话内被扩展
   *    接管（启发式：pi 无法告诉我们某个包注册了哪些命令，只能按名字认）。
   *
   * 判定不出来的情况一律 `unknown` 并给出 error —— 与其猜，不如说不知道。
   * 项目级 `.pi/settings.json` 也能覆盖，这里只看用户级（v1 范围，见 §7 约束 20）。
   */
  /** 读一份 settings.json 并解析成对象（不存在 / 坏 JSON / 非对象都只记录，不抛） */
  function readSettings(path: string, label: string): SettingsState {
    if (!existsSync(path)) return { path, config: undefined, error: undefined }
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      return { path, config: undefined, error: errText(`无法读取 ${label}`, error) }
    }
    if (text.trim() === '') return { path, config: {}, error: undefined }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return { path, config: undefined, error: errText(`${label}不是合法 JSON`, error) }
    }
    if (!isObject(parsed)) {
      const error = `${label}顶层不是 JSON 对象（实际是${typeName(parsed)}）`
      return { path, config: undefined, error }
    }
    return { path, config: parsed, error: undefined }
  }

  /** settings 里的字符串数组项（非字符串/空白一律忽略） */
  function listOf(config: JsonObject | undefined, key: string): string[] {
    const value = config === undefined ? undefined : config[key]
    if (!Array.isArray(value)) return []
    return value
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map((item) => item.trim())
  }

  /**
   * 该文件对 `builtin:mcp` 有没有明确表态。
   *
   * pi 文档（settings.md）：项目设置里的 `+builtin:<name>` / `-builtin:<name>` **覆盖**
   * 用户设置里的同一条。所以「表态」要比「有没有数组」更细：`+builtin:mcp` 是显式开启，
   * 能盖掉用户级的关闭。
   */
  function builtinMcpFlag(state: SettingsState): { flag: 'on' | 'off'; entry: string } | undefined {
    const entries = listOf(state.config, 'extensions')
    const off = entries.find((entry) => entry === '-builtin:mcp')
    if (off !== undefined) return { flag: 'off', entry: off }
    const on = entries.find((entry) => entry === '+builtin:mcp')
    if (on !== undefined) return { flag: 'on', entry: on }
    return undefined
  }

  /** 该文件声明的 MCP 适配器包（启发式：包名里带 `mcp-adapter`） */
  function mcpAdaptersOf(state: SettingsState): string[] {
    return listOf(state.config, 'packages').filter((entry) => /mcp[-_]?adapter/i.test(entry))
  }

  /**
   * 会话内 MCP 到底由谁提供（A43 / v0.17.3）。
   *
   * 读**两份** settings.json（用户级 `<agentDir>/settings.json` 与项目级
   * `<workspace>/.pi/settings.json`），因为它们的作用方式不同（docs/settings.md）：
   * - `extensions` 里的 `+builtin:mcp` / `-builtin:mcp`：**项目覆盖用户**（谁表态谁算）；
   * - `packages`：两份**并集**生效（项目新增的适配器一样会接管 `/mcp`）。
   *
   * 判定顺序（前一条能定案就不再往下走）：
   * 1. 项目级明确表态 `-builtin:mcp` → off；
   * 2. 用户级明确表态 `-builtin:mcp` 且项目没表态 → off；
   * 3. 任一份声明了 mcp 适配器 → replaced（项目显式 `+builtin:mcp` 也挡不住扩展注册 `/mcp`）；
   * 4. 任一份明确 `+builtin:mcp` → on；
   * 5. 两份都读不干净（坏 JSON / 权限）→ unknown + 可读 error，绝不猜；
   * 6. 其余 → on。
   *
   * `sourcePath` 回传作出判断的那份文件，UI 才能告诉用户「去改哪个」。
   */
  function detectRuntime(root: string | undefined): McpRuntimeView {
    const userState = readSettings(join(agentDir, 'settings.json'), '用户级 settings.json')
    const projectState =
      root === undefined
        ? undefined
        : readSettings(join(root, '.pi', 'settings.json'), '项目级 settings.json')

    const projectFlag = projectState === undefined ? undefined : builtinMcpFlag(projectState)
    const userFlag = builtinMcpFlag(userState)
    // 项目表态优先（docs/settings.md：项目里的 +builtin / -builtin 覆盖用户设置）
    const flag = projectFlag ?? userFlag
    const flagSource = projectFlag !== undefined ? projectState?.path : userState.path

    // packages 是并集：项目里装的适配器同样会注册 `/mcp`
    const userAdapters = mcpAdaptersOf(userState)
    const projectAdapters = projectState === undefined ? [] : mcpAdaptersOf(projectState)
    const adapters = [...userAdapters, ...projectAdapters]

    // 「被扩展接管」优先于「内置被关」：两者同时出现时，会话里真正提供 MCP 的是扩展。
    // 这时只报 off 会误导用户去删 `-builtin:mcp`（删了也还是被接管）。owners 同时带上
    // 关闭条目，让 UI 能把两件事都说出来。
    if (adapters.length > 0) {
      const adapterSource = userAdapters.length > 0 ? userState.path : projectState?.path
      const owners = [...adapters, ...(flag?.flag === 'off' ? [flag.entry] : [])]
      return {
        builtin: 'replaced',
        owners,
        ...(adapterSource === undefined ? {} : { sourcePath: adapterSource })
      }
    }

    if (flag?.flag === 'off') {
      return {
        builtin: 'off',
        owners: [flag.entry],
        ...(flagSource === undefined ? {} : { sourcePath: flagSource })
      }
    }
    if (flag?.flag === 'on') {
      return {
        builtin: 'on',
        owners: [],
        ...(flagSource === undefined ? {} : { sourcePath: flagSource })
      }
    }

    const broken = [userState, projectState].find(
      (state): state is SettingsState => state !== undefined && state.error !== undefined
    )
    if (broken !== undefined) {
      return {
        builtin: 'unknown',
        owners: [],
        error: broken.error ?? '读不到 settings.json',
        sourcePath: broken.path
      }
    }

    return { builtin: 'on', owners: [] }
  }

  /** 写前读取：坏 JSON / 坏结构一律拒改，文件字节保持不变 */
  function loadForWrite(path: string, label: string): LoadedFile {
    if (!existsSync(path)) return { path, exists: false, text: undefined, config: {} }
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      throw new IpcFailure('INTERNAL', `无法读取 ${label}`, errText('读取失败', error))
    }
    if (text.trim() === '') return { path, exists: true, text, config: {} }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new IpcFailure(
        'VALIDATION',
        `${label} 不是合法 JSON，已拒绝改动`,
        errText('解析失败', error)
      )
    }
    if (!isObject(parsed)) {
      throw new IpcFailure('VALIDATION', `${label} 顶层不是 JSON 对象，已拒绝改动`)
    }
    return { path, exists: true, text, config: parsed }
  }

  /** 写目标的 mcpServers（未建模的键在 config 上就地保留） */
  function serversForWrite(file: LoadedFile, label: string): JsonObject {
    const raw = file.config['mcpServers']
    if (raw === undefined) return {}
    if (!isObject(raw)) {
      throw new IpcFailure('VALIDATION', `${label} 的 mcpServers 不是对象，已拒绝改动`)
    }
    return { ...raw }
  }

  function backup(path: string): string | undefined {
    if (!existsSync(path)) return undefined
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\..*/, '')
      .replace('T', '-')
    const target = `${path}.bak-${stamp}`
    // 同一秒连改两次会覆盖同一份备份：可接受（配置改动是低频人工操作）
    copyFileSync(path, target)
    pruneBackups(path)
    return target
  }

  function pruneBackups(path: string): void {
    const dir = dirname(path)
    const prefix = `${basename(path)}.bak-`
    const entries = readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort()
    for (const name of entries.slice(0, Math.max(0, entries.length - MAX_BACKUPS))) {
      try {
        rmSync(join(dir, name), { force: true })
      } catch {
        // 清理失败不影响主流程（残留备份不是错误）
      }
    }
  }

  function commit(
    path: string,
    config: JsonObject,
    original: LoadedFile,
    warnings: string[]
  ): McpWriteResult {
    const nextText = `${JSON.stringify(config, null, 2)}\n`
    // 与原文逐字相同 → 不写盘、不备份：避免「打开页面保存一次」产生一堆无意义备份
    if (original.exists && original.text === nextText) return { changed: false, path, warnings }
    let backupPath: string | undefined
    let tmp: string | undefined
    try {
      mkdirSync(dirname(path), { recursive: true })
      backupPath = backup(path)
      tmp = `${path}.tmp-${process.pid}-${Date.now()}`
      writeFileSync(tmp, nextText, 'utf8')
      renameSync(tmp, path)
      tmp = undefined
    } catch (error) {
      if (tmp !== undefined) {
        try {
          rmSync(tmp, { force: true })
        } catch {
          // 临时文件清不掉不影响错误上报
        }
      }
      throw new IpcFailure('INTERNAL', `写入 ${basename(path)} 失败`, errText('写入失败', error))
    }
    return backupPath === undefined
      ? { changed: true, path, warnings }
      : { changed: true, path, backupPath, warnings }
  }

  /** 写目标解析：项目级必须有工作区，且只创建 .pi/，绝不替用户造工作区目录 */
  function resolveTarget(
    scope: 'global' | 'project',
    projectRoot: string | undefined
  ): { path: string; label: string } {
    if (scope === 'global') return { path: globalPath, label: '用户级 mcp.json' }
    const root = normalizeRoot(projectRoot)
    if (root === undefined) throw new IpcFailure('VALIDATION', '项目级配置需要当前任务的工作区')
    if (!existsSync(root)) throw new IpcFailure('VALIDATION', `工作区目录不存在：${root}`)
    const path = projectPathOf(root)
    if (path === undefined) throw new IpcFailure('VALIDATION', '项目级配置需要当前任务的工作区')
    return { path, label: '项目级 mcp.json' }
  }

  function upsert(input: McpUpsertInput, projectRoot?: string): McpWriteResult {
    const target = resolveTarget(input.scope, projectRoot)
    const file = loadForWrite(target.path, target.label)
    const servers = serversForWrite(file, target.label)
    const exists = Object.prototype.hasOwnProperty.call(servers, input.name)
    const scopeLabel = input.scope === 'global' ? '用户级' : '项目级'
    if (input.mode === 'create' && exists) {
      throw new IpcFailure('VALIDATION', `${scopeLabel}配置里已存在同名服务 ${input.name}`)
    }
    if (input.mode === 'update' && !exists) {
      throw new IpcFailure('NOT_FOUND', `${scopeLabel}配置里没有服务 ${input.name}，无法更新`)
    }
    // 唯一合并实现点：预览与落盘都走 buildMcpEntry，保证「看到的 = 写下去的」
    const existingValue = exists ? servers[input.name] : undefined
    const nextEntry = buildMcpEntry(input, isObject(existingValue) ? existingValue : undefined)
    const nextConfig: JsonObject = {
      ...file.config,
      mcpServers: { ...servers, [input.name]: nextEntry }
    }
    return commit(target.path, nextConfig, file, [])
  }

  function remove(input: McpRemoveInput, projectRoot?: string): McpWriteResult {
    const target = resolveTarget(input.scope, projectRoot)
    const file = loadForWrite(target.path, target.label)
    const servers = serversForWrite(file, target.label)
    // 幂等：不存在 → changed:false，且不写盘、不备份
    if (!Object.prototype.hasOwnProperty.call(servers, input.name)) {
      return { changed: false, path: target.path, warnings: [] }
    }
    const nextServers: JsonObject = { ...servers }
    delete nextServers[input.name]
    return commit(target.path, { ...file.config, mcpServers: nextServers }, file, [])
  }

  /** 用户级条目（只读查询）：坏 JSON 视作「没有用户级条目」，不阻塞项目级启停 */
  function lookupUserServers(): { servers: JsonObject; warnings: string[] } {
    const warnings: string[] = []
    const state = readForView(globalPath, '用户级 mcp.json')
    if (state.error !== undefined) warnings.push(`${state.error}（已按没有用户级服务处理）`)
    return { servers: serversOfLenient(state.config, '用户级 mcp.json', warnings), warnings }
  }

  function setEnabled(input: McpSetEnabledInput, projectRoot?: string): McpWriteResult {
    if (input.scope === 'global') {
      const file = loadForWrite(globalPath, '用户级 mcp.json')
      const servers = serversForWrite(file, '用户级 mcp.json')
      const entry = servers[input.name]
      if (!isObject(entry)) throw new IpcFailure('NOT_FOUND', `用户级配置里没有服务 ${input.name}`)
      const draft: JsonObject = { ...entry }
      applyEnabled(draft, input.enabled)
      return commit(
        globalPath,
        { ...file.config, mcpServers: { ...servers, [input.name]: draft } },
        file,
        []
      )
    }

    // 项目作用域：对用户级条目的启停 = 写一条只含 enabled 的覆盖条目
    const target = resolveTarget('project', projectRoot)
    const file = loadForWrite(target.path, target.label)
    const servers = serversForWrite(file, target.label)
    const userLookup = lookupUserServers()
    const warnings = userLookup.warnings
    const projectEntry = servers[input.name]
    const userEntry = userLookup.servers[input.name]

    if (isObject(projectEntry)) {
      // 项目级已有条目（独立条目或覆盖条目）：直接改它自己的 enabled
      const draft: JsonObject = { ...projectEntry }
      applyEnabled(draft, input.enabled)
      // 改完只剩 enabled:true（等价继承默认）→ 删掉整个覆盖条目，别留噪声
      if (!declaresTransport(draft) && isInheritEquivalent(draft)) {
        const nextServers: JsonObject = { ...servers }
        delete nextServers[input.name]
        return commit(target.path, { ...file.config, mcpServers: nextServers }, file, warnings)
      }
      const nextConfig: JsonObject = {
        ...file.config,
        mcpServers: { ...servers, [input.name]: draft }
      }
      return commit(target.path, nextConfig, file, warnings)
    }

    if (!isObject(projectEntry) && Object.prototype.hasOwnProperty.call(servers, input.name)) {
      warnings.push(`${input.name}：项目级条目形态异常，已按没有覆盖条目处理`)
    }
    if (!isObject(userEntry)) {
      throw new IpcFailure('NOT_FOUND', `用户级与项目级配置里都没有服务 ${input.name}`)
    }
    // 没有覆盖条目 = 已继承用户级的 enabled，开启无需写盘
    if (input.enabled) return { changed: false, path: target.path, warnings }
    return commit(
      target.path,
      { ...file.config, mcpServers: { ...servers, [input.name]: { enabled: false } } },
      file,
      warnings
    )
  }

  /** 按两侧存在性挑合并分支（调用方已保证 name 至少在一侧存在） */
  function buildServerView(
    name: string,
    user: SideEntry,
    project: SideEntry,
    projectPath: string | undefined,
    warn: Warn
  ): McpServerView {
    const userEntry = user.present && isObject(user.value) ? user.value : undefined
    const projectEntry = project.present && isObject(project.value) ? project.value : undefined
    const projectSource = projectPath ?? globalPath

    if (project.present && projectEntry === undefined) {
      // 形态坏了也要进列表：用户需要看到「这个 name 在项目级存在，但 pi 用不了」
      if (userEntry !== undefined) warn('项目级条目的值不是 JSON 对象，pi 会跳过这条覆盖')
      return {
        name,
        scope: 'project',
        enabled: true,
        overridesUser: userEntry !== undefined,
        overrideOnly: false,
        hasExtraFields: [],
        invalidReason: `项目级条目的值不是 JSON 对象（实际是${typeName(project.value)}）`,
        sourcePath: projectSource
      }
    }
    if (user.present && userEntry === undefined) {
      return {
        name,
        scope: 'user',
        enabled: true,
        overridesUser: false,
        overrideOnly: false,
        hasExtraFields: [],
        invalidReason: `用户级条目的值不是 JSON 对象（实际是${typeName(user.value)}）`,
        sourcePath: globalPath
      }
    }
    if (projectEntry !== undefined && userEntry !== undefined) {
      return declaresTransport(projectEntry)
        ? overridingView(name, userEntry, projectEntry, projectSource, warn)
        : overrideOnlyView(name, userEntry, projectEntry, projectSource, warn)
    }
    if (projectEntry !== undefined)
      return standaloneView(name, projectEntry, 'project', projectSource, warn)
    return standaloneView(name, userEntry ?? {}, 'user', globalPath, warn)
  }

  function read(projectRoot?: string): McpCatalogView {
    const warnings: string[] = []
    const root = normalizeRoot(projectRoot)
    const targetProjectPath = projectPathOf(root)
    const globalState = readForView(globalPath, '用户级 mcp.json')
    if (globalState.error !== undefined) warnings.push(globalState.error)
    const projectState =
      targetProjectPath === undefined
        ? undefined
        : readForView(targetProjectPath, '项目级 mcp.json')
    if (projectState !== undefined && projectState.error !== undefined) {
      warnings.push(projectState.error)
    }
    const userServers = serversOfLenient(globalState.config, '用户级 mcp.json', warnings)
    const projectServers =
      projectState === undefined
        ? {}
        : serversOfLenient(projectState.config, '项目级 mcp.json', warnings)
    const names = Array.from(
      new Set([...Object.keys(userServers), ...Object.keys(projectServers)])
    ).sort()

    const servers = names.map((name) => {
      const warn: Warn = (message) => warnings.push(`${name}：${message}`)
      const userSide: SideEntry = {
        present: Object.prototype.hasOwnProperty.call(userServers, name),
        value: userServers[name]
      }
      const projectSide: SideEntry = {
        present: Object.prototype.hasOwnProperty.call(projectServers, name),
        value: projectServers[name]
      }
      return buildServerView(name, userSide, projectSide, targetProjectPath, warn)
    })
    addNamingWarnings(names, warnings)

    const view: McpCatalogView = {
      agentDir,
      globalPath,
      globalExists: globalState.exists,
      piAvailable: isPiAvailable(),
      runtime: detectRuntime(root),
      servers,
      warnings
    }
    if (globalState.error !== undefined) view.globalError = globalState.error
    if (root !== undefined && targetProjectPath !== undefined && projectState !== undefined) {
      view.projectRoot = root
      view.projectPath = targetProjectPath
      view.projectExists = projectState.exists
      if (projectState.error !== undefined) view.projectError = projectState.error
    }
    return view
  }

  /**
   * 取某台服务器合并后的可执行配置（单台探测用）。
   *
   * 合并规则与视图一致：项目级覆盖用户级的**字段**，所以 `{...user, ...project}` 后取结构字段；
   * 只认字符串值（数字/布尔在 pi 侧也会被跳过，这里同样不渲染成字符串）。
   */
  function handshakeTargetFor(name: string, projectRoot?: string): McpHandshakeTarget | undefined {
    const warnings: string[] = []
    const root = normalizeRoot(projectRoot)
    const userServers = serversOfLenient(
      readForView(globalPath, '用户级 mcp.json').config,
      '用户级 mcp.json',
      warnings
    )
    const targetProjectPath = projectPathOf(root)
    const projectServers =
      targetProjectPath === undefined
        ? {}
        : serversOfLenient(
            readForView(targetProjectPath, '项目级 mcp.json').config,
            '项目级 mcp.json',
            warnings
          )

    const userEntry = isObject(userServers[name]) ? userServers[name] : undefined
    const projectEntry = isObject(projectServers[name]) ? projectServers[name] : undefined
    if (userEntry === undefined && projectEntry === undefined) return undefined
    const merged: JsonObject = { ...(userEntry ?? {}), ...(projectEntry ?? {}) }

    const stringMap = (key: string): Record<string, string> | undefined => {
      const raw = merged[key]
      if (!isObject(raw)) return undefined
      const out: Record<string, string> = {}
      for (const [entryKey, value] of Object.entries(raw)) {
        if (typeof value === 'string') out[entryKey] = value
      }
      return Object.keys(out).length === 0 ? undefined : out
    }

    const url = asString(merged['url'])
    if (url !== undefined && url.trim().length > 0) {
      const headers = stringMap('headers')
      return { kind: 'http', url: url.trim(), ...(headers === undefined ? {} : { headers }) }
    }

    const command = asString(merged['command'])
    if (command === undefined || command.trim().length === 0) return undefined
    const rawArgs = merged['args']
    const args = Array.isArray(rawArgs)
      ? rawArgs.filter((item): item is string => typeof item === 'string')
      : []
    const env = stringMap('env')
    // pi 语义：相对 cwd 相对会话目录；探测时的工作目录就是工作区根（没有则 agentDir）
    const rawCwd = asString(merged['cwd'])
    const cwd =
      rawCwd === undefined || rawCwd.trim().length === 0
        ? undefined
        : resolve(root ?? agentDir, rawCwd.trim())
    return {
      kind: 'stdio',
      command: command.trim(),
      args,
      ...(cwd === undefined ? {} : { cwd }),
      ...(env === undefined ? {} : { env })
    }
  }

  /**
   * 收集两份 mcp.json 的 env / headers 值（只认字符串，非字符串按「不是密钥」跳过）。
   *
   * 用与 `read` 相同的宽松读取：坏 JSON 只是没有明文可脱敏，不能让探测整个失败。
   * 去重后返回，探针自己还会再按长度过滤（太短的字面量不遮）。
   */
  function secretsForRedaction(projectRoot?: string): string[] {
    const root = normalizeRoot(projectRoot)
    const projectPath = projectPathOf(root)
    const candidates: string[] = [globalPath]
    if (projectPath !== undefined) candidates.push(projectPath)

    const secrets = new Set<string>()
    for (const path of candidates) {
      const state = readForView(path, 'mcp.json')
      const servers = state.config === undefined ? undefined : state.config['mcpServers']
      if (!isObject(servers)) continue
      for (const entry of Object.values(servers)) {
        if (!isObject(entry)) continue
        for (const field of ['env', 'headers']) {
          const record = entry[field]
          if (!isObject(record)) continue
          for (const value of Object.values(record)) {
            if (typeof value === 'string' && value.length > 0) secrets.add(value)
          }
        }
      }
    }
    return [...secrets]
  }

  return { paths, read, upsert, remove, setEnabled, secretsForRedaction, handshakeTargetFor }
}
