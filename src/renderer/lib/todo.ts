/**
 * todo 工具回放（A42 §2 / A42-R §4.1）：纯函数、无副作用。
 *
 * 设计约束（A42 §2.1 方案 B）：
 * - **不碰 IPC、不落盘、不引 React**，也不读写 CSS / 主题变量；
 * - 入参是既有的 `ToolItem`（回放与实时同构），出参是 `TodoBoard`；
 * - 每次全量回放，失败整条降级（`args_unparsable`），不猜。
 *
 * 不变式（A42 §2.4）：
 * 1. `localKey` 双命名空间：实测 id 恒为 `real:<g>:<n>`，合成节点恒为 `syn:<g>:<counter>`，
 *    永不共用键；`clear` 只做 `generation++`，从不复用旧键。
 * 2. 依赖边是唯一权威，节点上的 `blockedBy` 只是出参快照。
 * 3. `clear` 是硬清空（与 pi 侧 `list` = `No tasks` 对齐），不是「全部置 deleted」。
 */
import type { ToolItem } from './reducer'

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'

/** 稳定 React key 与边端点：`real:<generation>:<id>` / `syn:<generation>:<counter>` */
export type LocalKey = `real:${number}:${number}` | `syn:${number}:${number}`

export interface TodoNode {
  /** 稳定 React key；改键须整体迁移（A42 §2.5 第 4 条） */
  localKey: LocalKey
  /** 实测 id；合成节点为 undefined（仅 localKey 里带 counter） */
  id?: number | undefined
  subject: string
  description?: string | undefined
  activeForm?: string | undefined
  status: TodoStatus
  /** 已解析边端点（快照，权威在 `board.edges`） */
  blockedBy: LocalKey[]
  /** 创建序号（展示顺序） */
  seq: number
  /** 最后一次修改它的调用序号 */
  lastSeq: number
  lastToolCallId: string
  /** 历史消息 key；流式期 undefined */
  messageKey?: string | undefined
  /** 截断孤儿 update 产生的占位节点 */
  placeholder?: boolean | undefined
  /** rebind 调试信息：合成键迁移前的旧键 */
  aliasOf?: LocalKey | undefined
}

export interface TodoEdge {
  from: LocalKey
  to: LocalKey
  /** 目标 id 在当前 generation 不存在（跨代引用 / 历史未加载） */
  unknownTarget?: boolean | undefined
}

export type TodoWarningKind =
  | 'unknown_id'
  | 'deleted_update'
  | 'unknown_action'
  | 'args_unparsable'
  | 'cycle'
  | 'multiple_active'
  | 'status_mismatch'
  | 'self_block'
  | 'edge_cross_generation'
  | 'get_unknown_id'
  | 'hint_partial'
  | 'hint_subject_mismatch'
  | 'hint_unavailable'
  | 'hint_extra'
  | 'hint_subject_multiline'
  | 'hint_rebind'

export interface TodoWarning {
  kind: TodoWarningKind
  toolCallId?: string | undefined
  detail?: string | undefined
}

export interface TodoBoard {
  generation: number
  /** 不含 deleted，按 `seq` 升序 */
  nodes: TodoNode[]
  /** 墓碑（保留节点与边） */
  deleted: TodoNode[]
  edges: TodoEdge[]
  /** 最后一条 in_progress */
  active: TodoNode | undefined
  counts: { total: number; completed: number; inProgress: number; pending: number; deleted: number }
  warnings: TodoWarning[]
  /** truncated 时恒 false */
  complete: boolean
  truncated: boolean
}

/** `create.tasks[]` / 单条 create 的条目形状（`blockedBy` 是裸 id） */
export interface TodoTaskCall {
  subject: string
  description?: string | undefined
  activeForm?: string | undefined
  status?: TodoStatus | undefined
  blockedBy?: number[] | undefined
}

export interface TodoCall {
  action: string
  id?: number | undefined
  subject?: string | undefined
  description?: string | undefined
  activeForm?: string | undefined
  status?: TodoStatus | undefined
  blockedBy?: number[] | undefined
  addBlockedBy?: number[] | undefined
  removeBlockedBy?: number[] | undefined
  metadata?: Record<string, unknown> | undefined
  tasks?: TodoTaskCall[] | undefined
}

