import { z } from 'zod'

/**
 * 连接器（MCP 服务器）契约（A43）。
 *
 * 与 model-config.ts 同一套口径：
 * - env / headers 明文只进不出：出参只有键名 + 掩码提示（maskMcpValue），renderer 拿不到明文；
 *   写入侧只提交用户真改过的键（{ set, remove } 补丁），未提及的键由 buildMcpEntry 保留。
 * - 未建模字段原样保留：type / oauth 与用户自定义键既不校验也不改写，hasExtraFields 只提示存在。
 * - 预览 = 落盘：buildMcpEntry 是唯一的「输入 + 既有条目 → 新条目」纯函数，主进程写盘与
 *   renderer 预览都调它（预览前用 redactEntryForPreview 掩码），禁止 UI 自己拼 JSON。
 * - 路径不可外包：入参没有 path / agentDir / projectRoot，目标文件由 scope + 主进程推导。
 */

/** 名字：pi 官方口径（仅字母数字下划线连字符，1-64 字符） */
export const MCP_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** CR / LF / NUL 会破坏 JSON 之外的行式日志、审计与命令行形态 */
const hasNoControlChars = (value: string): boolean =>
  !value.includes('\r') && !value.includes('\n') && !value.includes('\u0000')

/** 服务器名（同一文件内唯一；store 侧再查「仅 -/_ 不同」的冲突） */
export const mcpNameSchema = z
  .string()
  .regex(MCP_NAME_PATTERN, '只能包含字母、数字与 - _（1-64 个字符）')

/** global = <agentDir>/mcp.json；project = <workspace>/.pi/mcp.json */
export const mcpScopeSchema = z.enum(['global', 'project'])

/** 对外只两类：pi 的 streamable-http 是 http 别名，sse 已废弃，都不建模 */
export const MCP_TRANSPORT_KINDS = ['stdio', 'http'] as const
export const mcpTransportKindSchema = z.enum(MCP_TRANSPORT_KINDS)

/** 写入侧只收 4 个规范值：codemode-deferred 是读侧别名（归一为 codemode）；省略 = 跟随 pi 默认 */
export const MCP_EXPOSURE_VALUES = ['codemode', 'deferred', 'direct', 'hidden'] as const
export const mcpExposureSchema = z.enum(MCP_EXPOSURE_VALUES)

/**
 * command 是单个可执行文件，不是 shell 命令串。
 * pi 直接 spawn，不经过 shell：整条命令写进来会被当成文件名而失败，故这里刻意不按空格切分。
 */
export const mcpCommandSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => value.trim().length > 0, 'command 不能为空白')
  .refine(hasNoControlChars, '不能包含换行或 NUL 字符')

/** 单个参数：允许空串（空参数是合法用法），只限长度与字符 */
export const mcpArgSchema = z
  .string()
  .max(2048)
  .refine(hasNoControlChars, '不能包含换行或 NUL 字符')

export const mcpArgsSchema = z.array(mcpArgSchema).max(64)

/** 工作目录：允许相对路径与 ~/（pi 语义：相对值相对会话目录）；空串 = 显式清除该键 */
export const mcpCwdSchema = z
  .string()
  .max(1024)
  .refine(hasNoControlChars, '不能包含换行或 NUL 字符')

/** env 的键名：标准环境变量形态 */
export const mcpEnvKeySchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, '变量名：字母/数字/_，首位非数字')

/** headers 的键名：HTTP 头字段名 */
export const mcpHeaderKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,64}$/, '头字段名只能包含字母、数字与 -')

/**
 * env / header 的值：
 * - 放行 ${VAR}（含未闭合/未知变量，仅 UI 警告）—— 引用本身不是秘密；
 * - 放行整值 !command —— pi 会执行取输出，客户端只原样落盘，绝不执行。
 */
export const mcpSecretValueSchema = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => value.trim().length > 0, '值不能为空白')
  .refine(hasNoControlChars, '不能包含换行或 NUL 字符')

