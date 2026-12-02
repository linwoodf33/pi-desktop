# pi-desktop 任务清单（todo）呈现方案 · A42 合并终版

> 阅读约定：**【读代码确认】**＝本机仓库/安装包内已核实的行号；**【需验证】**＝依赖 pi 实际工具契约、当前仓库无法自证的推断。

**本版变更摘要**

1. 本文 = A42 初稿（§0–§9 结构）+ 契约核实增量修订的**合并版**，只合并不改技术决策。
2. 契约核实**已完成**（pi 1.6.1 本机实测），原【需验证】3 项关闭，仅留 V1（`details`）不阻塞。
3. 布局统一为初版**推荐方案 D：`<Composer>` 上方常驻可折叠任务坞 `TodoDock`**；修订稿 §0 摘要中「会话内聚合 `TodoCard`/`features/chat/TodoCard.tsx`」为**摘要笔误，已废弃**。
4. 数据层命名统一为修订版：`lib/todo.ts` + `TodoBoard/TodoNode/TodoEdge/localKey/generation`。
5. 单测合并去重后为 **T1–T34（~360 行）**，§8 规模 3.75 人日。

---

## §0 结论摘要

> **布局已改判为 A42-R「右栏上下分段」**（产物在上 / 任务清单在下，2026-12-02）：本文 §3（方案对比）、§4（DOM/组件/契约）、§6（交互）、§7.3（E2E）中的 **D2 形态（Composer 上方 28px 折叠条 + 向上浮层）已被替换**，以 `docs/A42-right-dock.md` 为准；**§2 数据层、§5 视觉、§7.1 单测 T1–T34、§9 契约核实原样沿用**。下文正文不重写，保留为决策历史（读「布局」一行时请以本行为准）。

| 决策         | 结论                                                                                                                                                                                                                           | 依据                                                                                                                                              |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 数据层       | 新建**纯函数模块** `src/renderer/lib/todo.ts`：按 `toolCallId` 顺序回放 `todo` 调用，折叠成 `TodoBoard`（节点/边/`generation`）；组件层 `useMemo` 调用，**不改 reducer、不加 IPC、不加持久化**。结构化事实**只来自 args 回放** | 【读代码确认】工具卡片按消息顺序保存 `argsText`（`reducer.ts:21-38`、`248-300`、`371-452`）；`ToolItem` 不落盘不过 IPC（`sessionStore.ts:22-40`） |
| 布局         | **D：`.pane__scroll` 之外、`<Composer>` 之前的常驻可折叠「任务坞 `TodoDock`」**；无 todo 返回 `null`（零占位）；折叠态单行 `N/M + 当前 activeForm`；展开态 `max-height: min(30vh,260px)`                                       | 插入点在滚动容器外（`Conversation.tsx:167-235`），与虚拟滚动、artifacts 折叠、三栏网格正交                                                        |
| 命名         | `src/renderer/features/todo/TodoDock.tsx` / `TodoSummaryBar.tsx`；hook `useTodoBoard(tools, truncated)`；**不复用** `features/tasks/`（那是会话列表，`App.tsx:274`、`TaskList.tsx:1-40`）                                      | 【读代码确认】`App.tsx:274` 的 `<TaskList>` 是左侧会话索引                                                                                        |
| testid       | `todo-dock` / `todo-dock-count` / `todo-dock-toggle` / `todo-item`（另：`todo-list`、`todo-reveal`）                                                                                                                           | 见 §4.2                                                                                                                                           |
| 视觉         | **不新增任何主题变量**，只用既有 `--accent/--ok/--warn/--text-faint/--border-strong` + `color-mix()`                                                                                                                           | 【读代码确认】`tests/unit/styles-theme-vars.test.ts:100-112` 要求每个变量在调色板注册表；`styles.css:259/963/1228` 已有 `color-mix`（共 25 处）   |
| 测试         | `src/renderer/lib/todo.test.ts` 表驱动单测（34 例）+ Playwright E2E；**不引入 RTL**（未安装 `@testing-library/*`）                                                                                                             | 【读代码确认】`package.json` devDependencies 无 testing-library                                                                                   |
| **契约核实** | **已完成（pi 1.6.1 本机实测）**：四状态机、`Created`/`Updated`/`list` 文案、`#N`/`⛓ #n` 格式均吻合；`update` 无 `tasks[]`，依赖为 add/remove 增量                                                                              | 原文见 §9 C1–C3                                                                                                                                   |

---

## §1 背景与目标

### 1.1 现状【读代码确认】

- 外壳：`App.tsx:206` `<div className="app">` → `:207` header（品牌 + 诊断/技能/插件/模型/更新 + BridgeIndicator）→ `:273` `<main className={artifactsCollapsed ? 'layout layout--artifacts-collapsed' : 'layout'}>` → `:274` TaskList → `:291` Conversation → `:347` Artifacts → `:350` footer。
- 网格：`.layout` = `268px minmax(0,1fr) 312px`（`styles.css:132-139`），折叠时第三列 46px（`:140-143`），断点仅 1320 / 1800（`:144-162`），**无 <1100px 规则**。
- 聊天：滚动容器 `.pane__scroll`（`Conversation.tsx:167`），其后是「回到底部」按钮与 `<Composer>`（`:197-235`）。
- 工具卡片：`ToolItem` 只保留 `argsText`（20k 上限格式化 JSON）、`argsSummary`、`status/output/durationMs`（`reducer.ts:21-38`、`481-493`、`513-517`、`714-722`）；`details` 被丢弃（`reducer.ts:662-669`）。
- 无 todo 逻辑、无 localStorage / sessionStorage（全 `src/` 扫描 0 命中；唯一 TODO 在 `fs-bridge.ts:9`）。

### 1.2 目标

1. 任意时刻可见当前会话任务清单：已完成数/总数、进行中项（含 `activeForm`）、阻塞关系。
2. 历史回放、分叉、切换任务后清单与当时一致（由回放保证，不落盘）。
3. 不改 reducer 契约与性能特征，不新增 IPC，不改主题注册表。
4. 异常数据（未知 id、超长参数、环依赖、历史截断、代际切换）**显式降级**，不静默、不崩溃。

### 1.3 非目标

- 客户端不能勾选/拖拽/编辑任务（清单是 pi 的只读镜像；无 todo 写 RPC）。
- 不做跨会话聚合视图、不做通知/托盘提醒。
- 不持久化清单（§7.12 只允许偏好进 `config.json`；`docs/architecture.md:647-672`）。

---

## §2 数据层设计

### 2.1 分层选择的对比

| 方案                              | 做法                                                               | 优点                                                          | 代价                                                                                                                         | 结论            |
| --------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------- |
| A. reducer 派生 `ChatState.todos` | `reduceRecord` 的 `toolcall_end`/`tool_execution_end` 分支增量维护 | O(1)/事件；回放天然一致                                       | reducer 变「懂 todo 语义」，`ChatState` 形状变更牵动 `sessionStore`、`reducer-*.test.ts`、`reducer-perf`；`details` 仍拿不到 | 不推荐          |
| **B. 纯函数 + 组件 `useMemo`**    | `replayTodo(tools, {truncated})` 每次全量回放                      | 零契约变更；历史/实时同构；纯函数可表驱动测试；失败可整体降级 | 每次相关状态变化 O(工具数)                                                                                                   | **推荐**        |
| C. 独立 `todoStore`（zustand）    | `sessionStore.applyRecord` 里同步推                                | 组件读取便宜                                                  | 双事实来源，须与 replay/reset/fork 三处同步，易漂移                                                                          | 不推荐          |
| D. reducer 加 `rawArgs` 只给 todo | `createToolItem` 里 `toolName==='todo' ? rawArgs : undefined`      | 避开 `argsText` 20k 截断                                      | 通用层出现工具名判断；多留一份大对象引用                                                                                     | 备选（见 §2.6） |