/** 回放上下文（来自被折叠的那次工具调用） */
export interface CallCtx {
  toolCallId: string
  messageKey?: string | undefined
  /** 工具输出，只用于 id 校正与状态交叉校验（A42 §2.2 末段） */
  output?: string | undefined
  /** 历史回放被截断：孤儿 update 落占位节点（A42 §2.5） */
  truncated?: boolean | undefined
}

/** `replayTodo` 的入参：比 `ToolItem` 多一个可选的 `messageKey`（历史消息 key） */
export type TodoToolEntry = Pick<ToolItem, 'toolCallId' | 'toolName' | 'argsText' | 'output'> & {
  messageKey?: string | undefined
}

const TODO_STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'completed', 'deleted']
const TODO_STATUS_SET: ReadonlySet<string> = new Set(TODO_STATUSES)
/**
 * `Created #<id>: <subject> (<status>)`（A42 §2.3）。
 * 只认完整匹配：行首锚定 + 结尾 ` (<status>)`，status 还须在已知集合内。
 */
const CREATED_LINE = /^Created #(\d+): (.*) \(([a-z_]+)\)\r?$/
/** reducer 对超长 argsText 的截断后缀（`reducer.ts` 的 `safeJson`） */
const TRUNCATION_SUFFIX = '…'

const realKeyOf = (generation: number, id: number): LocalKey => `real:${generation}:${id}`
const synKeyOf = (generation: number, counter: number): LocalKey => `syn:${generation}:${counter}`
/** 归一化：折叠空白并去首尾空格（A42 §2.3） */
const norm = (subject: string): string => subject.replace(/\s+/g, ' ').trim()

export function emptyTodoBoard(): TodoBoard {
  return {
    generation: 0,
    nodes: [],
    deleted: [],
    edges: [],
    active: undefined,
    counts: { total: 0, completed: 0, inProgress: 0, pending: 0, deleted: 0 },
    warnings: [],
    complete: true,
    truncated: false
  }
}

/* ------------------------------------------------------------------ *
 * 解析（`argsText` → 结构化调用）
 * ------------------------------------------------------------------ */

export function parseTodoCall(argsText: string): TodoCall | undefined {
  const text = argsText.trim()
  if (text.length === 0) return undefined
  // reducer 20k 截断：截断后的文本无法安全解析（A42 §2.2 规则表末行）
  if (text.endsWith(TRUNCATION_SUFFIX)) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const action = typeof record.action === 'string' ? record.action.trim() : ''
  if (action.length === 0) return undefined

  const call: TodoCall = { action }
  const id = asNumber(record.id)
  if (id !== undefined) call.id = id
  const subject = asStringField(record.subject)
  if (subject !== undefined) call.subject = subject
  const description = asStringField(record.description)
  if (description !== undefined) call.description = description
  const activeForm = asStringField(record.activeForm)
  if (activeForm !== undefined) call.activeForm = activeForm
  const status = normalizeTodoStatus(record.status)
  if (status !== undefined) call.status = status
  const blockedBy = asNumberArray(record.blockedBy)
  if (blockedBy !== undefined) call.blockedBy = blockedBy
  const addBlockedBy = asNumberArray(record.addBlockedBy)
  if (addBlockedBy !== undefined) call.addBlockedBy = addBlockedBy
  const removeBlockedBy = asNumberArray(record.removeBlockedBy)
  if (removeBlockedBy !== undefined) call.removeBlockedBy = removeBlockedBy
  const metadata = asRecord(record.metadata)
  if (metadata !== undefined) call.metadata = metadata
  if (Array.isArray(record.tasks)) call.tasks = record.tasks.map(toTaskCall)
  return call
}

function toTaskCall(value: unknown): TodoTaskCall {
  const record = asRecord(value) ?? {}
  const task: TodoTaskCall = { subject: asStringField(record.subject) ?? '' }
  const description = asStringField(record.description)
  if (description !== undefined) task.description = description
  const activeForm = asStringField(record.activeForm)
  if (activeForm !== undefined) task.activeForm = activeForm
  const status = normalizeTodoStatus(record.status)
  if (status !== undefined) task.status = status
  const blockedBy = asNumberArray(record.blockedBy)
  if (blockedBy !== undefined) task.blockedBy = blockedBy
  return task
}