/**
 * 服务器地址：只接受 http(s)。刻意允许 http：内网 MCP 是真实用法（与 modelBaseUrlSchema 同口径），
 * UI 对 http: 给明文传输警告。
 */
export const mcpUrlSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value)
      return url.protocol === 'http:' || url.protocol === 'https:'
    } catch {
      return false
    }
  }, '必须是 http(s) URL')

/**
 * 连接超时，单位是秒（1-3600）。省略 = 不写该键，跟随 pi 默认 60s。
 * 这里不是毫秒：pi 的字段语义就是秒，写成毫秒会让超时放大 1000 倍。
 */
export const mcpTimeoutSchema = z.number().int().min(1).max(3600)

/** 单个工具名（精确名）或 * 通配模式 */
export const MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.*-]{1,128}$/

/** 按工具覆盖暴露方式：精确名优先于通配模式（pi 语义，客户端只展示不解释优先级） */
export const mcpToolExposureSchema = z
  .record(
    z.string().regex(MCP_TOOL_NAME_PATTERN, '工具名只能包含字母、数字与 . _ - *'),
    mcpExposureSchema
  )
  .refine((value) => Object.keys(value).length <= 64, '最多 64 条工具级覆盖')

/** 说明文字：单行；空串 = 显式清除该键 */
export const mcpDescriptionSchema = z
  .string()
  .max(500)
  .refine(hasNoControlChars, '不能包含换行或 NUL 字符')

/** env 补丁：set 写入、remove 删除，未提及的键保留（密钥只进不出的前提） */
export const mcpEnvPatchSchema = z
  .object({
    set: z
      .array(z.object({ key: mcpEnvKeySchema, value: mcpSecretValueSchema }).strict())
      .max(64)
      .optional(),
    remove: z.array(mcpEnvKeySchema).max(64).optional()
  })
  .strict()

/** headers 补丁，语义同 env */
export const mcpHeaderPatchSchema = z
  .object({
    set: z
      .array(z.object({ key: mcpHeaderKeySchema, value: mcpSecretValueSchema }).strict())
      .max(64)
      .optional(),
    remove: z.array(mcpHeaderKeySchema).max(64).optional()
  })
  .strict()

/** stdio 传输入参 */
export const mcpStdioTransportSchema = z
  .object({
    kind: z.literal('stdio'),
    command: mcpCommandSchema,
    args: mcpArgsSchema.optional(),
    cwd: mcpCwdSchema.optional()
  })
  .strict()

/** http 传输入参（headers 走顶层补丁，便于「只进不出」） */
export const mcpHttpTransportSchema = z
  .object({ kind: z.literal('http'), url: mcpUrlSchema })
  .strict()

export const mcpTransportInputSchema = z.discriminatedUnion('kind', [
  mcpStdioTransportSchema,
  mcpHttpTransportSchema
])

/** 会话引用（sessionKey / sessionFile）二选一：主进程据此推导项目级工作区 */
const sessionRefFields = {
  sessionKey: z.string().min(1).max(128).optional(),
  sessionFile: z.string().min(1).max(2048).optional()
}

const sessionRefRefine = (
  value: { sessionKey?: string | undefined; sessionFile?: string | undefined } | undefined
): boolean =>
  value === undefined || !(value.sessionKey !== undefined && value.sessionFile !== undefined)

const sessionRefMessage = { message: 'sessionKey 与 sessionFile 只能传一个' }

/** mcp:upsert 入参 */
export const mcpUpsertInputSchema = z
  .object({
    ...sessionRefFields,
    name: mcpNameSchema,
    scope: mcpScopeSchema,
    transport: mcpTransportInputSchema,
    enabled: z.boolean().optional(),
    exposure: mcpExposureSchema.optional(),
    toolExposure: mcpToolExposureSchema.optional(),
    description: mcpDescriptionSchema.optional(),
    timeout: mcpTimeoutSchema.optional(),
    env: mcpEnvPatchSchema.optional(),
    headers: mcpHeaderPatchSchema.optional(),
    /** create 时同名已存在 → VALIDATION；update 时不存在 → NOT_FOUND */
    mode: z.enum(['create', 'update'])
  })
  .strict()
  .refine(sessionRefRefine, sessionRefMessage)

