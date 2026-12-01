import type { AgentCatalogView } from '../../shared/contracts/agents'

/**
 * 「专家」选择器的探测失败说明（NewTaskDialog 与 AgentSwitcher 共用）。
 *
 * 三态而非布尔：`unknown`（超时 / spawn 失败）不等于 `unsupported`（读到了 help
 * 但没有 `--agent`，基本等于没装 pi-open-agents）。旧实现把两者混成 `false`，
 * 一次瞬时超时就会把用户引去「装扩展」。两态都必须提示可重试：
 * `unsupported` 有 600s 缓存，用户运行中装上扩展后不该等 10 分钟或重启应用。
 *
 * `retried`：用户已在本组件点过「重试」（`agents:list { force: true }`）。
 * 主进程会把 force 与进行中的探测合并，于是重试可能拿到**同一个**失败结论；
 * 文案必须体现「已重试」，否则用户观感是「点了没反应」。
 */
export interface AgentProbeFailureOptions {
  /** 本组件是否已经 force 重探过（结果仍失败时文案改成「已重试，仍…」） */
  retried?: boolean
}

/** 该视图是否应该给「重试」入口（unknown = 超时/spawn 失败；unsupported = 未装扩展） */
export function shouldOfferAgentProbeRetry(catalog: AgentCatalogView | undefined): boolean {
  return catalog !== undefined && (catalog.probe === 'unknown' || catalog.probe === 'unsupported')
}

const RETRY_HINT = '可点「重试」再检测一次'
const UNSUPPORTED_ACTION = '安装 pi-open-agents 扩展后点「重试」重新检测'

export function describeAgentProbeFailure(
  catalog: AgentCatalogView,
  options: AgentProbeFailureOptions = {}
): string {
  const retried = options.retried === true
  if (catalog.probe === 'unsupported') {
    // 保留「未装扩展」的事实（主进程 note 里有 pi-open-agents），但补一句可重试 ——
    // 扩展可能是在应用运行期间装上的。
    const head = retried ? '已重试，仍未检测到 --agent' : '当前 pi 未注册 --agent'
    const base = `${head}：${UNSUPPORTED_ACTION}`
    return catalog.note === undefined ? base : `${base} · ${catalog.note}`
  }
  const note = catalog.note
  const timeoutMs = agentProbeTimeoutMs(note)
  const isTimeout = note !== undefined && note.includes('超时')
  if (retried) {
    // 「已重试，仍无法确认」是给用户的明确反馈：不是按钮坏了，是探测仍然没结论
    const head =
      timeoutMs !== undefined
        ? `已重试，仍无法确认：检测超时（${timeoutMs}ms），可能是首次启动较慢`
        : isTimeout
          ? '已重试，仍无法确认：检测超时'
          : '已重试，仍无法确认'
    return note === undefined ? `${head}；${RETRY_HINT}` : `${head}；${RETRY_HINT} · ${note}`
  }
  if (isTimeout) {
    // 超时毫秒**只从主进程 note 里解析**（可能是 PI_DESKTOP_AGENT_PROBE_TIMEOUT_MS
    // 覆盖过的值），解析不到就不给数字 —— 写死「25s」会和 note 自相矛盾。
    const head = timeoutMs === undefined ? '检测超时' : `检测超时（${timeoutMs}ms）`
    return `${head}，可能是首次启动较慢；${RETRY_HINT} · ${note}`
  }
  return note === undefined
    ? `检测 --agent 失败；${RETRY_HINT}`
    : `检测 --agent 失败；${RETRY_HINT} · ${note}`
}

/**
 * 从主进程 note 里解析**真实**探测超时（毫秒）。
 *
 * note 形如 `检测 --agent 超时（25000ms）：launchKind=… displayPath=… elapsedMs=…`，
 * 其中 25000 由主进程的 `probeTimeoutMs`（默认 25s，可被
 * `PI_DESKTOP_AGENT_PROBE_TIMEOUT_MS` 覆盖）决定 —— renderer 这边没有第二个事实来源。
 * 解析不到（note 里没有毫秒、或不是超时类失败）→ `undefined`，调用方改说「检测超时」。
 */
export function agentProbeTimeoutMs(note: string | undefined): number | undefined {
  if (note === undefined || !note.includes('超时')) return undefined
  const match = /(\d+)\s*ms/i.exec(note)
  if (match?.[1] === undefined) return undefined
  const value = Number.parseInt(match[1], 10)
  return Number.isFinite(value) && value > 0 ? value : undefined
}