export function normalizeTodoStatus(value: unknown): TodoStatus | undefined {
  return typeof value === 'string' && TODO_STATUS_SET.has(value) ? (value as TodoStatus) : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asStringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asNumberArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined
  const numbers: number[] = []
  for (const entry of value) {
    const parsed = asNumber(entry)
    if (parsed !== undefined) numbers.push(parsed)
  }
  return numbers
}

/* ------------------------------------------------------------------ *
 * 回放
 * ------------------------------------------------------------------ */

export function replayTodo(
  tools: readonly TodoToolEntry[],
  opts: { truncated: boolean }
): TodoBoard {
  const draft = draftFrom(emptyTodoBoard())
  for (const entry of mergeTodoTools(tools)) {
    draft.callSeq += 1
    const call = parseTodoCall(entry.argsText)
    if (call === undefined) {
      warn(draft, 'args_unparsable', entry)
      continue
    }
    foldDraft(draft, call, {
      toolCallId: entry.toolCallId,
      messageKey: entry.messageKey,
      output: entry.output,
      truncated: opts.truncated
    })
  }
  return toBoard(draft, opts.truncated)
}

/**
 * 折叠一次调用（公开形态；`replayTodo` 内部走 draft 版本避免每步复制）。
 * `board.truncated` 会被沿用，除非 `ctx.truncated` 显式覆盖。
 */
export function foldCall(board: TodoBoard, call: TodoCall, ctx: CallCtx): TodoBoard {
  const draft = draftFrom(board)
  draft.callSeq += 1
  foldDraft(draft, call, ctx)
  return toBoard(draft, ctx.truncated ?? board.truncated)
}

/**
 * 同 `toolCallId` 只处理一次（A42 §2.2 规则表「去重」）：
 * - 顺序取首次出现的位置；
 * - `argsText` 取首个非空副本，`output` 取最后一个非空副本；
 * - `messageKey` 取首个有值副本。
 */
function mergeTodoTools(tools: readonly TodoToolEntry[]): TodoToolEntry[] {
  const merged: TodoToolEntry[] = []
  const indexByCallId = new Map<string, number>()
  for (const tool of tools) {
    if (tool.toolName !== 'todo') continue
    const existingIndex = indexByCallId.get(tool.toolCallId)
    if (existingIndex === undefined) {
      indexByCallId.set(tool.toolCallId, merged.length)
      const next: TodoToolEntry = {
        toolCallId: tool.toolCallId,
        toolName: tool.toolName,
        argsText: tool.argsText,
        output: tool.output
      }
      if (tool.messageKey !== undefined) next.messageKey = tool.messageKey
      merged.push(next)
      continue
    }
    const previous = merged[existingIndex]
    if (previous === undefined) continue
    const next: TodoToolEntry = {
      toolCallId: previous.toolCallId,
      toolName: previous.toolName,
      argsText: previous.argsText.trim().length > 0 ? previous.argsText : tool.argsText,
      output: tool.output.length > 0 ? tool.output : previous.output
    }
    const messageKey = previous.messageKey ?? tool.messageKey
    if (messageKey !== undefined) next.messageKey = messageKey
    merged[existingIndex] = next
  }
  return merged
}

/* ------------------------------------------------------------------ *
 * 内部：可变草稿（对外只暴露不可变 board）
 * ------------------------------------------------------------------ */

interface Draft {
  generation: number
  nodes: TodoNode[]
  deleted: TodoNode[]
  edges: TodoEdge[]
  warnings: TodoWarning[]
  /** 下一个节点 seq */
  seq: number
  /** 当前调用序号（每次折叠 +1） */
  callSeq: number
  /** 当前 generation 的合成键计数器 */
  syn: number
}

function draftFrom(board: TodoBoard): Draft {
  const all = [...board.nodes, ...board.deleted]
  const maxSeq = all.reduce((max, node) => Math.max(max, node.seq), 0)
  const maxCall = all.reduce((max, node) => Math.max(max, node.lastSeq), 0)
  const maxSyn = all.reduce((max, node) => Math.max(max, synCounterOf(node.localKey)), 0)
  return {
    generation: board.generation,
    nodes: [...board.nodes],
    deleted: [...board.deleted],
    edges: [...board.edges],
    warnings: [...board.warnings],
    seq: maxSeq + 1,
    callSeq: maxCall,
    syn: maxSyn + 1
  }
}