成本可量化：`messages` 身份只在消息变更时改变，流式文本走独立 `streaming` 字段（`reducer.ts:69-83`），逐 delta 不触发重算；高频变化的是 `streamingTools`（每次 update 换新数组，`reducer.ts:262-276`）。因此加两层廉价优化：①只对 `todo` 工具条目建数组（一次 O(T) 过滤）；②过滤结果**逐项引用**与上次相同则复用上次 `TodoBoard`（`useRef` 保存 `{items, board}`）。

### 2.2 模块、类型与规则表（`src/renderer/lib/todo.ts`）

```ts
export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'
export type LocalKey = `real:${number}:${number}` | `syn:${number}:${number}`

export interface TodoNode {
  localKey: LocalKey // 稳定 React key；改键须整体迁移（见 §2.5 第 4 条）
  id?: number // 实测 id；合成节点为 undefined（仅 localKey 的 counter）
  subject: string
  description?: string
  activeForm?: string
  status: TodoStatus
  blockedBy: LocalKey[] // 已解析边端点（快照，权威在 board.edges）
  seq: number // 创建序号（展示顺序）
  lastSeq: number // 最后一次修改它的调用序号
  lastToolCallId: string
  messageKey?: string // 历史消息 key；流式期 undefined
  placeholder?: boolean // 截断孤儿 update 产生的占位节点
  aliasOf?: LocalKey // rebind 调试信息
}

export interface TodoEdge {
  from: LocalKey
  to: LocalKey
  unknownTarget?: boolean
}

export interface TodoWarning {
  kind:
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
  toolCallId?: string
  detail?: string
}

export interface TodoBoard {
  generation: number
  nodes: TodoNode[] // 不含 deleted，按 seq 升序
  deleted: TodoNode[] // 墓碑（保留节点与边）
  edges: TodoEdge[]
  active: TodoNode | undefined // 最后一条 in_progress
  counts: { total: number; completed: number; inProgress: number; pending: number; deleted: number }
  warnings: TodoWarning[]
  complete: boolean // truncated 时恒 false
  truncated: boolean
}

export function replayTodo(tools: readonly ToolItem[], opts: { truncated: boolean }): TodoBoard
export function parseTodoCall(argsText: string): TodoCall | undefined // 导出供单测
export function foldCall(board: TodoBoard, call: TodoCall, ctx: CallCtx): TodoBoard
export function addEdge(board: TodoBoard, from: LocalKey, to: LocalKey): TodoBoard
export function removeEdge(board: TodoBoard, from: LocalKey, to: LocalKey): TodoBoard
export function isBlocked(node: TodoNode, board: TodoBoard): boolean
export function progressOf(board: TodoBoard): { done: number; total: number; percent: number }
```

伪代码（≤12 行）：

```ts
const items = tools.filter((t) => t.toolName === 'todo') // 保持出现顺序
let board = emptyBoard()
for (const item of items) {
  // 单遍回放
  const call = parseTodoCall(item.argsText)
  if (!call) {
    board = warn(board, 'args_unparsable', item)
    continue
  }
  board = foldCall(board, call, ctxOf(item)) // 内部含 id 校正（§2.3）
}
return finalize(board, { truncated }) // 环检测 / multiple_active / complete / 去重警告
```

**规则表**

| action / 入参                         | 状态变更                                                               | 依赖边变更                                                                                                                                                                             | 警告码                                                                                          |
| ------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `create`（单条）                      | 追加节点，`status` 取 args（缺省 `pending`）                           | `blockedBy` 逐条 `addEdge`                                                                                                                                                             | —                                                                                               |
| `create`（`tasks[]` 批量）            | 按数组序追加；id 回填见 §2.3                                           | 同上（可引用**已存在** id，不可引用本批尚未创建的 id）                                                                                                                                 | `hint_partial` / `hint_subject_mismatch` 等                                                     |
| `update{status}`                      | 覆盖状态；`status:'deleted'` 走 §2.4 墓碑路径                          | 不动                                                                                                                                                                                   | `status_mismatch`                                                                               |
| `update{subject/activeForm/metadata}` | 覆盖字段（`null` 删除 metadata 键）                                    | 不动                                                                                                                                                                                   | —                                                                                               |
| `update{addBlockedBy}`                | 不动                                                                   | **并集增量**：按数组序 `addEdge`，已存在的边**静默幂等**（重放天然重复，不 warn）；`id === 自身` → 忽略 + `self_block`；目标在本 generation 不存在 → 建 `unknownTarget` 灰边（不丢弃） | `self_block` / `edge_cross_generation`                                                          |
| `update{removeBlockedBy}`             | 不动                                                                   | **差集增量**：只删精确匹配的 `(from,to)` 有向边；边不存在 → **静默 no-op**（仅 dev 断言）；删后重跑全图 DFS，**仍成环则保留事实并警告，不回滚**                                        | `cycle`（每次 update 至多一次）                                                                 |
| `delete{id}`                          | 等价 `update{status:'deleted'}`（§2.4）                                | 边保留（引用墓碑时灰显）                                                                                                                                                               | —                                                                                               |
| `clear`                               | 硬清空 + `generation++`（§2.4）                                        | 整板边集清空                                                                                                                                                                           | `edge_cross_generation`（后续跨代引用）                                                         |
| `get{id}`                             | 无                                                                     | 无                                                                                                                                                                                     | `get_unknown_id`（仅诊断）                                                                      |
| `list`                                | 无（不折叠；其 output 不参与解析）                                     | 无                                                                                                                                                                                     | —                                                                                               |
| 去重                                  | 同 `toolCallId` 只处理一次；首个副本 `argsText` 为空则用后到的非空副本 | —                                                                                                                                                                                      | reducer 对同一 id 反复 `upsertTool`（`reducer.ts:555-562`；`:354-363`、`:248-259` 带同一 args） |
| 未知 id 的 update                     | 丢弃，**不凭空造任务**                                                 | —                                                                                                                                                                                      | `unknown_id`                                                                                    |
| deleted 后再 update                   | 忽略，墓碑不可复活                                                     | —                                                                                                                                                                                      | `deleted_update`                                                                                |
| 未知 action                           | 忽略                                                                   | —                                                                                                                                                                                      | `unknown_action`                                                                                |
| `blockedBy` 环                        | DFS 检测，**丢弃闭合边**（保留先到的边）                               | —                                                                                                                                                                                      | `cycle`                                                                                         |
| 多个 in_progress                      | 不改数据；`active` = 最后一条；UI 只对 `active` 标 `aria-current`      | —                                                                                                                                                                                      | `multiple_active`                                                                               |
| `subject` 缺失/空                     | 跳过该条；`update` 空 `subject` 不覆盖旧值                             | —                                                                                                                                                                                      | —                                                                                               |
| 超长 `argsText`                       | 以 `…` 结尾或 `JSON.parse` 失败 → 整条跳过                             | —                                                                                                                                                                                      | `args_unparsable`（`reducer.ts:714-722` 的 20k 截断后不可安全解析）                             |

> **明确保留**：`update`/`delete`/`get` 的 output **只**用于 id 校正与状态交叉校验（`Updated #n (a → b)`）；`activeForm`/`blockedBy`/`subject` 等结构化事实**一律来自 args 回放**。

### 2.3 id 校正（逐行正则）

**旧规则**：解析 output 中的 `#N`，数量与 `tasks.length` 相同则整体覆盖。**问题**：数量一致是弱判据——subject 内含 `#12`、被截断的 output、混入的其他 `#n` 行都会造成假一致，且批量 create 无法判断行与条目的对应。

