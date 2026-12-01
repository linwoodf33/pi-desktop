import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'

import type {
  AgentCatalogView,
  AgentProbeOutcome,
  AgentSummary
} from '../../shared/contracts/agents'

import type { PiLaunchSpec } from '../transport/types'
import type { CaptureResult, RunCaptureOptions } from './pi-locator'

/**
 * Agent 目录（A18）——「以某个 agent 身份开始会话」所需的只读目录。
 *
 * 两个必须搞清的事实（都是实测得来的，不是猜的）：
 *
 * 1. **`--agent <name>` 不是 pi core 的参数**，而是 `pi-open-agents` 扩展注册的启动 flag。
 *    扩展没装时传它 → pi 直接 `Error: Unknown option: --agent` 起不来。
 *    所以这里必须先探测能力（`pi --help` 里有没有 `--agent`），UI 再决定是否显示选择器。
 * 2. **非法 agent 名会被静默忽略**：`pi --agent nosuchagent` 照常启动、回落到默认模型，
 *    不报错。所以客户端必须**自己**用扫描出的名单校验名字，不能指望 pi 兜底。
 *
 * 扫描路径（与 pi / pi-open-agents 的文档一致，project 覆盖 global）：
 * - global：`<agent-dir>/agents/**\/*.md`（agent-dir = `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）
 * - project：`<workspace>/.pi/agents/**\/*.md`、`<workspace>/.agents/agents/**\/*.md`
 *
 * 只读：不写任何文件，也不执行 agent 正文。
 */

export interface AgentListOptions {
  /** 忽略缓存重新探测；进行中的同 key 探测会被复用（不重复 spawn） */
  force?: boolean
}

type ProbeRunCapture = (
  spec: PiLaunchSpec,
  args: string[],
  timeoutMs: number,
  options?: RunCaptureOptions
) => Promise<CaptureResult>

export interface AgentCatalogOptions {
  /** 覆盖 pi 的 agent 目录（默认 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`） */
  agentDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /** 当前工作区（用于扫描项目级 agent） */
  projectRoot?: () => string | undefined
  /** pi 的启动规格（由 pi-locator 提供；undefined = 还没定位到 pi） */
  launch?: () => PiLaunchSpec | undefined
  /** 捕获执行；传 `defaultRunCapture` 即获得早停/exit 优先/进程树杀 */
  runCapture?: ProbeRunCapture
  /**
   * 明确结论（`ok` / `unsupported`）的缓存时长。默认 600s：
   * `pi --help` 会加载全部扩展（本机 11 个约 650ms，偶发 10s+），别每次开弹层都跑。
   */
  probeTtlMs?: number
  /** 探测失败/超时（`unknown`）的缓存时长。默认 15s：瞬时抖动不该锁死 10 分钟 */
  probeFailureTtlMs?: number
  /** 单次探测超时。默认 25s（可用 `PI_DESKTOP_AGENT_PROBE_TIMEOUT_MS` 覆盖） */
  probeTimeoutMs?: number
  now?: () => number
}

export interface AgentCatalog {
  /** `projectRoot` 由调用方给出（新建任务弹层里选的工作目录），用于扫描项目级 agent */
  list: (projectRoot?: string, opts?: AgentListOptions) => Promise<AgentCatalogView>
  /** 名字是否在扫描结果里（供 session:create 校验，避免 pi 静默忽略） */
  has: (view: AgentCatalogView, name: string) => boolean
}

/** 扫描文件数量上限（防御性：agent 目录被塞进一堆 md 时不至于卡死） */
const MAX_FILES = 500
const MAX_DEPTH = 4

/** `pi --help` 里判定 `--agent` 已注册（行首缩进/逗号分隔都要能命中） */
const AGENT_FLAG_PATTERN = /(^|[\s,])--agent\b/
const DEFAULT_PROBE_TIMEOUT_MS = 25_000
const DEFAULT_PROBE_TTL_MS = 600_000
const DEFAULT_PROBE_FAILURE_TTL_MS = 15_000
const PROBE_TIMEOUT_ENV = 'PI_DESKTOP_AGENT_PROBE_TIMEOUT_MS'

/** 环境变量覆盖探测超时（解析失败/非正数忽略） */
function probeTimeoutFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env[PROBE_TIMEOUT_ENV]
  if (raw === undefined) return undefined
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

/** 报障用的启动形态 + 路径（`launchKind` 能区分 GUI 启停与终端启停的 PATH 差异） */
function launchDiagnostic(spec: PiLaunchSpec): string {
  return `launchKind=${spec.launchKind ?? 'unknown'} displayPath=${spec.displayPath ?? spec.command}`
}