/** mcp:remove 入参（幂等：条目不存在 → changed:false） */
export const mcpRemoveInputSchema = z
  .object({ ...sessionRefFields, name: mcpNameSchema, scope: mcpScopeSchema })
  .strict()
  .refine(sessionRefRefine, sessionRefMessage)

/** mcp:setEnabled 入参（project 作用域对 user 条目启停 = 写覆盖条目） */
export const mcpSetEnabledInputSchema = z
  .object({
    ...sessionRefFields,
    name: mcpNameSchema,
    scope: mcpScopeSchema,
    enabled: z.boolean()
  })
  .strict()
  .refine(sessionRefRefine, sessionRefMessage)

/** mcp:probe 入参：只用来推导探测的工作目录，不指定任何路径 */
export const mcpProbeInputSchema = z
  .object({ ...sessionRefFields })
  .strict()
  .refine(sessionRefRefine, sessionRefMessage)

/**
 * `mcp:probeOne` 入参（A43 / v0.18.0）：只测**一台**服务器。
 *
 * 为什么需要单独的通道：`pi mcp list` 只能「连全部」，面板里点一次就等于把所有启用的
 * 服务器都起一遍（慢、有副作用、有一台坏就看不出另一台好）。单台探测由主进程直接和
 * 该服务器握手（stdio：spawn + JSON-RPC；http：initialize 请求），**不碰其它服务器**。
 */
export const mcpProbeOneInputSchema = z
  .object({
    ...{
      sessionKey: z.string().min(1).max(128).optional(),
      sessionFile: z.string().min(1).max(2048).optional()
    },
    name: mcpNameSchema
  })
  .strict()
  .refine(sessionRefRefine, sessionRefMessage)

/** 出参：单台探测结论（`state` 与 `pi mcp list` 的取值保持一致，便于 UI 复用样式） */
export const mcpProbeOneResultSchema = z
  .object({
    name: z.string(),
    kind: z.enum(['stdio', 'http']),
    state: z.enum(['connected', 'failed']),
    /** `initialize` 里声明的服务器名/版本（服务端自报，可能缺） */
    serverName: z.string().optional(),
    toolCount: z.number().int().min(0),
    tools: z.array(z.string()),
    error: z.string().optional(),
    elapsedMs: z.number()
  })
  .strict()

/** 出参：env / header 的一个键（只有键名与掩码提示，没有明文） */
export const mcpSecretKeyViewSchema = z.object({ key: z.string(), hint: z.string() }).strict()

/** 出参：stdio 传输（args 回显是编辑必需，故明文；日志/审计不写） */
export const mcpStdioViewSchema = z
  .object({
    kind: z.literal('stdio'),
    command: z.string(),
    args: z.array(z.string()),
    hasCwd: z.boolean(),
    envKeys: z.array(mcpSecretKeyViewSchema)
  })
  .strict()

/** 出参：http 传输 */
export const mcpHttpViewSchema = z
  .object({
    kind: z.literal('http'),
    url: z.string(),
    headerKeys: z.array(mcpSecretKeyViewSchema)
  })
  .strict()

/** 出参：只有 enabled/exposure 的覆盖条目（继承用户级配置，不是坏条目） */
export const mcpOverrideTransportViewSchema = z.object({ kind: z.literal('override') }).strict()

export const mcpTransportViewSchema = z.union([
  mcpStdioViewSchema,
  mcpHttpViewSchema,
  mcpOverrideTransportViewSchema
])

/** 出参：被覆盖的用户级条目摘要（「你覆盖了什么」） */
export const mcpInheritedSummarySchema = z
  .object({ kind: mcpTransportKindSchema, summary: z.string() })
  .strict()