**新规则**：`Created #<id>: <subject> (<status>)` 在 pi 1.6.1 上**逐行输出**，行序严格等于 `tasks[]` 顺序（§9 C2），故用「行序 ↔ 数组序」一一映射。

```ts
const CREATED_LINE = /^Created #(\d+): (.*) \(([a-z_]+)\)\r?$/
const KNOWN_STATUS = new Set(['pending', 'in_progress', 'completed', 'deleted'])
const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
```

1. `lines = output.split('\n')`；逐行 `match(CREATED_LINE)`，**只认完整匹配**（同时含 `#id`、`):`、结尾 ` (<status>)` 且 status 在 `KNOWN_STATUS` 内）；非匹配行跳过。
2. 取前 `min(matches.length, tasks.length)` 条，按序对应 `tasks[i]`，逐条校验 `norm(match.subject) === norm(tasks[i].subject)`。
3. **首个校验失败即停止映射**（行序已错位）→ `warn('hint_subject_mismatch')`，已成功的前 k 条保留。
4. 分级：`k === tasks.length` → 全部校正（`idSource='hint'`）；`0 < k < tasks.length` → 只校正前 k 条，其余走合成键（§2.5）＋`hint_partial`；`k === 0` → 全走合成键＋`hint_unavailable`；`matches.length > tasks.length` → 多余行忽略＋`hint_extra`。
5. **status 冲突**：`match[3] !== args.status` → **以 args 为准**（args 是结构化事实），只发 `warn('status_mismatch')`。
6. 校正产物写入**当前 generation** 的映射表 `real:<g>:<n> -> localKey`；不改节点显示字段。

**边界与防御**

| 场景                                                | 行为                                                                                                                                                            |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| subject 内含 `#12`                                  | 正则要求行首 `Created #`，subject 区的 `#12` 不触发；再由第 2 步 subject 一致性兜底                                                                             |
| subject 内含换行                                    | 首行不以 ` (<status>)` 结尾 → 不匹配 → 降级 `hint_partial`；若 args 的 subject 含 `\n`，**整批跳过校正**（`hint_subject_multiline`），全走合成键，后续可 rebind |
| output 被截断（`outputTruncated` 或末行无完整后缀） | 末行不参与映射；只接受完整匹配行 → 自然退化为 partial，**不用半行推断 id**                                                                                      |
| 混入 `list` 风格行 `[pending] #1 …`                 | 不匹配 `^Created `，跳过                                                                                                                                        |
| output 为空 / args 解析失败                         | `hint_unavailable`；`argsText` 是重新序列化 JSON，`JSON.parse` 后校验形状，失败则整条 `args_unparsable` 且不产生节点变更                                        |

### 2.4 `get` / `delete` / `clear`

**`delete{id}` 与 `update{id, status:'deleted'}` 等价** — 两者汇入同一 `tombstone(localKey)`：状态置 `deleted`、保留节点与全部边（其他任务的 `⛓` 引用墓碑 id 时灰显 + tooltip「任务已删除」）、默认折叠进「已删除 n 条」。**不物理删除**：否则后续 `addBlockedBy` 的引用变悬空，且丢失可解释性。

**`get{id}`** — 只读，零影响：不折叠、不改状态、不参与 id 校正（其 output 文案在设计上**不被依赖**，无需核实）。id 尚不可解析时仅记 `get_unknown_id` 供诊断，不上板。

**`clear`** — 取舍：**硬清空 + `generation++`**，而非「全部置 deleted」。

- 理由 1：`clear` 后 `list` 实测返回 `No tasks`（§9 C2），UI 职责是镜像工具真实状态；软清空会出现「UI 显示 n 条已删除、工具侧一条都没有」。
- 理由 2：`clear` 后新建是否复用 `#1` **尚未证实**；软清空在复用场景下会产生同 id 两条记录的事实冲突。
- 理由 3：硬清空使「板 = 当前 generation 的任务集」成为不变式，`⛓` 解析只需在当前代内查表。

**不依赖 id 连续性的防御（核心不变式）**

1. `localKey` 双命名空间：`real:<generation>:<n>` / `syn:<generation>:<counter>`；`clear` 只做 `generation++`，**从不复用旧键**。
2. id 解析作用域限定当前 generation：`resolve(n)` 先查 `real:<g>:n`，再查当前代未绑定的合成节点，**永不回退旧 generation**。
3. 跨代引用无法从 args 辨别，故 `blockedBy` 优先级为：**当前代实测 id > 当前代合成键 > unknownTarget 占位**；落占位时 `edge_cross_generation`（同 `(from,to)` 去重，只 warn 一次）。
4. 因此 `clear` 后 id 从 1 重开、从 4 续号、或不连续跳号，**三种情况代码路径完全相同**，无需探测。

### 2.5 会话/历史恢复与截断

- `ChatState` 按 `taskId` 分桶（`sessionStore.ts:22-40`），`TodoDock` 只读当前任务 `chat` → **切任务、分叉、重启后回放自动一致**，无需持久化。
- 历史回放截断时（`truncated[taskId]`，`Conversation.tsx:154-158`），早期 `create` 缺失 → 后续 `update` 变孤儿。设计上透传给坞：`<TodoDock truncated={historyTruncated} />`，显示「历史被截断，清单可能不完整」，且 `board.complete` 恒 `false`。
- 截断 + `outputTruncated` 同时成立时，只做 id 校正（仍受 §2.3 完整行约束），不做任何基于数量的推断。

**4）合成键与实测 id 撞车** — 旧设计用「按出现顺序递增的合成序号」，当截断窗口内出现实测 `#5` 且恰有第 5 个合成节点时会误配到同一槽位。修订：

- **命名空间物理隔离**：合成键恒为 `syn:<g>:<counter>`，实测 id 恒为 `real:<g>:<n>`，永不同键，冲突在类型层面不可能发生；**禁止裸数字 `id` 作 Map 键**。
- **优先级**：实测 id 永远优先；仅在实测解析失败（历史里没有对应 `Created` 行）时才落 `syn` 键。若某 `syn` 键后来获得实测 id（补加载更早历史，或 output 校正在后续批次成功），执行**一次性 rebind**：节点整体迁移到 `real` 键（subject/status/边全部带走，边端点同步改写），记 `hint_rebind`，保留 `aliasOf` 供调试。
- **不误配**：`update #5` 在既无 `real:g:5` 也无 `syn` 绑定时，创建占位 `real:g:5`（`subject='#5（历史未加载）'`、`placeholder: true`），不投到最近合成节点；占位节点 UI 灰显，且**不参与「全部完成」判定**。
- **显式标记**：`truncated === true` 时板顶固定显示「已加载部分历史」条。

### 2.6 关于 `rawArgs` 的取舍

| 方案                          | 优点               | 缺点                                                                                 | 建议                                                              |
| ----------------------------- | ------------------ | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| 从 `argsText` 反解析          | 零改动、零额外内存 | >20k 字符（≈数百条任务）时整条降级                                                   | **v1 采用**                                                       |
| `ToolItem.rawArgs`（仅 todo） | 永不截断           | 通用 reducer 出现工具名判断；多留一份引用；`ToolItem` 形状变更需回归 `reducer-tools` | 实测出现「任务数 >200」再上，改动点仅 `reducer.ts:481-493` + 类型 |

> 序列化/回放影响：`ToolItem` **不落盘、不过 IPC**（`sessionStore.ts:22-40`）；回放仍从 JSONL 的 `toolCall.arguments` 重新生成 `argsText`（`reducer.ts:600-610`）。另见 §9 V1：`details` 若携带结构化快照，只需替换 `parseTodoCall()` 一处。

---

## §3 布局方案对比

### A. 右侧 artifacts 栏加「产物 / 任务」分段