/** frontmatter 只解析「一层 key: value」，够用且不引 yaml 依赖 */
export function parseFrontmatter(text: string): Record<string, string> {
  if (!text.startsWith('---')) return {}
  const end = text.indexOf('\n---', 3)
  if (end < 0) return {}
  const body = text.slice(3, end)
  const fields: Record<string, string> = {}
  for (const line of body.split(/\r?\n/)) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (match?.[1] === undefined || match[2] === undefined) continue
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (value.length > 0) fields[match[1]] = value
  }
  return fields
}

/** 递归收集某个根下的 `*.md`（跳过 `.chain.md`：那是 workflow 链，不是 agent） */
function collectMarkdown(root: string): string[] {
  const out: string[] = []
  if (!existsSync(root)) return out

  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH || out.length >= MAX_FILES) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) return
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      if (entry.name.endsWith('.chain.md')) continue
      out.push(full)
    }
  }

  walk(root, 0)
  return out
}

/**
 * 计算目录分组：`relative(scanRoot, file)` 去掉文件名后的分段。
 * 例：`agents/intranet/architect.md`（root=`agents`）→ `['intranet']`。
 */
function groupOf(root: string, file: string): string[] {
  const rel = relative(root, file).split(sep).join('/')
  const segments = rel.split('/')
  segments.pop() // 去掉文件名
  return segments.filter((segment) => segment.length > 0)
}

function readAgent(
  file: string,
  scope: 'global' | 'project',
  root: string
): AgentSummary | undefined {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  const fields = parseFrontmatter(text)
  const name = fields['name'] ?? basename(file, '.md')
  if (name.trim().length === 0) return undefined
  const summary: AgentSummary = { name, scope, file, group: groupOf(root, file) }
  const description = fields['description']
  if (description !== undefined) summary.description = description
  const mode = fields['mode']
  if (mode !== undefined) summary.mode = mode
  const model = fields['model']
  if (model !== undefined) summary.model = model
  return summary
}

/**
 * A30：筛选「可作为会话身份」的 agent —— 与 pi TUI 的 `/agent` 一致。
 *
 * pi-open-agents 的 `mode`：
 * - `primary` 主 agent（可切为当前会话身份）
 * - `all` 两者皆可（**缺省值**：不写 mode 的定义按 all 处理）
 * - `subagent` 只能被子代理工具调用，**不出现在** `/agent` 里
 *
 * 所以这里排除 `subagent`；缺省/`all`/`primary` 都保留。
 */
export function isSelectableAgent(agent: AgentSummary): boolean {
  const mode = (agent.mode ?? 'all').toLowerCase()
  return mode !== 'subagent'
}

interface ProbeOutcome {
  probe: AgentProbeOutcome
  note?: string
  elapsedMs?: number
  launchKind?: string
}