function synCounterOf(key: LocalKey): number {
  if (!key.startsWith('syn:')) return 0
  const parts = key.split(':')
  const counter = parts[2] === undefined ? Number.NaN : Number(parts[2])
  return Number.isFinite(counter) ? counter : 0
}

function warn(
  draft: Draft,
  kind: TodoWarningKind,
  ctx: { toolCallId?: string | undefined },
  detail?: string
): void {
  const warning: TodoWarning = { kind }
  if (ctx.toolCallId !== undefined) warning.toolCallId = ctx.toolCallId
  if (detail !== undefined) warning.detail = detail
  draft.warnings.push(warning)
}

function findById(draft: Draft, id: number): TodoNode | undefined {
  return [...draft.nodes, ...draft.deleted].find((node) => node.id === id)
}

function findNodeByKey(draft: Draft, key: LocalKey): TodoNode | undefined {
  return [...draft.nodes, ...draft.deleted].find((node) => node.localKey === key)
}

/** 当前代内、尚未绑定实测 id、subject 相同的合成节点（rebind 目标） */
function findUnboundSynthetic(draft: Draft, subject: string): TodoNode | undefined {
  return draft.nodes.find(
    (node) =>
      node.localKey.startsWith('syn:') &&
      node.id === undefined &&
      node.placeholder !== true &&
      norm(node.subject) === norm(subject)
  )
}

/** 用新对象替换节点（保持既有 board 快照不被就地修改） */
function replaceNode(draft: Draft, node: TodoNode, patch: Partial<TodoNode>): TodoNode {
  const next: TodoNode = {
    localKey: patch.localKey ?? node.localKey,
    subject: patch.subject ?? node.subject,
    status: patch.status ?? node.status,
    blockedBy: patch.blockedBy ?? node.blockedBy,
    seq: patch.seq ?? node.seq,
    lastSeq: patch.lastSeq ?? node.lastSeq,
    lastToolCallId: patch.lastToolCallId ?? node.lastToolCallId,
    id: patch.id ?? node.id,
    description: 'description' in patch ? patch.description : node.description,
    activeForm: 'activeForm' in patch ? patch.activeForm : node.activeForm,
    messageKey: 'messageKey' in patch ? patch.messageKey : node.messageKey,
    placeholder: 'placeholder' in patch ? patch.placeholder : node.placeholder,
    aliasOf: 'aliasOf' in patch ? patch.aliasOf : node.aliasOf
  }
  draft.nodes = draft.nodes.map((entry) => (entry.localKey === node.localKey ? next : entry))
  draft.deleted = draft.deleted.map((entry) => (entry.localKey === node.localKey ? next : entry))
  return next
}

/** 判定新增 `from → to` 是否会闭合已有路径（DFS：从 `to` 能否回到 `from`） */
function wouldCloseCycle(edges: readonly TodoEdge[], from: LocalKey, to: LocalKey): boolean {
  if (from === to) return true
  const stack: LocalKey[] = [to]
  const seen = new Set<LocalKey>()
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) break
    if (current === from) return true
    if (seen.has(current)) continue
    seen.add(current)
    for (const edge of edges) if (edge.from === current) stack.push(edge.to)
  }
  return false
}

function hasCycle(edges: readonly TodoEdge[]): boolean {
  const adjacency = new Map<LocalKey, LocalKey[]>()
  for (const edge of edges) {
    const list = adjacency.get(edge.from) ?? []
    list.push(edge.to)
    adjacency.set(edge.from, list)
  }
  const visiting = new Set<LocalKey>()
  const settled = new Set<LocalKey>()
  const visit = (key: LocalKey): boolean => {
    if (visiting.has(key)) return true
    if (settled.has(key)) return false
    visiting.add(key)
    for (const next of adjacency.get(key) ?? []) if (visit(next)) return true
    visiting.delete(key)
    settled.add(key)
    return false
  }
  for (const key of adjacency.keys()) if (visit(key)) return true
  return false
}

/** 边增量：已存在则静默幂等；闭合成环则丢弃（A42 §2.2 规则表） */
function addEdgeInternal(draft: Draft, from: LocalKey, to: LocalKey, ctx: CallCtx): boolean {
  if (draft.edges.some((edge) => edge.from === from && edge.to === to)) return true
  if (wouldCloseCycle(draft.edges, from, to)) {
    warn(draft, 'cycle', ctx, `${from} → ${to}`)
    return false
  }
  draft.edges.push({ from, to })
  return true
}