```
┌──────────┬───────────────────────┬──────────────┐
│ 会话列表  │ 对话                   │ 产物 │ 任务   │
│          │                       │ ──────────── │
│          │                       │ 3/8 已完成    │
│          │                       │ ● 设计数据层  │
└──────────┴───────────────────────┴──────────────┘
```

| 维度     | 评估                                                                                           |
| -------- | ---------------------------------------------------------------------------------------------- |
| 视觉结构 | 复用 `pane--artifacts` 与 `.pane__header`（`styles.css:178-213`），改动最小                    |
| 占位     | 无 todo 时该标签空态；但「产物」被挤走一个点击                                                 |
| 折叠     | 复用 `artifactStore.collapsed`（`artifactStore.ts:22-31`），折叠后只剩 46px rail，两栏都看不到 |
| 窄窗     | 右栏 268px（1320 断点），subject 截断严重                                                      |
| 影响     | **任务与产物互相遮挡**；两者更新节奏不同（产物只在 settled 扫描，todo 每轮变）                 |
| 复杂度   | 低（Tab 状态 + 条件渲染，约 120 行）                                                           |

### B. 聊天流内联「任务清单卡片」

```
第 7 轮 ──────────────────────────
  todo  create   ✓ 12ms
  ┌ 任务清单 3/8 ─────────────┐
  │ ● 设计数据层               │
  │ ○ 编写 TodoDock            │
  └───────────────────────────┘
  todo  update #2 → in_progress ✓
  ┌ 任务清单 3/8 ─────────────┐   ← 第 N 份快照
```

| 维度     | 评估                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 视觉结构 | 在 `TimelineTurnView` 的 `ToolCard` 旁渲染（`Timeline.tsx:232-234`）                                                                                 |
| 优点     | 时间线证据完整，滚动即历史                                                                                                                           |
| 缺点     | 每次 todo 调用一张全量快照 → **N 次调用 N 份清单**；虚拟滚动只挂载窗口内轮次（`Timeline.tsx:117-150`），最新一份可能不在 DOM；派生结果被复制到多张卡 |
| 折中     | 只保留最后一张，历史位置降级为一行摘要；但用户上滚看不到当前进度                                                                                     |
| 复杂度   | 中（约 180 行）                                                                                                                                      |

### C. 顶部/底部长驻进度条（header N/M + 浮层）

| 维度     | 评估                                                                                                                                          |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 视觉结构 | `app__bar` 加 `任务 3/8` 按钮（`App.tsx:207-265`）                                                                                            |
| 致命问题 | header 是**应用级**不是会话级：切任务要重算；已有 7 个动作 + 徽标 + 版本号，再加必拥挤；浮层与 modal/`ApprovalHost` 层级交叉（`App.tsx:271`） |
| 复杂度   | 中（浮层 + 焦点陷阱 ~150 行）                                                                                                                 |

### D. Composer 上方常驻「任务坞」（推荐）

```
┌───────────────────────────────────────────────┐
│ header：标题 / 模型 / token                    │
├───────────────────────────────────────────────┤
│ .pane__scroll  （Timeline，虚拟滚动）          │
│                                               │
├───────────────────────────────────────────────┤
│ ▸ 任务 3/8 · 正在「编写 TodoDock」  [收起]     │  ← 折叠态：28px 单行
│ ┌───────────────────────────────────────────┐ │
│ │ 1 设计数据层            ✓ 已完成           │ │  ← 展开态：max-height 30vh
│ │ 2 编写 TodoDock        ● 进行中 / 编写中…  │ │
│ │ 3 单测                 ○ 等待 #2           │ │
│ │ 4 视觉走查             ○ 待开始            │ │
│ └───────────────────────────────────────────┘ │
├───────────────────────────────────────────────┤
│ Composer                                      │
└───────────────────────────────────────────────┘
```

| 维度              | 评估                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 位置              | `Conversation.tsx:194-210` 之间（`</div>` 滚动区之后、`<Composer>` 之前）                                                                               |
| 优点              | 在滚动容器外 → 永远可见、不干扰虚拟滚动的测量与锚点（`use-virtual-timeline.ts:30-60`）；不抢 artifacts 空间；天然按会话作用域；窄窗只压缩高度不压缩宽度 |
| 占位              | **无 todo 时返回 `null`**；有 todo 首次自动展开，用户收起后尊重用户                                                                                     |
| 折叠持久化        | **不持久化**（无 localStorage，且 §7.12 只允许偏好进 `config.json`）。组件内 `useState`，切任务/重启回到「自动展开」                                    |
| 窄窗              | `@media (max-width: 1100px) { .todo-dock__list { max-height: 22vh } }`；最小断点 1320（`styles.css:144`），1100 时中栏约 596px 仍够一行标题             |
| 键盘              | DOM 顺序在时间线与输入框之间，Tab 自然到达；折叠按钮 `aria-expanded` + `aria-controls`                                                                  |
| 与 artifacts 折叠 | 完全正交：`.layout--artifacts-collapsed` 只改第三列（`styles.css:140-143`）                                                                             |
| 复杂度            | 低-中（约 3 个文件 + 90 行 CSS）                                                                                                                        |

**推荐 D**，并把 B 的「定位证据」以**跳转**形式补回（点任务行「定位」→ 滚到对应 `ToolCard`），既保留可追溯性，又不复制 N 份快照。

---

## §4 推荐的最终布局（DOM / 组件 / 契约）

### 4.1 文件划分

```
src/renderer/lib/todo.ts                    纯函数（新增，~300 行）
src/renderer/lib/todo.test.ts               单测（新增，~360 行 / 34 例）
src/renderer/lib/use-todo-board.ts          useMemo + 引用复用的薄 hook（新增 ~45 行）
src/renderer/features/todo/TodoDock.tsx     坞容器 + 展开态列表（新增 ~150 行）
src/renderer/features/todo/TodoSummaryBar.tsx  折叠态单行（新增 ~60 行）
src/renderer/features/todo/TodoRow.tsx      单条（可选，先内联在 Dock 里）
src/renderer/app/styles.css                 +90 行 .todo-dock__*
src/renderer/features/chat/Conversation.tsx +1 prop +1 个节点（约 12 行）
```

> 不放进 `features/tasks/`：该目录已是「会话任务列表」（`App.tsx:274`、`TaskList.tsx`），同名概念会长期混淆。

### 4.2 DOM 与类名（BEM）

```tsx
<section className="todo-dock" data-testid="todo-dock" data-expanded={expanded}>
  <button
    className="todo-dock__head"
    aria-expanded={expanded}
    aria-controls="todo-dock-list"
    data-testid="todo-dock-toggle"
  >
    <span className="todo-dock__count" data-testid="todo-dock-count">
      任务 3/8
    </span>
    <span className="todo-dock__active">正在「编写 TodoDock」</span>
    <span className="todo-dock__caret" aria-hidden="true">
      {expanded ? '▾' : '▸'}
    </span>
  </button>
  {expanded ? (
    <>
      <div
        className="todo-dock__progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={8}
        aria-valuenow={3}
        aria-label="任务完成进度"
      >
        <span className="todo-dock__progress-fill" style={{ width: '37.5%' }} />
      </div>
      <ul className="todo-dock__list" id="todo-dock-list" role="list" data-testid="todo-list">
        <li
          className="todo-item todo-item--in_progress"
          role="listitem"
          aria-current="step"
          data-testid="todo-item"
          data-status="in_progress"
          data-local-key={node.localKey}
        >
          <span className="todo-item__glyph" aria-hidden="true">
            ●
          </span>
          <span className="todo-item__id">#{node.id ?? '?'}</span>
          <span className="todo-item__subject" title={node.description ?? node.subject}>
            {node.subject}
          </span>
          <span className="todo-item__meta">{statusLabel(node)}</span>
          <button className="todo-item__reveal" data-testid="todo-reveal">
            定位
          </button>
        </li>
      </ul>
    </>
  ) : null}
</section>
```