export function createAgentCatalog(options: AgentCatalogOptions = {}): AgentCatalog {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const agentDir = options.agentDir ?? env['PI_CODING_AGENT_DIR'] ?? join(home, '.pi', 'agent')
  const runCapture = options.runCapture
  const probeTimeoutMs =
    options.probeTimeoutMs ?? probeTimeoutFromEnv(env) ?? DEFAULT_PROBE_TIMEOUT_MS
  const probeTtlMs = options.probeTtlMs ?? DEFAULT_PROBE_TTL_MS
  const probeFailureTtlMs = options.probeFailureTtlMs ?? DEFAULT_PROBE_FAILURE_TTL_MS
  const now = options.now ?? ((): number => Date.now())

  /** 成功/明确结论与失败分开计时：失败只压 15s，避免一次抖动误导用户 10 分钟 */
  function ttlOf(probe: AgentProbeOutcome): number {
    return probe === 'unknown' ? probeFailureTtlMs : probeTtlMs
  }

  let probeCache: { key: string; at: number; outcome: ProbeOutcome } | undefined
  /** 同 key 的探测只 spawn 一次：并发 `agents:list` 共享同一个 Promise */
  const inflight = new Map<string, Promise<ProbeOutcome>>()

  /** 单次 `pi --help` 探测。超时/抛错都归 `unknown`，绝不谎称「未装扩展」 */
  async function runProbe(spec: PiLaunchSpec, capture: ProbeRunCapture): Promise<ProbeOutcome> {
    const launchKind = spec.launchKind ?? 'unknown'
    const startedAt = now()
    try {
      const result = await capture(spec, ['--help'], probeTimeoutMs, {
        stopPattern: AGENT_FLAG_PATTERN
      })
      const elapsedMs = result.elapsedMs ?? now() - startedAt
      const bytes = result.bytes ?? Buffer.byteLength(`${result.stdout}${result.stderr}`, 'utf8')
      const text = `${result.stdout}\n${result.stderr}`
      if (AGENT_FLAG_PATTERN.test(text)) return { probe: 'ok', elapsedMs, launchKind }
      const diagnostic = `${launchDiagnostic(spec)} elapsedMs=${elapsedMs} bytes=${bytes} timedOut=${result.timedOut === true}`
      if (result.timedOut === true) {
        // 结构化 warn：用户报障时能直接看出是启动慢、PATH 不同还是杀软拦截
        console.warn('[agent-catalog] 探测 --agent 超时', {
          launchKind,
          displayPath: spec.displayPath ?? spec.command,
          elapsedMs,
          bytes,
          timeoutMs: probeTimeoutMs
        })
        return {
          probe: 'unknown',
          note: `检测 --agent 超时（${probeTimeoutMs}ms）：${diagnostic}`,
          elapsedMs,
          launchKind
        }
      }
      // 只有真正读到 help 且不含 --agent 才是「未注册扩展」
      return {
        probe: 'unsupported',
        note: `pi 未注册 --agent（需要安装 pi-open-agents 扩展才能以 agent 身份启动）· ${diagnostic}`,
        elapsedMs,
        launchKind
      }
    } catch (error) {
      const elapsedMs = now() - startedAt
      const message = error instanceof Error ? error.message : String(error)
      const diagnostic = `${launchDiagnostic(spec)} elapsedMs=${elapsedMs}`
      // 防御性兜底，生产路径**不会**走到这里：`defaultRunCapture` 把超时表达成结构化
      // `timedOut: true`（上面已处理），不抛错。只有自定义 `runCapture` 用抛
      // `Error('…超时…')` 表达超时时才命中；保留是为了让注入实现也能得到带诊断的
      // `unknown` 文案，而不是被当成「spawn 失败」。
      if (message.includes('超时')) {
        console.warn('[agent-catalog] 探测 --agent 超时', {
          launchKind,
          displayPath: spec.displayPath ?? spec.command,
          elapsedMs,
          timeoutMs: probeTimeoutMs,
          error: message
        })
        return {
          probe: 'unknown',
          note: `检测 --agent 超时（${message}）：${diagnostic}`,
          elapsedMs,
          launchKind
        }
      }
      return {
        probe: 'unknown',
        note: `探测 --agent 失败：${message} · ${diagnostic}`,
        elapsedMs,
        launchKind
      }
    }
  }

  async function detectAgentFlag(force: boolean): Promise<ProbeOutcome> {
    const spec = options.launch?.()
    if (spec === undefined || runCapture === undefined) {
      return {
        probe: 'unknown',
        note: '尚未定位 pi，无法确认是否支持 --agent（pi 自检完成后会自动重试）'
      }
    }
    const key = `${spec.command}|${spec.displayPath ?? ''}|${spec.launchKind ?? ''}`
    if (force) probeCache = undefined
    if (!force && probeCache !== undefined && probeCache.key === key) {
      if (now() - probeCache.at < ttlOf(probeCache.outcome.probe)) return probeCache.outcome
    }
    // force 也复用进行中的探测：重复 spawn 只会和 pi 自检抢资源
    const pending = inflight.get(key)
    if (pending !== undefined) return pending
    const promise = runProbe(spec, runCapture)
      .then((outcome) => {
        // 时间戳取探测**结束**时刻：慢探测不会因为开始得早而提前过期
        probeCache = { key, at: now(), outcome }
        return outcome
      })
      .finally(() => {
        inflight.delete(key)
      })
    inflight.set(key, promise)
    return promise
  }

  function scan(explicitProjectRoot?: string): AgentSummary[] {
    const byName = new Map<string, AgentSummary>()
    // global 先入，project 同名覆盖
    const globalRoot = join(agentDir, 'agents')
    for (const file of collectMarkdown(globalRoot)) {
      const agent = readAgent(file, 'global', globalRoot)
      if (agent !== undefined) byName.set(agent.name, agent)
    }
    const projectRoot = explicitProjectRoot ?? options.projectRoot?.()
    if (projectRoot !== undefined && projectRoot.length > 0) {
      for (const root of [
        join(projectRoot, '.pi', 'agents'),
        join(projectRoot, '.agents', 'agents')
      ]) {
        for (const file of collectMarkdown(root)) {
          const agent = readAgent(file, 'project', root)
          if (agent !== undefined) byName.set(agent.name, agent)
        }
      }
    }
    // A30：只暴露「可作为会话身份」的 agent（与 TUI `/agent` 的列表一致）
    return [...byName.values()]
      .filter((agent) => isSelectableAgent(agent))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  return {
    list: async (explicitProjectRoot?: string, opts: AgentListOptions = {}) => {
      const agents = scan(explicitProjectRoot)
      const outcome = await detectAgentFlag(opts.force === true)
      return {
        agents,
        // 兼容字段：既有 renderer 与测试只看它
        supportsAgentFlag: outcome.probe === 'ok',
        probe: outcome.probe,
        ...(outcome.elapsedMs === undefined ? {} : { elapsedMs: outcome.elapsedMs }),
        ...(outcome.launchKind === undefined ? {} : { launchKind: outcome.launchKind }),
        ...(outcome.note === undefined ? {} : { note: outcome.note })
      }
    },
    has: (view, name) => view.agents.some((agent) => agent.name === name)
  }
}