/** 出参：合并视图里的单个服务器 */
export const mcpServerViewSchema = z
  .object({
    name: z.string(),
    scope: z.enum(['user', 'project']),
    enabled: z.boolean(),
    exposure: mcpExposureSchema.optional(),
    toolExposure: mcpToolExposureSchema.optional(),
    timeout: mcpTimeoutSchema.optional(),
    description: z.string().optional(),
    /** 条目无法结构化（invalidReason 存在）时通常省略 */
    transport: mcpTransportViewSchema.optional(),
    overridesUser: z.boolean(),
    overrideOnly: z.boolean(),
    inherited: mcpInheritedSummarySchema.optional(),
    /** 条目里存在本客户端未建模的字段名（oauth / type / 自定义键） */
    hasExtraFields: z.array(z.string()),
    invalidReason: z.string().optional(),
    sourcePath: z.string()
  })
  .strict()

/**
 * 会话内 MCP 由谁提供（A43 补丁）。
 *
 * 为什么要单独建模：`mcp.json` 只是**配置**，真正让它在会话里生效的是 pi 的内置 MCP
 * 支持。它有两种被顶掉的方式（docs/mcp.md）：
 * - `settings.json` 的 `extensions` 里出现 `-builtin:mcp` → 内置 MCP 直接关闭；
 * - 装了注册 `/mcp` 的扩展（如 `pi-mcp-adapter`）→ 会话内由该扩展接管。
 * 两种情况下面板照常能改 `mcp.json`，但改动**不会在会话里生效**，用户只会觉得
 * 「配了没用」。所以把结论显式带给 UI，而不是让用户自己猜。
 *
 * 判定是**只读**的、基于配置文本的；`unknown` = settings.json 读不到/坏 JSON，
 * 此时不假装知道（UI 只给一句「无法判断」）。
 */
export const MCP_BUILTIN_STATES = ['on', 'off', 'replaced', 'unknown'] as const
export const mcpBuiltinStateSchema = z.enum(MCP_BUILTIN_STATES)

export const mcpRuntimeViewSchema = z
  .object({
    /** on = 内置 MCP 在用；off = 被 `-builtin:mcp` 关掉；replaced = 扩展接管；unknown = 判断不了 */
    builtin: mcpBuiltinStateSchema,
    /** 作出该判断的配置条目原文（`-builtin:mcp` / `npm:pi-mcp-adapter` 等），用于提示文案 */
    owners: z.array(z.string()),
    /** 作出该判断的 settings.json 绝对路径（用户级或项目级），便于用户直接去改 */
    sourcePath: z.string().optional(),
    /** 读 settings.json 失败时的可读说明（不影响其它字段） */
    error: z.string().optional()
  })
  .strict()

/** 出参：mcp:list 的完整目录视图（两份文件合并后的只读快照） */
export const mcpCatalogViewSchema = z
  .object({
    agentDir: z.string(),
    globalPath: z.string(),
    globalExists: z.boolean(),
    /** 文件存在但坏 JSON / 读失败时的可读说明（该文件按空处理） */
    globalError: z.string().optional(),
    projectRoot: z.string().optional(),
    projectPath: z.string().optional(),
    projectExists: z.boolean().optional(),
    projectError: z.string().optional(),
    /** pi 可执行文件是否已定位（false 时禁用「测试连接」） */
    piAvailable: z.boolean(),
    /** 会话内 MCP 由谁提供（内置 / 被关 / 被扩展接管 / 判断不了） */
    runtime: mcpRuntimeViewSchema,
    servers: z.array(mcpServerViewSchema),
    warnings: z.array(z.string())
  })
  .strict()

/** 出参：写入结果（后端原子替换并留备份） */
export const mcpWriteResultSchema = z
  .object({
    changed: z.boolean(),
    path: z.string(),
    backupPath: z.string().optional(),
    warnings: z.array(z.string())
  })
  .strict()