function removeEdgeInternal(draft: Draft, from: LocalKey, to: LocalKey): boolean {
  const before = draft.edges.length
  draft.edges = draft.edges.filter((edge) => !(edge.from === from && edge.to === to))
  return draft.edges.length !== before
}

/* ------------------------------------------------------------------ *
 * 各 action
 * ------------------------------------------------------------------ */

function foldDraft(draft: Draft, call: TodoCall, ctx: CallCtx): void {
  switch (call.action) {
    case 'create':
      applyCreate(draft, call, ctx)
      return
    case 'update':
      applyUpdate(draft, call, ctx)
      return
    case 'delete':
      applyDelete(draft, call, ctx)
      return
    case 'get':
      applyGet(draft, call, ctx)
      return
    case 'list':
      // 不折叠；output 不参与解析（A42 §2.2 规则表）
      return
    case 'clear':
      applyClear(draft)
      return
    default:
      warn(draft, 'unknown_action', ctx, call.action)
  }
}

function applyCreate(draft: Draft, call: TodoCall, ctx: CallCtx): void {
  const items = call.tasks !== undefined && call.tasks.length > 0 ? call.tasks : singleTask(call)
  if (items.length === 0) return
  const hints = createdHints(draft, ctx.output ?? '', items, ctx)
  items.forEach((item, index) => {
    const subject = item.subject.trim()
    // subject 缺失/空 → 跳过该条（A42 §2.2 规则表）
    if (subject.length === 0) return
    const status = normalizeTodoStatus(item.status) ?? 'pending'
    const hintId = hints[index]
    if (hintId !== undefined) {
      const realKey = realKeyOf(draft.generation, hintId)
      if (findNodeByKey(draft, realKey) === undefined) {
        const synthetic = findUnboundSynthetic(draft, subject)
        if (synthetic !== undefined) {
          // 一次性 rebind：syn → real（A42 §2.5 第 4 条）
          rebindSynthetic(draft, synthetic, realKey, hintId, ctx)
          const rebound = findNodeByKey(draft, realKey)
          if (rebound !== undefined) attachCreatedBlockedBy(draft, rebound, item.blockedBy, ctx)
          return
        }
        appendNode(draft, { localKey: realKey, id: hintId, item, subject, status, ctx })
        return
      }
      // 同 id 再次 create：忠实回放，落到合成键（不覆盖已有节点）
    }
    appendNode(draft, {
      localKey: synKeyOf(draft.generation, draft.syn),
      id: undefined,
      item,
      subject,
      status,
      ctx
    })
    draft.syn += 1
  })
}

function singleTask(call: TodoCall): TodoTaskCall[] {
  if (call.subject === undefined) return []
  const task: TodoTaskCall = { subject: call.subject }
  if (call.description !== undefined) task.description = call.description
  if (call.activeForm !== undefined) task.activeForm = call.activeForm
  if (call.status !== undefined) task.status = call.status
  if (call.blockedBy !== undefined) task.blockedBy = call.blockedBy
  return [task]
}

function appendNode(
  draft: Draft,
  input: {
    localKey: LocalKey
    id: number | undefined
    item: TodoTaskCall
    subject: string
    status: TodoStatus
    ctx: CallCtx
  }
): void {
  const { item, ctx } = input
  const node: TodoNode = {
    localKey: input.localKey,
    subject: input.subject,
    status: input.status,
    blockedBy: [],
    seq: draft.seq,
    lastSeq: draft.callSeq,
    lastToolCallId: ctx.toolCallId
  }
  if (input.id !== undefined) node.id = input.id
  if (item.description !== undefined) node.description = item.description
  if (item.activeForm !== undefined) node.activeForm = item.activeForm
  if (ctx.messageKey !== undefined) node.messageKey = ctx.messageKey
  draft.seq += 1
  if (node.status === 'deleted') draft.deleted.push(node)
  else draft.nodes.push(node)
  attachCreatedBlockedBy(draft, node, item.blockedBy, ctx)
}

/**
 * create 的 `blockedBy`：只解析**已存在**的 id；本批尚未创建的 id 不建边（A42 §2.2 / T32）。
 */