折叠态由同一组件返回 `TodoSummaryBar`（不额外包 div，避免高度抖动），或直接条件渲染上面的 `__head`。

### 4.3 props / selector 契约

```ts
export interface TodoDockProps {
  tools: readonly ToolItem[] // messages 依次 flatMap(m => m.tools ?? [])，再接 streamingTools
  truncated: boolean // 历史回放被截断 → 「清单可能不完整」，complete 恒 false
  onReveal?: (toolCallId: string, messageKey: string) => void // A42-b 的定位跳转
}
```

`Conversation` 只加一行：`<TodoDock tools={flattenTodoTools(chat)} truncated={historyTruncated} onReveal={reveal} />`；`flattenTodoTools` 由 `lib/todo.ts` 导出（顺序：`messages` 依次，再接 `streamingTools`，与 `reducer.ts:560` 追加语义一致）。

`useTodoBoard(tools, truncated)` 内部：`useMemo` 按 `tools` 身份 + 逐项引用比较，命中则返回上次 `TodoBoard`（保证流式期间不抖动）。hook 入参固定为 `tools: readonly ToolItem[]` + `truncated: boolean`，无其他来源。

---

## §5 视觉与信息层级

### 5.1 每行字段（密度优先）

| 字段          | 展示                                                                      | 理由                                                   |
| ------------- | ------------------------------------------------------------------------- | ------------------------------------------------------ |
| 序号/`id`     | `#2` 等宽小字，`--text-faint`；合成节点显示 `#?`                          | 与 `blockedBy`、pi 的 update 语义对齐；不伪装成已知 id |
| `subject`     | 单行 12px，超出省略 + `title` 全文                                        | 清单主要在「扫一眼」                                   |
| 状态          | 字形 + 中文短标签（`已完成/进行中/待开始/已移除`）+ 颜色                  | 不只靠颜色（色盲 + 主题差异）                          |
| `activeForm`  | **仅进行中行**第二行 11px `--text-dim`「正在：编写 TodoDock」；折叠条也用 | pi 给出的「现在在做什么」，信息量最高                  |
| `blockedBy`   | `⛓ 等待 #2` 徽标（`--warn`）；依赖已删除 → `依赖已删除`                   | 阻塞是本需求的核心增量信息                             |
| `placeholder` | 整行 40% 透明度 + `#5（历史未加载）`                                      | 截断事实必须可见                                       |
| `description` | **不直接展示**，只进 `title`                                              | 避免行高不稳定                                         |
| 耗时          | **不展示**                                                                | 工具耗时属于 `ToolCard`（`ToolCard.tsx:44-48`）        |

密度：行高 24px（12px/1.5 + 2px padding），展开态 `max-height: min(30vh, 260px)` + `overflow-y:auto`，约 8–10 行/屏；折叠态 28px。超过 200 条只渲染前 200 条并在底部显示 `仅显示前 200/1000`（与 artifacts 文案习惯一致，`Artifacts.tsx:150-160`）。

### 5.2 色板落地（**不新增变量**）

| 状态              | 圆点/字形                  | 文本                                                 | 行装饰                                                                                           |
| ----------------- | -------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `pending`         | `○` `var(--border-strong)` | `var(--text)`                                        | 无                                                                                               |
| `in_progress`     | `●` `var(--accent)`        | `var(--text)` + 11px `var(--text-dim)` 的 activeForm | `border-left: 2px solid var(--accent)`；背景 `color-mix(in srgb, var(--accent) 8%, transparent)` |
| `completed`       | `✓` `var(--ok)`            | `var(--text-faint)` + `line-through`                 | 无                                                                                               |
| `deleted`         | `⊘` `var(--text-faint)`    | 默认不渲染，仅坞脚「已移除 N」                       | —                                                                                                |
| `blocked`（正交） | 徽标 `⛓ #n`                | `var(--warn)`                                        | `background: color-mix(in srgb, var(--warn) 12%, transparent)`                                   |
| `placeholder`     | `?` `var(--text-faint)`    | 40% 不透明                                           | 虚线左边框                                                                                       |

**为什么一个变量都不加**：`styles-theme-vars.test.ts:100-112` 会把样式里任何 `var(--x)` 与调色板 key 对照；新增 `--todo-*` 必须同步 `ThemePalette`（`theme.ts:73-103`）+ 9 套主题 + WCAG 断言（`theme.test.ts`、§12 `docs/architecture.md:873-903`），收益只是换个色相。`color-mix` 已有 25 处先例（`styles.css:259/963/1228/1996`），不含字面量颜色，可通过守卫。

### 5.3 长文本 / 完成态

- `subject`：`nowrap + ellipsis`，`title = subject + (description ?? '')`；`activeForm` 同理。
- 完成态**不删除、不置底**：保持创建顺序，避免流式期间行位置跳动（也会让 `aria-current` 频繁迁移）。
- 已删除项不进主列表，只在折叠条/脚注给 `已移除 N`（v1 不展开墓碑）。

---

## §6 交互

| 问题                | 决策                                                                                                                                                                                                                                            | 说明                                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 点击跳转到工具调用  | **A42-b 提供**：行右侧「定位」→ `onReveal(toolCallId, messageKey)` → `Conversation` 用 `groupTimeline(messages)` 找轮次下标 → `timelineControls.scrollToTurn(index)`（`use-virtual-timeline.ts:35-41`）→ 挂载后 `[data-tool-call-id]` 高亮 1.2s | 需给 `ToolCard` 根节点加 `data-tool-call-id`；流式期 `messageKey` 为空 → 禁用 + `title="消息尚未落定"`          |
| 点击整行            | **不跳转**（一任务对应多次调用，语义不唯一）                                                                                                                                                                                                    | 只保留显式「定位」                                                                                              |
| 折叠已完成组        | 提供：列表底部 `已完成 (5) ▸` 分组开关，默认展开                                                                                                                                                                                                | 折叠单组比全量过滤更少状态                                                                                      |
| 过滤（全部/未完成） | **v1 不做**                                                                                                                                                                                                                                     | 折叠组已覆盖诉求；两套过滤叠加易让人以为数据丢了                                                                |
| 拖拽排序            | **明确非目标**                                                                                                                                                                                                                                  | `seq` 是权威顺序；无写 RPC，重排 = 说谎，且破坏「回放一致」验收                                                 |
| 勾选完成            | **非目标**，`role` 不用 `checkbox`/`aria-checked`                                                                                                                                                                                               | 假可勾选会造成「点了没生效」的缺陷报告                                                                          |
| 墓碑/占位           | 灰显，不可切换状态；`truncated` 时板顶常驻提示条                                                                                                                                                                                                | 展示层不改写事实                                                                                                |
| 无障碍              | 容器 `role="list"`，行 `role="listitem"`；进行中 `aria-current="step"`；折叠按钮 `aria-expanded`/`aria-controls`；进度 `role="progressbar"` + `aria-valuenow`                                                                                   | 列表上**不加** `aria-live`（流式刷屏）；只给折叠条的 `N/M + activeForm` 加 `aria-live="polite"`，文本不变不触发 |
| 虚拟化              | **不接入** `use-virtual-timeline`                                                                                                                                                                                                               | 坞在滚动容器外，坐标空间不同；行数上限 200 + 30vh，DOM 成本可忽略                                               |
| 键盘                | Tab：折叠按钮 → （展开时）各行定位按钮 → Composer；`Esc` 不拦截                                                                                                                                                                                 | 避免与 Composer/弹层冲突                                                                                        |

---

## §7 测试矩阵与验收标准

### 7.1 单测（`src/renderer/lib/todo.test.ts`，vitest，表驱动，34 例 / ~360 行）