/** 出参：探测结果里单个服务器的结论（按名字归并 pi mcp list --json 的输出） */
export const mcpProbeServerSchema = z
  .object({
    name: z.string(),
    scope: z.enum(['user', 'project']).optional(),
    state: z.string(),
    toolCount: z.number().int().min(0),
    error: z.string().optional()
  })
  .strict()

/**
 * 出参：mcp:probe 结论。
 * exitCode !== 0 不代表失败（pi 只要有一条坏配置或连不上就 exit 1，但 JSON 仍完整），
 * 真正的结论看 servers[].state 与 errors。
 */
export const mcpProbeResultSchema = z
  .object({
    exitCode: z.number().int().nullable(),
    elapsedMs: z.number(),
    timedOut: z.boolean(),
    servers: z.array(mcpProbeServerSchema),
    errors: z.array(z.string()),
    /** 非 JSON 输出时的尾部摘要（已剥 ANSI、已脱敏、已截断） */
    outputTail: z.string().optional()
  })
  .strict()

export type McpUpsertInput = z.infer<typeof mcpUpsertInputSchema>
export type McpRemoveInput = z.infer<typeof mcpRemoveInputSchema>
export type McpSetEnabledInput = z.infer<typeof mcpSetEnabledInputSchema>
export type McpProbeInput = z.infer<typeof mcpProbeInputSchema>
export type McpStdioTransportInput = z.infer<typeof mcpStdioTransportSchema>
export type McpHttpTransportInput = z.infer<typeof mcpHttpTransportSchema>
export type McpTransportInput = z.infer<typeof mcpTransportInputSchema>
export type McpSecretKeyView = z.infer<typeof mcpSecretKeyViewSchema>
export type StdioView = z.infer<typeof mcpStdioViewSchema>
export type HttpView = z.infer<typeof mcpHttpViewSchema>
export type McpTransportView = z.infer<typeof mcpTransportViewSchema>
export type McpServerView = z.infer<typeof mcpServerViewSchema>
export type McpBuiltinState = (typeof MCP_BUILTIN_STATES)[number]
export type McpRuntimeView = z.infer<typeof mcpRuntimeViewSchema>
export type McpCatalogView = z.infer<typeof mcpCatalogViewSchema>
export type McpWriteResult = z.infer<typeof mcpWriteResultSchema>
export type McpProbeServer = z.infer<typeof mcpProbeServerSchema>
export type McpProbeResult = z.infer<typeof mcpProbeResultSchema>
export type McpProbeOneInput = z.infer<typeof mcpProbeOneInputSchema>
export type McpProbeOneResult = z.infer<typeof mcpProbeOneResultSchema>

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** stdio 独有的结构字段：切到 http 时必须清掉，否则条目会「既像 stdio 又像 http」 */
const STDIO_ONLY_KEYS = ['command', 'args', 'env', 'cwd'] as const

/** http 独有的结构字段 */
const HTTP_ONLY_KEYS = ['url', 'headers'] as const

/** 结构字段优先（url / command），其次才看 pi 的旧式 type 声明 */
function detectExistingKind(entry: Record<string, unknown>): 'stdio' | 'http' | undefined {
  if (typeof entry.url === 'string') return 'http'
  if (typeof entry.command === 'string') return 'stdio'
  if (entry.type === 'stdio') return 'stdio'
  if (typeof entry.type === 'string') return 'http'
  return undefined
}

/** undefined = 保留既有值；空串 = 删除该键；否则写入 */
function assignOrDelete(
  target: Record<string, unknown>,
  key: string,
  value: string | undefined
): void {
  if (value === undefined) return
  if (value === '') {
    delete target[key]
    return
  }
  target[key] = value
}

/**
 * 应用 env / headers 补丁：set 写入、remove 删除，未提及的键保留。
 * 补丁应用后为空对象时删掉整个键，避免留下空对象噪声。
 */