function attachCreatedBlockedBy(
  draft: Draft,
  node: TodoNode,
  refs: number[] | undefined,
  ctx: CallCtx
): void {
  for (const ref of refs ?? []) {
    if (node.id !== undefined && ref === node.id) {
      warn(draft, 'self_block', ctx, `#${ref}`)
      continue
    }
    const target = findById(draft, ref)
    if (target === undefined) continue
    addEdgeInternal(draft, node.localKey, target.localKey, ctx)
  }
}

/** `syn:<g>:<c>` → `real:<g>:<id>`，边端点一并改写，`aliasOf` 留痕 */
function rebindSynthetic(
  draft: Draft,
  node: TodoNode,
  realKey: LocalKey,
  id: number,
  ctx: CallCtx
): void {
  const oldKey = node.localKey
  replaceNode(draft, node, { localKey: realKey, id, aliasOf: oldKey })
  draft.edges = draft.edges.map((edge) => {
    const from = edge.from === oldKey ? realKey : edge.from
    const to = edge.to === oldKey ? realKey : edge.to
    const rewritten: TodoEdge = { from, to }
    // 目标已落地为实测 id：灰边转实边
    if (edge.unknownTarget === true && to !== realKey) rewritten.unknownTarget = true
    return rewritten
  })
  warn(draft, 'hint_rebind', ctx, `${oldKey} → ${realKey}`)
}

function applyUpdate(draft: Draft, call: TodoCall, ctx: CallCtx): void {
  const id = call.id
  if (id === undefined) {
    warn(draft, 'unknown_id', ctx, 'update 缺少 id')
    return
  }
  const resolved = findById(draft, id)
  const node = resolved ?? (ctx.truncated === true ? createPlaceholder(draft, id, ctx) : undefined)
  if (node === undefined) {
    // 未知 id 的 update 丢弃，不凭空造任务（A42 §2.2 规则表）
    warn(draft, 'unknown_id', ctx, `#${id}`)
    return
  }
  if (node.status === 'deleted') {
    warn(draft, 'deleted_update', ctx, `#${id}`)
    return
  }

  const status = normalizeTodoStatus(call.status)
  if (status === 'deleted') {
    tombstone(draft, node)
    return
  }
  const patch: Partial<TodoNode> = { lastSeq: draft.callSeq }
  if (status !== undefined && status !== node.status) patch.status = status
  // placeholder 的身份（`#5（历史未加载）`）不被 subject 覆盖
  const subject = call.subject?.trim()
  if (subject !== undefined && subject.length > 0 && node.placeholder !== true) {
    patch.subject = subject
  }
  if (call.description !== undefined) patch.description = call.description
  if (call.activeForm !== undefined) patch.activeForm = call.activeForm
  const current = replaceNode(draft, node, patch)

  applyAddBlockedBy(draft, current, call.addBlockedBy, ctx)
  applyRemoveBlockedBy(draft, current, call.removeBlockedBy)
  if (call.removeBlockedBy !== undefined && hasCycle(draft.edges)) {
    // 删后重跑全图 DFS：仍成环则保留事实并警告，不回滚（A42 §2.2）
    warn(draft, 'cycle', ctx, 'removeBlockedBy')
  }
  // `metadata` 不落在节点上（节点无该字段），静默忽略（T33：未知字段零变更）
}

function createPlaceholder(draft: Draft, id: number, ctx: CallCtx): TodoNode {
  const node: TodoNode = {
    localKey: realKeyOf(draft.generation, id),
    id,
    subject: `#${id}（历史未加载）`,
    status: 'pending',
    blockedBy: [],
    seq: draft.seq,
    lastSeq: draft.callSeq,
    lastToolCallId: ctx.toolCallId,
    placeholder: true
  }
  if (ctx.messageKey !== undefined) node.messageKey = ctx.messageKey
  draft.seq += 1
  draft.nodes.push(node)
  return node
}