| ID  | 场景                                                                    | 期望                                                                                       |
| --- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| T1  | `create` 3 条                                                           | 3 节点，id 1..3，`pending`，顺序=数组顺序                                                  |
| T2  | 同 `toolCallId` 的 `toolcall_end` + `tool_execution_start` 双份         | 只应用一次（幂等）                                                                         |
| T3  | `create` → `update{id:2,status:'in_progress',activeForm}`               | `active.id===2`，`activeForm` 保留，计数 0/3                                               |
| T4  | `update{id:99}`                                                         | 不改状态，`warnings` 含 `unknown_id`                                                       |
| T5  | `create` → `update{status:'deleted'}` → 再 `update{status:'completed'}` | 仍在 `deleted` + `deleted_update`                                                          |
| T6  | 两次不同 `toolCallId` 的相同 `create`                                   | 6 条（忠实回放，不猜「重试」）                                                             |
| T7  | 环（1←2←3←1）                                                           | 无死循环，边数 = 2，`cycle`，结果确定                                                      |
| T8  | `argsText` 以 `…` 结尾 / 非 JSON                                        | `args_unparsable`，其余调用照常                                                            |
| T9  | `action:'reorder'`（未知）                                              | 状态不变 + `unknown_action`                                                                |
| T10 | `clear` → `create`                                                      | 旧节点不进墓碑而是整板清空、`generation+1`，新节点键 `real:<g+1>:*`                        |
| T11 | 两条 `in_progress`                                                      | 数据保留两条，`active` = 最后一条 + `multiple_active`                                      |
| T12 | `output` 三行完整匹配                                                   | 全部校正为实测 id，后续 `update{id:8}` 命中                                                |
| T13 | `output` 行数与 subject 不一致                                          | `hint_subject_mismatch`，前 k 条保留，其余走合成键                                         |
| T14 | `subject` 为空 / `blockedBy` 指向已删除                                 | 跳过空条；徽标「依赖已删除」                                                               |
| T15 | 5000 个 ToolItem / 100 条任务                                           | `replayTodo` < 50ms（参考 `reducer-perf.test.ts` 写法）                                    |
| T16 | `styles.css` 守卫                                                       | 现有 `styles-theme-vars.test.ts` 自动覆盖新类（无需改主题）                                |
| T17 | `addBlockedBy` 并集增量，重复边重放                                     | 边只存一份，**静默幂等**（无 warning）                                                     |
| T18 | `addBlockedBy` 含自身 id                                                | 忽略该边 + `self_block`                                                                    |
| T19 | `addBlockedBy` 指向当前代不存在的 id                                    | 建 `unknownTarget` 灰边（不丢弃），URL 无崩溃                                              |
| T20 | `removeBlockedBy` 删不存在的边                                          | 静默 no-op（仅 dev 断言触发）                                                              |
| T21 | `removeBlockedBy` 后仍成环                                              | 保留事实边 + `cycle`，不回滚删除                                                           |
| T22 | `get{id}`                                                               | 零变更（state 深比较相等），无 node/edge 增删                                              |
| T23 | `delete{id}` vs `update{status:'deleted'}`                              | 两条路径产出**完全相同**的 board 快照                                                      |
| T24 | `clear`（含墓碑在场）                                                   | nodes/deleted/edges 全空，`generation+1`，与 `list`=`No tasks` 一致                        |
| T25 | `clear` 后 `create` 复用 `#1`                                           | 与「续号 4」路径同一分支，`real:<g+1>:1` 不与 `real:<g>:1` 冲突                            |
| T26 | 截断场景：孤儿 `update #5`                                              | 建 `real:g:5` 占位（`placeholder:true`），灰显且不计入 `counts.completed/total` 判定的完成 |
| T27 | 截断窗口同时有实测 `#5` 与第 5 个合成节点                               | 键名 `real:g:5` vs `syn:g:5` 物理隔离，**零误配**                                          |
| T28 | 后续批次补到 `#5` 的 `Created` 行                                       | 一次性 rebind：`syn`→`real`，边端点改写，记 `hint_rebind`，`aliasOf` 保留                  |
| T29 | 正则边界：subject 含 `#12`                                              | 不误匹配（行首锚定），subject 一致性兜底通过                                               |
| T30 | 正则边界：output 末行被截断（无 ` (<status>)`）                         | 只映射完整行 → `hint_partial`                                                              |
| T31 | 正则边界：subject 含换行                                                | 整批跳过校正 + `hint_subject_multiline`，全走合成键                                        |
| T32 | `create.tasks[]` 内 `blockedBy` 引用本批尚未创建的 id                   | 按规则不建边（仅可引用已存在 id），无幽灵边                                                |
| T33 | `update` 携带 `tasks[]`（契约收敛）                                     | 忽略未知字段，零节点变更（实测无此入参）                                                   |
| T34 | `Created #2: X (completed)` 但 args 为 `pending`                        | 以 args 为准 + `status_mismatch`，id 仍校正                                                |

> 用例分布（相对初版 T1–T16 新增 18 例）：增量边 T17–T21（5）、`get/delete/clear` T22–T25（4）、截断撞车/rebind T26–T28（3）、正则边界 T29–T31（3）、契约收敛 T32–T34（3）。修订稿记「+13 例」是以 21 例基线计；合并后以初版 16 例为基线，故 16+18=34。

### 7.2 组件测试

> **本项目没有 RTL**（`package.json` devDependencies 无 `@testing-library/*`），不为这一个面板引入新栈。组件正确性由 7.1（数据）+ 7.3（渲染）双层覆盖；`TodoDock` 内部不含分支逻辑（只做映射）。

### 7.3 E2E（`tests/e2e/todo-dock.e2e.test.ts`，Playwright + Electron，复用 `tests/integration/fixtures/mock-pi.mjs` 增加 todo 脚本）

契约已定，断言改为**固定文案**（不再用探针式宽松匹配）。

| ID  | 场景                                              | 断言                                                                                                                          |
| --- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| ET1 | mock 依次发 `create(3)` → `update(2,in_progress)` | `todo-dock` 出现；`todo-dock-count` 文本 `任务 1/3`；`data-status="in_progress"` 行有 `aria-current="step"`；`todo-item` 数 3 |
| ET2 | 无 todo 的会话                                    | `todo-dock` 不存在（零占位）                                                                                                  |
| ET3 | 点折叠                                            | `data-expanded="false"`、列表消失、`aria-expanded="false"`；再点恢复                                                          |
| ET4 | 历史会话（含 todo）重开 + 切任务往返              | 计数与行状态与首次一致；不串数据                                                                                              |
| ET5 | 100 条任务                                        | 列表 `max-height` 生效、无横向溢出；`data-mounted-turns` 不受影响（虚拟滚动未被扰动）                                         |
| ET6 | 点「定位」                                        | 对应 `[data-tool-call-id]` 进入视口并有高亮类                                                                                 |
| ET7 | `list` 快照（create→update→list）                 | `list` output 原文与坞内行序/状态一致（`[in_progress] #2 … ⛓ #1`）                                                            |

### 7.4 验收标准（编号沿用 A42）

1. **A42-正确性**：任何时刻清单 = 该会话所有 `todo` 调用按序回放的结果；`N/M` 与逐行状态一致；历史回放/分叉/重启一致（不落盘）；`get/delete/clear` 不引入偏离。
2. **A42-降级**：未知 id、未知 action、`argsText` 超长/非法、环、`multiple_active`、截断孤儿、跨代引用均不崩溃、不静默，汇总为一行可展开提示；`truncated` 时 `complete === false` 并显示提示条。
3. **A42-布局**：无 todo 时 DOM 无 `todo-dock`（零占位）；折叠态高度 ≤ 32px；artifacts 折叠/展开、1320/1800 断点无回归；1100px 宽无横向滚动。
4. **A42-主题**：只用既有变量，`theme` 单测与 9 套主题截图无变化；进行中/完成/阻塞在浅色主题下对比度 ≥ 4.5（正文）/ ≥ 3（状态色，沿用 §12 阈值）。
5. **A42-性能**：100 条任务 + 5000 工具事件派生 < 50ms（单测）；流式期间不导致 Timeline 轮次重挂载（ET5）。
6. **A42-工程**：`typecheck`/`lint`/`test:unit`/`test:e2e` 全绿；无新增 IPC 通道（`tests/unit/channels.test.ts` 不变）；无新增持久化文件。