function applySecretPatch(
  target: Record<string, unknown>,
  field: 'env' | 'headers',
  set: ReadonlyArray<{ key: string; value: string }> | undefined,
  remove: ReadonlyArray<string> | undefined
): void {
  const raw = target[field]
  const current: Record<string, unknown> = isPlainRecord(raw) ? { ...raw } : {}
  for (const key of remove ?? []) delete current[key]
  for (const item of set ?? []) current[item.key] = item.value
  if (Object.keys(current).length === 0) {
    delete target[field]
    return
  }
  target[field] = current
}

/**
 * 「输入 + 既有条目 → 新条目」的唯一实现点（无 IO，可单测）。
 *
 * 合并语义：以既有条目为底就地合并，未建模字段（oauth / type / 自定义键）全部保留；
 * 传输方式切换时清掉对侧结构字段并删 type；切到 stdio 时删 oauth（OAuth 只属于 http）；
 * env / headers 按补丁合并。store 写盘与 renderer 预览都调本函数，保证「预览 = 落盘」。
 */
export function buildMcpEntry(
  input: McpUpsertInput,
  existing?: Record<string, unknown>
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(existing ?? {}) }
  const targetKind = input.transport.kind
  const existingKind = existing ? detectExistingKind(existing) : undefined

  if (existingKind !== undefined && existingKind !== targetKind) {
    if (targetKind === 'http') {
      for (const key of STDIO_ONLY_KEYS) delete next[key]
    } else {
      for (const key of HTTP_ONLY_KEYS) delete next[key]
    }
    // type 是旧式传输声明；结构字段已表达清楚，切换后必须删掉，免得两处打架
    delete next.type
  }

  if (input.transport.kind === 'stdio') {
    next.command = input.transport.command
    next.args = [...(input.transport.args ?? [])]
    assignOrDelete(next, 'cwd', input.transport.cwd)
    // OAuth 只属于 http 服务器，切到 stdio 后这个键就是残留
    delete next.oauth
  } else {
    next.url = input.transport.url
  }

  applySecretPatch(next, 'env', input.env?.set, input.env?.remove)
  applySecretPatch(next, 'headers', input.headers?.set, input.headers?.remove)

  // 省略 = 不写该键（pi 默认 true），显式 false 才落盘
  if (input.enabled !== undefined) next.enabled = input.enabled
  if (input.exposure !== undefined) next.exposure = input.exposure
  if (input.timeout !== undefined) next.timeout = input.timeout
  assignOrDelete(next, 'description', input.description)
  if (input.toolExposure !== undefined) {
    if (Object.keys(input.toolExposure).length === 0) delete next.toolExposure
    else next.toolExposure = { ...input.toolExposure }
  }

  return next
}

/**
 * 掩码：env / header 值的四种形态。
 * - ${VAR} 原样（引用本身不是秘密，原样才看得出引用的是哪个变量）；
 * - !command → !<command>（pi 会执行取输出；客户端只展示形态，不执行、不回显命令）；
 * - 8 字符以内全遮（短值截断后几乎等于明文）；
 * - 否则 前3…后4，够用来分辨「是不是我配的那个值」。
 */
export function maskMcpValue(value: string): string {
  if (value === '') return ''
  if (/^\$\{[^}]*\}$/.test(value)) return value
  if (value.startsWith('!')) return '!<command>'
  if (value.length <= 8) return '••••'
  return `${value.slice(0, 3)}…${value.slice(-4)}`
}

/**
 * 预览用脱敏：把条目里 env / headers 的值换成掩码，其余（含未知字段）原样。
 * 与 buildMcpEntry 搭配：先构建、再脱敏，预览与落盘结构必然一致。
 */
export function redactEntryForPreview(entry: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...entry }
  for (const field of ['env', 'headers'] as const) {
    const value = copy[field]
    if (!isPlainRecord(value)) continue
    const masked: Record<string, string> = {}
    for (const [key, raw] of Object.entries(value)) {
      masked[key] = typeof raw === 'string' ? maskMcpValue(raw) : '••••'
    }
    copy[field] = masked
  }
  return copy
}