function applyAddBlockedBy(
  draft: Draft,
  node: TodoNode,
  refs: number[] | undefined,
  ctx: CallCtx
): void {
  for (const ref of refs ?? []) {
    if (node.id !== undefined && ref === node.id) {
      warn(draft, 'self_block', ctx, `#${ref}`)
      continue
    }
    const target = findById(draft, ref)
    if (target !== undefined) {
      addEdgeInternal(draft, node.localKey, target.localKey, ctx)
      continue
    }
    // 当前代不存在的 id：建 unknownTarget 灰边（不丢弃），跨代引用只 warn 一次
    const ghost = realKeyOf(draft.generation, ref)
    if (draft.edges.some((edge) => edge.from === node.localKey && edge.to === ghost)) continue
    draft.edges.push({ from: node.localKey, to: ghost, unknownTarget: true })
    warn(draft, 'edge_cross_generation', ctx, `${node.localKey} → ${ghost}`)
  }
}

function applyRemoveBlockedBy(draft: Draft, node: TodoNode, refs: number[] | undefined): void {
  for (const ref of refs ?? []) {
    const target = findById(draft, ref)
    const to = target === undefined ? realKeyOf(draft.generation, ref) : target.localKey
    // 边不存在 → 静默 no-op（A42 §2.2 规则表）
    removeEdgeInternal(draft, node.localKey, to)
  }
}

function applyDelete(draft: Draft, call: TodoCall, ctx: CallCtx): void {
  const id = call.id
  if (id === undefined) {
    warn(draft, 'unknown_id', ctx, 'delete 缺少 id')
    return
  }
  const node = findById(draft, id)
  if (node === undefined) {
    warn(draft, 'unknown_id', ctx, `#${id}`)
    return
  }
  if (node.status === 'deleted') {
    warn(draft, 'deleted_update', ctx, `#${id}`)
    return
  }
  // delete{id} 与 update{id,status:'deleted'} 等价（A42 §2.4）
  tombstone(draft, node)
}

/** 墓碑：状态置 deleted，节点与边保留（不物理删除） */
function tombstone(draft: Draft, node: TodoNode): void {
  const next = replaceNode(draft, node, { status: 'deleted', lastSeq: draft.callSeq })
  draft.nodes = draft.nodes.filter((entry) => entry.localKey !== next.localKey)
  if (!draft.deleted.some((entry) => entry.localKey === next.localKey)) draft.deleted.push(next)
}

function applyGet(draft: Draft, call: TodoCall, ctx: CallCtx): void {
  if (call.id === undefined) return
  if (findById(draft, call.id) === undefined) {
    // 只读诊断，不上板（A42 §2.4）
    warn(draft, 'get_unknown_id', ctx, `#${call.id}`)
  }
}

function applyClear(draft: Draft): void {
  // 硬清空 + generation++（A42 §2.4）
  draft.generation += 1
  draft.nodes = []
  draft.deleted = []
  draft.edges = []
  draft.seq = 1
  draft.syn = 1
}

/* ------------------------------------------------------------------ *
 * id 校正（A42 §2.3）
 * ------------------------------------------------------------------ */

interface CreatedMatch {
  id: number
  subject: string
  status: string
}

function createdHints(
  draft: Draft,
  output: string,
  items: readonly TodoTaskCall[],
  ctx: CallCtx
): Array<number | undefined> {
  const hints: Array<number | undefined> = items.map(() => undefined)
  if (items.length === 0) return hints
  const matches: CreatedMatch[] = []
  for (const line of output.split('\n')) {
    const match = CREATED_LINE.exec(line)
    if (match === null) continue
    const id = Number(match[1])
    const status = match[3] ?? ''
    if (!Number.isFinite(id) || !TODO_STATUS_SET.has(status)) continue
    matches.push({ id, subject: match[2] ?? '', status })
  }
  if (items.some((item) => item.subject.includes('\n'))) {
    // subject 含换行：整批跳过校正，全走合成键（后续可 rebind）
    warn(draft, 'hint_subject_multiline', ctx)
    return hints
  }
  const limit = Math.min(matches.length, items.length)
  let mapped = 0
  for (let index = 0; index < limit; index += 1) {
    const match = matches[index]
    const item = items[index]
    if (match === undefined || item === undefined) break
    if (norm(match.subject) !== norm(item.subject)) {
      // 行序已错位：首个校验失败即停止映射
      warn(draft, 'hint_subject_mismatch', ctx, `#${index + 1}`)
      break
    }
    const status = normalizeTodoStatus(item.status) ?? 'pending'
    if (match.status !== status) {
      // args 是结构化事实，状态冲突以 args 为准
      warn(draft, 'status_mismatch', ctx, `#${match.id}`)
    }
    hints[index] = match.id
    mapped += 1
  }
  if (matches.length > items.length) warn(draft, 'hint_extra', ctx)
  if (mapped === 0) warn(draft, 'hint_unavailable', ctx)
  else if (mapped < items.length) warn(draft, 'hint_partial', ctx)
  return hints
}