---

## §8 实施拆分（A42 系列）

| 子任务      | 内容                                                                                                                                            | 涉及文件                                                                                                                                                                  | 规模     | 人日     | 依赖 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------- | ---- |
| **A42-a**   | 纯函数层：args 回放折叠、`add/removeBlockedBy` 增量、`get/delete/clear`、逐行正则 id 校正、`generation`/合成键/rebind                           | `src/renderer/lib/todo.ts`（新 ~300 行）                                                                                                                                  | ~300 行  | **1.75** | 无   |
| **A42-a-t** | 单测 T1–T34（与 a 同步 TDD；含 §9 三段实测原文作夹具，已无核实型探针）                                                                          | `src/renderer/lib/todo.test.ts`（新 ~360 行）、可选 `tests/unit/fixtures/todo-calls.ts`                                                                                   | ~360 行  | 含在 a   | a    |
| **A42-b**   | 坞 UI：`useTodoBoard` + `TodoDock`/`TodoSummaryBar` + `.todo-dock__*` + `Conversation` 接线 + 定位跳转（`data-tool-call-id`、`onReveal`、高亮） | `lib/use-todo-board.ts`(~45)、`features/todo/TodoDock.tsx`(~150)、`TodoSummaryBar.tsx`(~60)、`chat/Conversation.tsx`(+37)、`chat/ToolCard.tsx`(+3)、`app/styles.css`(+98) | ~400 行  | **1.0**  | a    |
| **A42-c**   | E2E：mock-pi todo 脚本 + ET1–ET7                                                                                                                | `tests/integration/fixtures/mock-pi.mjs`(+60)、`tests/e2e/todo-dock.e2e.test.ts`(新 ~200)                                                                                 | ~260 行  | **0.5**  | a、b |
| **A42-d**   | 文档：`docs/architecture.md` §5.5 / §9.1(U26) / §9.3(E14) / §10(A42)                                                                            | `docs/architecture.md`(+25)                                                                                                                                               | ~25 行   | —        | b、c |
| **合计**    | 开发 3.25 + 审查 0.5                                                                                                                            | —                                                                                                                                                                         | ~1345 行 | **3.75** | —    |

执行顺序：**A42-a → a-t（TDD 同步）→ b → c → d**。A42-a 完成判据：§9 已确认的三段原文可直接作为夹具硬编码；规模由 4.0 降为 3.75（核实时段删除、实现略增）。审查 `intranet-reviewer` 一轮 0.5 人日不变。

---

## §9 明确标注：哪些是确认，哪些要验证

**【已确认｜pi 1.6.1 本机实测，原文可作夹具】**

| #   | 项                     | 实测证据                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | 工具 schema 与四状态机 | `status: pending \| in_progress \| completed`（+ `deleted` 墓碑）；`create{ subject, description?, activeForm?, status?, blockedBy?, tasks?[] }`；`update{ id, status?, subject?, activeForm?, addBlockedBy?, removeBlockedBy?, metadata? }`；另有 `list` / `get` / `delete` / `clear`。**`blockedBy` 仅在任务级，依赖为 add/remove 增量而非整体覆盖**；「恰好一个 `in_progress`」为工具声明语义但不强校验 |
| C2  | output 文案            | `Created #1: todo output 文案探针 A (pending)`（批量逐行 `Created #2:` / `Created #3:`，行序 = `tasks[]` 序）；`Updated #2 (pending → in_progress)`；`list` 为 `[pending] #1 …` / `[in_progress] #2 探针 B (跑探针)` / `[pending] #3 探针 C ⛓ #1`；空列表为 `No tasks`                                                                                                                                     |
| C3  | id 提示格式            | `#<id>` 为 create/update 实数 id；`⛓ #<id>` 为 `blockedBy` 展示形态；`list` 括号内为 `activeForm`。**`update` 的 output 不含 `activeForm`/`blockedBy` 变更内容** → 结构化事实仍全部来自 args 回放                                                                                                                                                                                                          |

**三段实测原文（测试夹具，A42-a-t 直接硬编码）**

```text
Created #1: todo output 文案探针 A (pending)
Created #2: 探针 B (pending)
Created #3: 探针 C (pending)
Updated #2 (pending → in_progress)
[pending] #1 探针 A
[in_progress] #2 探针 B (跑探针)
[pending] #3 探针 C ⛓ #1
No tasks
```

**读代码确认（仓库侧）**

- 布局/网格/折叠机制、断点只有 1320/1800：`App.tsx:206-350`、`styles.css:78-243`。
- 坞的插入点与滚动容器：`Conversation.tsx:167-235`；截断标记：`Conversation.tsx:154-158`。
- `ToolItem` 字段与 `argsText` 的 20k 截断：`reducer.ts:21-38`、`481-493`、`513-517`、`714-722`；`details` 被丢弃：`reducer.ts:662-669`。
- 工具卡片 upsert/合并顺序与幂等：`reducer.ts:248-300`、`371-452`、`519-562`。
- 无 todo 解析、无 localStorage：全 `src/` 扫描（唯一 TODO 在 `fs-bridge.ts:9`）。
- 主题变量守卫：`tests/unit/styles-theme-vars.test.ts:100-112`；调色板来源 `shared/contracts/theme.ts:73-103`。
- 无 RTL：`package.json` devDependencies。

**【仍需验证】**

| #   | 项                                      | 影响                                                                                    | 处置                                                                                                                                                                        |
| --- | --------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | `toolResult.details` 是否携带结构化快照 | 若带，可省掉 `argsText` 的 `JSON.parse` 回放（当前 `ToolItem` 只有 `argsText: string`） | **不阻塞**：按「从 `argsText` 解析」实现，失败走 `args_unparsable` 降级；后续若证实可用，仅替换 `parseTodoCall()` 一处实现（或加 `reducer.ts:662-669` 透传 +10 行作 A42-e） |

**【已排除／收敛】**

- ~~`update.tasks[]` 批量是否存在~~ → **不存在**：实测 `update` 入参无 `tasks`，批量入口仅 `create.tasks[]`；相关分支与用例已删（T33 固化为「忽略未知字段」）。

**【观察项（非验证门槛）】**

- `clear` 后 `create` 的 id 是否从 `#1` 重开：**设计已不依赖**（§2.4 的 generation 不变式覆盖跳号/重号/续号全部情形），仅作后续观察，不进入验收条件。

---

## §10 复审修订：D → D2（2026-11-27）

> 本节是对 §0–§9 的**增量修订**，不重复已有论证。判据沿用复审稿 §1 的 K1–K7。

**一句话结论**：**位置 D 成立**——坞在 `.pane__scroll` 之外、`<Composer>` 之前、按会话（`taskId`）作用域，判据是「三栏网格/artifacts 折叠/虚拟滚动几何全部正交，且贴在视线落点」；**形态 D1 不成立**——默认展开 30vh 会挤压 `.pane__scroll`，触发跟随状态机误判。加权分：**D2 = 69 > H = 65 > D3 = 61 > D1 = 57 > G = 56 > A = 47 > F = 45 > E = 35**。

### 10.1 为什么 D1 不成立（3 条，带机制与数字）

| #   | 机制                                                                                                                                                                                              | 数字/后果                                                                                                                                 | 标注                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1   | `ResizeObserver` 观察的正是 `.pane__scroll`；坞展开改变其 `clientHeight` → `sync()` → `isAtBottom()` 用 `BOTTOM_THRESHOLD_PX = 32` 判「用户上滚」 → `following` 被打成 `false` 并**不会自动恢复** | 展开瞬间差 246px ≫ 32px ⟹ 必然误判；「回到底部」按钮常驻、后续流式不再贴底                                                                | 【读代码确认】`use-virtual-timeline.ts:213-229`、`virtual-window.ts:27`、`:173-177` |
| 2   | 展开占用 = 28 + 3 + `min(30vh, 260px)` + 1                                                                                                                                                        | 820 高窗口（默认）：时间线 **568 → 290（−49%）**；600 高（`minHeight`）：**348 → 136（−61%）**。演示页实测同向更差：**398 → 152（−62%）** | 算式【估算，需实机 DevTools 核 vh 取值】；398→152 为【实测·demo】                   |
| 3   | `.scroll-bottom` 是 `position:absolute; bottom:84px`，按「滚动区底 = Composer 顶」硬编码                                                                                                          | 任何插在滚动区与 Composer 之间的坞都让 84px 失效，「回到底部」落进坞内                                                                    | 【读代码确认】`styles.css:470-474`；84 是否精确对位 Composer≈134 属【估算需实机核】 |

补充实测（演示页 `docs/demo/todo-dock.html`）：折叠态恒 **29px**；切到 D1 推挤态 `#timeline` **398 → 152px**；切到 D2 浮层态 `#timeline.clientHeight` **恒为 398**。即 10.1 的 3 条在真实 DOM 上均可复现（第 1 条的 `following` 翻转需接真实 `use-virtual-timeline` 才能看到，demo 不含该 hook）。

### 10.2 D2 规格（可直接实现）

| 维度       | 规格                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 折叠态     | **28±2px 单行**：`N/M` + `activeForm` + caret；`nowrap + ellipsis`，`title` 给全文；`data-form="collapsed"`                           |
| 展开态     | 点击 head → **`position:absolute; bottom:100%`** 的向上浮层，`max-height:min(36vh, 300px)` + `overflow-y:auto`；`data-form="overlay"` |
| 布局不变量 | **展开不得改变 `.pane__scroll` 的 `clientHeight`**（绝对定位脱离文档流；`#timeline` 保持 398）                                        |
| 滚动补偿   | 展开时只允许给**滚动内容**加 `padding-bottom: 浮层实测高`（改 `scrollHeight` 不改 `clientHeight`，**不改 `scrollTop`**）              |
| 空态       | 无 todo → `null`（零占位，沿用 §5 红线 4）                                                                                            |
| 窄窗 ≤1100 | 折叠条只显示 `3/8` + caret，`activeForm` 移入浮层标题（避免覆盖 §3 的 412px 内容宽预算）                                              |
| 键盘/焦点  | `Esc` 关闭浮层且 **`stopPropagation`**（不冒泡到 Composer 中止逻辑）；`aria-expanded`/`aria-controls` 跟随 `data-form`                |

DOM / 类名增量（相对 §4.2）：根节点把 `data-expanded={bool}` 改为 **`data-form="collapsed|overlay"`**（`aria-expanded` 仍由 `data-form === 'overlay'` 派生）；浮层容器新增 `todo-dock__overlay`；`todo-dock__head` 成为唯一常驻节点。

```css
.todo-dock {
  position: relative;
  flex: 0 0 auto;
}
.todo-dock[data-form='collapsed'] {
  height: 28px;
  overflow: hidden;
} /* 恒高，不许换行撑高 */
.todo-dock__overlay {
  position: absolute;
  bottom: 100%;
  left: 0;
  right: 0; /* 向上展开，不参与 flex 计算 */
  max-height: min(36vh, 300px);
  overflow-y: auto;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgb(0 0 0 / 0.28);
}
.todo-dock__overlay[hidden] {
  display: none;
}
.pane__scroll--dock-open {
  /* padding-bottom 由 JS 内联写入浮层实测高度；不新增 CSS 变量，不动 scrollTop */
}
.todo-item__subject {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (max-width: 1100px) {
  .todo-dock__active {
    display: none;
  }
} /* 只留 3/8 + caret */
```

### 10.3 对现有章节的修订点

| 章节           | 原文表述                                            | 改为                                                                                                                                                           |
| -------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §0 摘要·布局行 | 「展开态 `max-height: min(30vh,260px)`」            | 「折叠态 28±2px 常驻单行；展开态为 `position:absolute; bottom:100%` 浮层，`max-height:min(36vh,300px)`，**不改变滚动区 `clientHeight`**」                      |
| §3 D 段        | 单列「D：默认展开 30vh」并标推荐                    | 拆为 **D1（默认展开，推挤）＝不推荐变体**，理由见 10.1；**D2（折叠 + 浮层）＝主推**；把 `bottom:84px` 失效列为 D1 的附加缺陷                                   |
| §4.2 DOM       | `data-expanded={expanded}` + 展开态条件渲染进 flow  | `data-form="collapsed                                                                                                                                          | overlay"`；列表渲染进 `todo-dock__overlay`（绝对定位），`aria-expanded`由`data-form` 派生 |
| §5.1 密度      | 展开态 `max-height: min(30vh,260px)`，约 8–10 行/屏 | 浮层 `max-height: min(36vh,300px)`，约 10–12 行/屏；行高 24px 与字段表不变                                                                                     |
| §6 交互        | 折叠/展开 + 「首次自动展开」                        | 点击 head 在 **overlay ⇄ collapsed** 间切换；**推挤态不作为产品行为**（仅 demo 里保留以证明 D1 代价）；`Esc` 关浮层且不冒泡                                    |
| §7.3 E2E       | ET3 只断言 `data-expanded` 与列表可见性             | ET3 改断言 `data-form`；**新增 ET8：展开前后 `conversation-scroll.clientHeight` 严格相等**；ET5 补「浮层展开时 `data-mounted-turns` 不变」                     |
| §8 拆分        | A42-b ≈400 行 / E2E ET1–ET7                         | A42-b **+30 行**（浮层定位、`padding-bottom` 补偿、`Esc` 处理）≈430 行；A42-c **+1 条 E2E（ET8）** ≈+15 行；合计规模 ~1345 → **~1390 行**，人日不变（仍 3.75） |

### 10.4 新增红线（并入实施红线条，原 8 条 → 11 条）

9. **展开/收起不得改变 `[data-testid=conversation-scroll]` 的 `clientHeight`**：浮层必须绝对定位，禁止 `flex-basis`/`height` 参与父级布局。
10. **除「保持跟随」外不得改写 Timeline 的 `scrollTop`**：展开只允许加 `padding-bottom`，禁止锚点补偿、禁止 `scrollToBottom()` 兜底。
11. **`Esc` 只关闭浮层且不冒泡**：`keydown` 处理内 `stopPropagation()`，避免触发 Composer 的中止逻辑。

### 10.5 未决项（P1，不阻塞布局拍板）

`endTask` → 新进程 `resume` 后，pi 侧内存清单可能已空，而坞显示的是「历史最后一次回放」，UI 与真实 `list`（`No tasks`）可能不一致。【读代码确认】`actions.ts:696-760` 只做 `session:dispose` 降级，不触碰清单；pi 内存寿命属推断。

- 方案 A：`resume` 成功后补一次 `list` 校正（需 1 条 todo 读 RPC 通路，成本 +0.25 人日）；
- 方案 B：坞上加「历史快照」角标，零 RPC，但要求用户自行判断可信度。
- 建议 **A42-e** 单列处理，**不阻塞**本节 D2 的形态拍板。