/* ------------------------------------------------------------------ *
 * 收尾：快照 / 计数 / 警告去重
 * ------------------------------------------------------------------ */

function toBoard(draft: Draft, truncated: boolean): TodoBoard {
  const edges: TodoEdge[] = []
  const seenEdges = new Set<string>()
  for (const edge of draft.edges) {
    const key = [edge.from, edge.to].join('|')
    if (seenEdges.has(key)) continue
    seenEdges.add(key)
    edges.push(edge)
  }
  const snapshot = (node: TodoNode): TodoNode => ({
    ...node,
    blockedBy: edges.filter((edge) => edge.from === node.localKey).map((edge) => edge.to)
  })
  const nodes = [...draft.nodes].sort((a, b) => a.seq - b.seq).map(snapshot)
  const deleted = [...draft.deleted].sort((a, b) => a.seq - b.seq).map(snapshot)

  const inProgressNodes = nodes.filter((node) => node.status === 'in_progress')
  const counted = nodes.filter((node) => node.placeholder !== true)
  const warnings = [...dedupeWarnings(draft.warnings)]
  if (inProgressNodes.length > 1) {
    warnings.push({ kind: 'multiple_active', detail: `${inProgressNodes.length}` })
  }
  if (hasCycle(edges)) warnings.push({ kind: 'cycle', detail: 'graph' })

  const completed = nodes.filter(
    (node) => node.status === 'completed' && node.placeholder !== true
  ).length
  return {
    generation: draft.generation,
    nodes,
    deleted,
    edges,
    active: inProgressNodes[inProgressNodes.length - 1],
    counts: {
      total: nodes.length,
      completed,
      inProgress: inProgressNodes.length,
      pending: nodes.filter((node) => node.status === 'pending').length,
      deleted: deleted.length
    },
    warnings: dedupeWarnings(warnings),
    complete:
      !truncated && counted.length > 0 && counted.every((node) => node.status === 'completed'),
    truncated
  }
}

function dedupeWarnings(warnings: readonly TodoWarning[]): TodoWarning[] {
  const seen = new Set<string>()
  const unique: TodoWarning[] = []
  for (const warning of warnings) {
    const key = [warning.kind, warning.toolCallId ?? '', warning.detail ?? ''].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(warning)
  }
  return unique
}

/* ------------------------------------------------------------------ *
 * 查询（公开）
 * ------------------------------------------------------------------ */

/** 单边增量：重复边静默幂等；闭合成环的边丢弃并警告 */
export function addEdge(board: TodoBoard, from: LocalKey, to: LocalKey): TodoBoard {
  const draft = draftFrom(board)
  draft.callSeq += 1
  addEdgeInternal(draft, from, to, { toolCallId: '' })
  return toBoard(draft, board.truncated)
}

/** 单边移除：不存在则静默 no-op */
export function removeEdge(board: TodoBoard, from: LocalKey, to: LocalKey): TodoBoard {
  const draft = draftFrom(board)
  draft.callSeq += 1
  removeEdgeInternal(draft, from, to)
  return toBoard(draft, board.truncated)
}

/** 是否被阻塞：存在指向「未完成 / 未加载 / 目标缺失」的边 */
export function isBlocked(node: TodoNode, board: TodoBoard): boolean {
  const all = [...board.nodes, ...board.deleted]
  return board.edges.some((edge) => {
    if (edge.from !== node.localKey) return false
    if (edge.unknownTarget === true) return true
    const target = all.find((entry) => entry.localKey === edge.to)
    return target === undefined || (target.status !== 'completed' && target.status !== 'deleted')
  })
}

export function progressOf(board: TodoBoard): { done: number; total: number; percent: number } {
  const done = board.counts.completed
  const total = board.counts.total
  const percent = total === 0 ? 0 : Math.max(0, Math.min(100, Math.round((done / total) * 100)))
  return { done, total, percent }
}
