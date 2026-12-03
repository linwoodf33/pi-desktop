# 审批请求「不在前台就错过」— 设计方案（A45）

状态：设计待实现
触发问题（用户原话）：「当客户端在不是前台执行时，权限请求对话框弹出后，没跳到第一个，用户就不知道 agent 申请了权限，如何能合理解决」

一句话方案：**主进程抢注意力（还原 / 聚焦 / 闪烁 / 系统通知，带冷却与去重），渲染层补「不是当前任务」的可见性（任务行待审批徽标 + 一键跳转条）**；
判定逻辑抽成纯函数 `decideApprovalAlert()` 便于单测，主进程只执行副作用。**不新增任何 IPC 通道。**

---

## 1. 调研结论（含文件:行号）

### 1.1 主进程窗口：没有任何「抢注意力」能力，也没有系统通知

| 位置                                             | 事实                                                                                                                    |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `src/main/window.ts:141–155`                     | `new BrowserWindow({ show: options.show ?? false, … })`；无 `alwaysOnTop` / `skipTaskbar` / `focusable` 定制            |
| `src/main/index.ts:295–299`                      | `createMainWindow()` 后 `once('ready-to-show')` 只调 `show()`，**不调 `focus()`**                                       |
| `src/main/index.ts:301–303`                      | `on('closed')` 只把 `mainWindow = null`                                                                                 |
| `src/main/index.ts:317–324`                      | 单实例锁 `second-instance` 里已有 `isMinimized() → restore()` + `focus()`：**这就是本方案要复用的最小动作集**           |
| `src/main/index.ts`（文件末）`window-all-closed` | 非 darwin 直接 `app.quit()` ⇒ **当前没有托盘 / 后台常驻**，关闭窗口 = 退出                                              |
| `src/main/window.ts:188–192`                     | `setPermissionRequestHandler(() => callback(false))`：**renderer 的 Web Notification 一律被拒**，所以通知只能由主进程发 |
| 全仓 grep                                        | `flashFrame` / `new Notification` / `setAppUserModelId` / `Tray` / `setOverlayIcon` / `setBadgeCount` **零命中**        |

结论：

- `'hidden'`（不可见但未最小化）在当前版本**结构上不可达**（没有托盘、没有 `hide()`），但状态机保留该分支，作为未来托盘化的扩展点。
- Windows 系统通知**必须**先 `app.setAppUserModelId(...)`（否则 Toast 不显示或显示为 electron.app），当前未设置 ⇒ 需要新增一行启动调用，取值与 `electron-builder.yml:1` 的 `appId: com.pidesktop.app` 保持一致。

### 1.2 审批链路：主进程**已经先看到**每一条审批请求

```text
pi 子进程 --extension_ui_request--> LocalConnection --> SessionService.handleRecord
   session-service.ts:377-395  登记 extUi registry → options.emit('evt:extui', payload)
   session-service.ts:398-407  extension_ui_cancel 同样 emit（并 discard 登记）
--> index.ts:89 emit 闭包 --> emitEvent() --> renderer evt:extui
```

| 位置                                           | 事实                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main/index.ts:85–96`                      | `createSessionService({ emit: (channel, payload) => { emitEvent(...); if (channel==='evt:status') artifacts… } })`；**该闭包已经在引用后文才定义的 `artifacts`（95 行）**，说明「emit 里调用稍后创建的服务」是本仓既有写法（闭包执行晚于赋值，无 TDZ 问题） |
| `src/main/services/session-service.ts:377–395` | 每条 `extension_ui_request` 都先登记再用 `evt:extui` 推给 renderer                                                                                                                                                                                          |
| `src/main/services/session-service.ts:398–407` | `extension_ui_cancel` 也推 `evt:extui`（可用于「撤销提醒」）                                                                                                                                                                                                |
| `src/main/ipc/handlers.ts:1054–1063`           | `extui:respond` → `service.respondExtUi()`；**审批被回答/超时的那一瞬间主进程也知道 requestId**                                                                                                                                                             |
| `src/shared/contracts/permission.ts:180–236`   | `classifyExtUi(event)` 纯函数：`approval` / `handshake` / `ignored`。主进程可直接复用，无需复制解析逻辑                                                                                                                                                     |
| `src/shared/contracts/permission.ts:26`        | `PERMISSION_DEFAULT_TIMEOUT_MS = 120_000`（扩展侧权威时钟）                                                                                                                                                                                                 |
| `src/shared/contracts/permission.ts:61–73`     | `ApprovalRequestMeta { tool, risk, summary, timeoutMs, … }` — **通知文案所需的全部字段都在这里**（`summary` 是命令摘要，如 `ls -la`）                                                                                                                       |
| `src/shared/contracts/types.ts:475–478`        | `ExtUiEvent { sessionKey, request }`                                                                                                                                                                                                                        |

结论：**提醒的触发点放在主进程 `emit` 闭包里，零新增 IPC**。主进程不需要任务标题，`sessionService.workspaceOf(sessionKey)`（`session-service.ts:758`）能给出工作目录，足以让通知说清「哪个任务」。

### 1.3 渲染层：只渲染**当前任务**的审批

| 位置                                                       | 事实                                                                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/renderer/stores/permissionStore.ts:21–30`             | `PendingApproval { requestId, sessionKey, taskId, request, receivedAt }`；`sessions[sessionKey].pending[]`    |
| `src/renderer/stores/permissionStore.ts:173–183`           | `selectPendingApproval(sessions, taskId)` **只按当前 taskId 过滤**（且只返回 1 条）                           |
| `src/renderer/features/chat/ApprovalHost.tsx:22–24,37`     | `const pending = selectPendingApproval(sessions, taskId)`；`undefined` 时 `return null`                       |
| `src/renderer/app/App.tsx:289–290`                         | `<ApprovalHost taskId={selectedId} />` —— `selectedId` 之外的任务，弹窗**永远不会渲染**                       |
| `src/renderer/features/chat/ApprovalDialog.tsx:30–44`      | 倒计时仅展示；真正超时在 `lib/approval.ts`（`timeoutMs − 500ms` 先手拒绝，`contracts/permission.ts:275–285`） |
| `src/renderer/lib/approval.ts:176–200`                     | 请求入队 + 定时器；超时 `sendResponse(..., 'deny')` → `api.extui.respond` ⇒ 主进程必得 `extui:respond`        |
| `src/renderer/features/tasks/TaskList.tsx:100–110,150–175` | 任务行已有 `data-testid="task-item"` + `data-task-id`，标题/统计区可挂徽标（`.badge` 体系已有）               |
| `src/renderer/stores/runStore.ts:15–22`                    | `Banner { id, level, message, detail }`：**没有 action**，所以「跳转到该任务」不能复用 banner                 |

结论：**窗口被聚焦但用户正看着另一个任务**这一情形，主进程的窗口动作完全救不了（窗口本来就该在前台），必须在渲染层补徽标 + 跳转入口。这是本次范围内的事，不是可选加分项。

### 1.4 配置链路范式（照 A44 `chatFontSize` 抄）

| 位置                                                                             | 事实                                                                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/contracts/types.ts:37–54`                                            | `appConfigViewSchema`；`chatFontSize: z.enum([...CHAT_FONT_SIZE_IDS]).default('medium')`（49 行）= 老配置缺字段自动补默认 |
| `src/shared/contracts/schemas.ts:202–231`                                        | `configPatchShape`（`.strict()`，213 行 `chatFontSize` **不带 default**，否则补丁会污染未提交字段）                       |
| `src/main/services/config-store.ts:28,34–42`                                     | `CONFIG_VERSION = 2`、`persistedConfigSchema`（`.strict()`）                                                              |
| `src/main/services/config-store.ts:62–81`                                        | `defaultConfigView()`（70 行 `chatFontSize: DEFAULT_CHAT_FONT_SIZE`）                                                     |
| `src/main/services/config-store.ts:208–241`                                      | `mergePatch()`（222 行归一）；`cloneView()` 对标量自动带出                                                                |
| `src/shared/contracts/chat-font.ts:1–20`                                         | 「单一真源注册表」范式：IDS + label + default + `normalize*()`                                                            |
| `src/renderer/features/settings/SettingsPanel.tsx:82–90,104–110,140–150,288–305` | 草稿 state、渲染期校正同步块、`save()` 补丁、`<select data-testid="settings-chat-font-size">`                             |

### 1.5 现有测试组织

- `tests/unit/*`：纯函数为主；`config-store.test.ts` 手写 `AppConfigView` 字面量（新增必填字段会 typecheck 红）。
- `tests/e2e/*`：Playwright + 打包产物 `out/`；`app.evaluate(({ BrowserWindow }) => …)` 直接操作主进程（`theme.e2e.test.ts:143–145`）。
- `tests/e2e/app.e2e.test.ts:289–330`：审批 E2E 范式（独立实例 + `MOCK_PI_APPROVAL=1` + 独立 `--user-data-dir`）。
- `tests/integration/fixtures/mock-pi.mjs:732–765`：审批请求在**每次工具调用前立即发出**（无延迟开关），E2E 想「先最小化再等审批」需要一个延迟旋钮。

---

## 2. 设计决策（逐条给结论 + 理由 + 否决理由）

### D1 前台判定：五态 → `classifyWindowPresence()`（顺序敏感）

```ts
export type WindowPresence = 'none' | 'minimized' | 'hidden' | 'focused' | 'unfocused'

export interface WindowFacts {
  exists: boolean
  destroyed: boolean
  minimized: boolean
  visible: boolean
  focused: boolean
}

export function classifyWindowPresence(f: WindowFacts): WindowPresence
```

判定顺序（**不能换**）：

1. `!exists || destroyed` → `'none'`
2. `minimized` → `'minimized'`（**先于** `visible`：Electron 在部分版本/平台上对最小化窗口的 `isVisible()` 返回 `false`，顺序颠倒会把最小化误判成隐藏）
3. `!visible` → `'hidden'`（`show:false` 首帧、未来托盘）
4. `focused` → `'focused'`
5. 其余 → `'unfocused'`

- `isFocused()` 回答的是「本应用的哪个窗口持有焦点」，正是我们需要的定义（不需要判断系统前台窗口是哪个进程）。
- **不使用 `app.focus()`** 作主判据：它在 Windows 上等价于「聚焦第一个窗口」，是动作不是状态；本仓只有一个窗口，「第一个窗口」= `mainWindow`。
- **不做「其他应用是否全屏」检测**：Electron 无此 API（`win.isFullScreen()` 只反映自身）。这个事实直接决定了 D2 的取舍。

### D2 提醒分层：三档设置 `approvalAlert`，动作全部由纯函数决定

| presence    | `focus`（默认）                       | `notify`        | `off` |
| ----------- | ------------------------------------- | --------------- | ----- |
| `focused`   | `[]`                                  | `[]`            | `[]`  |
| `unfocused` | `focus, flash, notify`                | `flash, notify` | `[]`  |
| `minimized` | `restore, show, focus, flash, notify` | `flash, notify` | `[]`  |
| `hidden`    | `show, focus, notify`                 | `notify`        | `[]`  |
| `none`      | `notify`                              | `notify`        | `[]`  |

默认 `'focus'` 的理由：审批是**阻塞式**的（agent 停在原地等 120s，超时即自动拒绝并让这一轮白跑）。用户的问题原话就是「没跳到第一个」——默认必须把窗口拉回来。`'notify'` 留给「我在投屏/开会/不希望被打断」的用户，`'off'` 留给极简派。

**Windows 前台抢占的真实边界（必须写进代码注释，否则后人会以为 `focus()` 一定灵）**：

- `win.focus()` 底层是 `SetForegroundWindow`。Windows 有前台锁（foreground lock，默认为「最近一次输入后 200ms 内可抢」）：**无用户交互时经常只让任务栏闪一下而不真的切前台**。
- 因此 **`focus` 永远与 `flash` 成对出现**：即使抢前台失败，任务栏也在闪 —— 这是本方案的核心兜底，不是可选动作。
- Electron 没有 `app.focus({ steal: true })`（该选项仅 macOS），也没有 Windows 的 `AllowSetForegroundWindow` 逃逸口。
- **不使用 `setAlwaysOnTop(true, 'screen-saver')` 短暂置顶**。理由：① 它会盖在全屏游戏/视频/投屏之上，属于「不可接受的打扰」而不是「提醒」；② 置顶并不等于拿到键盘焦点，用户按 Esc 也不一定落到审批按钮；③ 这个技巧会让「全屏演示时突然弹窗」变成必然事件。**即使做成设置项也不加**——多一个能触发投诉的开关，收益是极小的成功率提升。
- **提示音：不做**。Windows Toast 自带提示音且受系统「通知声音」设置管辖，再播一遍就是双重响声；macOS/Linux 同理由通知中心负责。
- **Dock/Taskbar 徽标（`setOverlayIcon`）：不做**。需要额外的多尺寸图标资源与「未读数」文案决策，收益低于成本；`app.setBadgeCount` 在 Windows 上不受支持。
- **闪烁何时停**：三处都必须关 —— ① 窗口 `focus` 事件（用户回来了）；② `onApprovalResolved`（点了按钮 / 超时自动拒绝 / `extension_ui_cancel`）；③ `timeoutMs + 5s` 兜底定时器（renderer 崩了也得停）。Windows 的 `flashFrame(true)` 不会自己停，漏掉任一处都会留下「关了应用任务栏还在闪」。
- **隐藏到托盘 → 系统通知**：动作已实现（`hidden` / `none` 分支），但当前版本结构上不可达（§1.1）。这是为托盘化预留的分支，实现成本约 5 行，不做反而会让 `notify` 在最小化场景下无路可走。

### D3 跳出「当前任务」：徽标 + 跳转条（**在本次范围内**）

- `TaskList` 每行在有待审批请求时渲染 `<span class="badge badge--attention" data-testid="task-approval-badge">待审批</span>`（多请求显示数量）。数据来自 `permissionStore`（**它本来就按 sessionKey 存了所有会话的 pending**，零新增 IPC）。
- 新增 `PendingApprovalElsewhere`：当「存在 taskId ≠ selectedId 的未决审批」时，在对话区顶部显示一条可操作提示：
  `「任务《重构 reducer》正在等待批准 bash」+ [查看]`。点「查看」= `selectTask(taskId)`。
- **不做自动切换**：审批可能来自后台会话，而用户正主动在另一个任务里输入；自动切走会打断输入（`permissionStore` 的注释也明确「多会话并行时各自排队，UI 只显示当前任务的」）。**在窗口获得焦点那一刻也不自动切**——那是随机的时机，比不切更让人困惑。
- 通知文案里带任务名：主进程拿不到任务标题（标题只活在 renderer 的 `sessionStore`），所以通知用 **`tool · summary` + 工作目录末段**代替（`sessionService.workspaceOf` → `basename`）。这是「不新增 IPC」的代价，且 `summary`（如 `rm -rf build`）比标题更能说明「要不要理它」。

### D4 打扰治理

| 规则                      | 取值 / 行为                                                                       | 理由                                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 同一 requestId 只提醒一次 | `alerted: Map<requestId, expiresAt>`，`onApprovalResolved` 立即删 + 5min TTL 兜底 | `evt:extui` 可能重发（重连、resume），重复提醒纯噪音                                                                   |
| 冷却窗口                  | `APPROVAL_ALERT_COOLDOWN_MS = 20_000`                                             | 三连审批（A/B/C）不反复抢焦点；20s 内已有 `flash` 仍在闪（Windows 闪烁一直持续到聚焦或 `flashFrame(false)`），不会漏   |
| 冷却期内的新请求          | 只更新内部待审批计数，**不产生任何动作**                                          | 与「闪烁持续」配合后不会漏，也不会抖                                                                                   |
| 本窗口已有焦点            | 完全不提醒（`decideApprovalAlert` 第一行短路）                                    | 用户就在这儿，弹窗已经出现                                                                                             |
| 自身处于全屏              | presence 保持不变，但**去掉 `restore/show/focus`，只留 `flash + notify`**         | 全屏下 `restore()` 会破坏用户的展示状态；`notify` 是唯一可能穿透的通道（可能被 Windows 全屏优化吞掉——已知限制，见 §6） |
| 通知实例                  | 全局最多 1 个，`notify` 前先 `close()` 旧的；文案追加「（另有 N 条待审批）」      | 三连审批不该堆三张 Toast                                                                                               |
| 用户正在本窗口输入        | 与「已聚焦」同一判据（`isFocused()`），无需额外检测                               | 不引入「输入中」这类难以定义的启发式                                                                                   |

### D5 失败与超时

- 正常路径：renderer 超时先手拒绝 → `extui:respond` → 主进程 `onApprovalResolved(requestId)` → `flashFrame(false)` + `notification.close()`。
- 用户点「允许/拒绝」→ 同上（**不论 respond 成功与否**都收尾：失败的 respond 意味着请求已失效，继续闪是错的）。
- 兜底：`alerter` 对每个 requestId 自设 `timeoutMs + 5_000` 的定时器（`unref`），覆盖 renderer 崩溃/会话被销毁时收不到 respond 的情形。
- `extension_ui_cancel`（`session-service.ts:398–407` 也会 emit）→ 直接当作 resolved。
- 系统通知被禁用（`Notification.isSupported() === false` / Windows 通知权限关闭 / 专注助手）：**跳过 `notify`，其余动作照常**。`show()` 失败是静默的，不抛异常，但要在注释里写明「通知不可靠，闪烁才是兜底」。

### D6 数据模型

```ts
// src/shared/contracts/approval-alert.ts（新文件，单一真源，照 chat-font.ts）
export const APPROVAL_ALERT_MODES = ['focus', 'notify', 'off'] as const
export type ApprovalAlertMode = (typeof APPROVAL_ALERT_MODES)[number]
export const DEFAULT_APPROVAL_ALERT_MODE: ApprovalAlertMode = 'focus'
export const APPROVAL_ALERT_MODE_LABELS: Record<ApprovalAlertMode, string> = {
  focus: '跳回窗口并提醒（默认）',
  notify: '只提醒，不切窗口',
  off: '不提醒'
}
export function normalizeApprovalAlertMode(value: unknown): ApprovalAlertMode
```

- 视图：`appConfigViewSchema` 加 `approvalAlert: z.enum([...APPROVAL_ALERT_MODES]).default('focus')` — **带 default，不升 `CONFIG_VERSION`**（与 `chatFontSize` 完全同构）。
- 补丁：`configPatchShape` 加 `approvalAlert: z.enum([...APPROVAL_ALERT_MODES]).optional()` — **不带 default**。
- 设置页：`<select id="approval-alert" data-testid="settings-approval-alert">`，说明文案：
  「审批请求会阻塞 agent 等待你的回答，超时自动拒绝。窗口不在前台时：跳回窗口并提醒 / 只提醒 / 不提醒。」
- 为什么不是「纯默认行为、不加设置」：`focus` 会真的抢焦点，在多显示器/投屏/共享屏幕场景下代价很高；三档只多 1 个字段 + 1 个 `<select>`，比一刀切更稳。

### D7 纯函数（可测性）

```ts
// src/shared/contracts/approval-alert.ts —— 与 Electron 完全解耦，unit 直接 import
export type AlertAction =
  | 'restore' // win.restore()
  | 'show' // win.show()
  | 'focus' // win.focus()
  | 'flash' // win.flashFrame(true)
  | 'notify' // 系统通知（主进程 Notification）
  | 'stopFlash' // win.flashFrame(false)
  | 'closeNotification'

export interface AlertDecisionInput {
  presence: WindowPresence
  mode: ApprovalAlertMode
  /** 本 requestId 已经提醒过（去重） */
  alreadyAlerted: boolean
  /** 距上次提醒 < COOLDOWN_MS（只压制新动作，已在闪的不受影响） */
  coolingDown: boolean
  /** 当前未决审批总数（>1 时通知文案追加「另有 N 条」） */
  pendingCount: number
  /** 自身窗口处于全屏（全屏时不抢窗口，只 flash + notify） */
  selfFullScreen: boolean
}

/** 纯函数：只回答「该做哪些动作」，不看时间、不碰 Electron */
export function decideApprovalAlert(input: AlertDecisionInput): readonly AlertAction[]

export type ResolveAction = 'stopFlash' | 'closeNotification'
/** 审批收尾要做的动作（回答 / 超时 / 取消 共用） */
export function decideApprovalResolved(): readonly ResolveAction[]
```

`decideApprovalResolved` 看起来平凡，但写成函数能让各处调用点不各写一份，也让「收尾必须关通知」这条规则有测试锚点。

### D8 主进程副作用执行器

```ts
// src/main/services/approval-alert.ts
export interface ApprovalAlertInput {
  sessionKey: string
  requestId: string
  tool: string
  summary: string
  timeoutMs: number
  /** 工作目录（用于通知里区分任务），可为 undefined */
  workspace?: string
}

export interface ApprovalAlerter {
  /** 由 index.ts 的 emit 闭包调用（`evt:extui`） */
  onExtUi(event: ExtUiEvent, workspace: string | undefined): void
  /** 回答 / 超时 / 取消 / 会话销毁 时调用 */
  onResolved(requestId: string): void
  /** 窗口 focus 事件：立刻 stopFlash（用户回来了） */
  onWindowFocus(): void
  /** 退出 / 窗口销毁 */
  dispose(): void
}

export function createApprovalAlerter(deps: {
  window: () => BrowserWindow | null
  mode: () => ApprovalAlertMode
  notify: (input: {
    title: string
    body: string
    onClick: () => void
  }) => { close(): void } | undefined
  now?: () => number
}): ApprovalAlerter
```

- 内部状态只有三样：`alerted: Map<requestId, expiresAt>`、`lastAlertAt`、`notification: { close } | undefined`。
- 副作用全部包在 `try {} catch {}` 里：**提醒失败绝不能让审批本身失败**（最坏情况退回「只能靠弹窗」，即改动前的行为）。
- 通知文案（截断到 120 字符，避免巨大命令刷屏）：
  - title：`pi-desktop：等待工具审批`
  - body：`bash · ls -la` + `\n` + 工作目录末段 + `（另有 2 条待审批）`
  - `onClick` → `win.show(); win.restore(); win.focus()`

### D9 接线（不新增 IPC）

1. `src/main/index.ts`（`app.whenReady()` 之后）：`app.setAppUserModelId('com.pidesktop.app')` —— Windows 通知的前提，与 `electron-builder.yml:1` 的 `appId` 一致。
2. 创建 `alerter`（放在 `createConfigStore` 之后，`window: () => mainWindow` 惰性取值）。
3. `createSessionService({ emit: (channel, payload) => { … } })` 的闭包里加：
   ```ts
   if (channel === 'evt:extui') {
     const event = payload as ExtUiEvent
     alerter.onExtUi(event, sessionService.workspaceOf(event.sessionKey))
   }
   ```
   （与 95 行 `artifacts.onSessionStarted` 同一模式：闭包执行晚于 `const sessionService = …` 赋值。）
4. `createRouter(deps, …)` 的 `deps` 增可选字段 `onExtUiResponded?: (requestId: string) => void`，在 `handlers.ts:1054` 的 `extuiRespond` 分支里调用（成功/失败都调）。**这是内部 DI，不是 IPC 变更**。
5. `mainWindow.on('focus', () => alerter.onWindowFocus())`；`on('closed')` 里 `alerter.dispose()`。

### D10 为什么不选另外两种做法（否决记录）

| 备选                                                                 | 否决理由                                                                                             |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| renderer 收到 `evt:extui` 后通过新 IPC `approval:alert` 请主进程提醒 | 新增通道 + 多一次往返 + 需要 zod 入参校验；而主进程**本来就先看到**该事件（§1.2），纯属重复通路      |
| 让审批弹窗全局置顶 / 用独立小窗口 `alwaysOnTop` 显示                 | 独立窗口要复制整套弹窗 UI 与 IPC；置顶窗口会盖住全屏应用（D2）；桌面端「弹一个抢焦点的小窗」体验更差 |
| 只做系统通知、不动窗口                                               | 最小化 + 通知被系统关闭 = 完全静默，正是用户抱怨的场景；且通知在 Windows 全屏优化下可能不显示        |

---

## 3. 按文件落地清单（标注 breaking）

### 3.1 新增文件

| 文件                                                      | 内容                                                                                                                                                                                                              |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/contracts/approval-alert.ts`                  | 模式注册表 + `normalizeApprovalAlertMode` + `WindowPresence` / `classifyWindowPresence` / `AlertAction` / `decideApprovalAlert` / `decideApprovalResolved` + `APPROVAL_ALERT_COOLDOWN_MS`。**零 Electron import** |
| `src/main/services/approval-alert.ts`                     | `createApprovalAlerter`（副作用 + 冷却 + 去重 + 兜底定时器）                                                                                                                                                      |
| `src/renderer/features/chat/PendingApprovalElsewhere.tsx` | 「其他任务待审批」跳转条（`approval-elsewhere`）                                                                                                                                                                  |
| `tests/unit/approval-alert.test.ts`                       | D1 / D2 / D4 / D5 的决策表                                                                                                                                                                                        |
| `tests/e2e/approval-alert.e2e.test.ts`                    | §4.3                                                                                                                                                                                                              |

### 3.2 修改文件

| 文件                                                              | 位置                            | 改动                                                                                                                                         | breaking                                               |
| ----------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `src/shared/contracts/types.ts`                                   | 37–54                           | `approvalAlert: z.enum([...]).default('focus')`（放在 `chatFontSize` 后）                                                                    | **类型 breaking**：手写 `AppConfigView` 字面量要补字段 |
| `src/shared/contracts/schemas.ts`                                 | 202–215                         | `approvalAlert: z.enum([...]).optional()`（**无 default**）                                                                                  | 否                                                     |
| `src/main/services/config-store.ts`                               | 62–81 / 208–241                 | `defaultConfigView()` 加 `approvalAlert: DEFAULT_APPROVAL_ALERT_MODE`；`mergePatch()` 加归一分支                                             | 否                                                     |
| `src/main/index.ts`                                               | `app.whenReady()` 内            | `app.setAppUserModelId('com.pidesktop.app')`                                                                                                 | 否                                                     |
| 同上                                                              | 85–96                           | emit 闭包转发 `evt:extui` 给 alerter                                                                                                         | 否                                                     |
| 同上                                                              | 295–303                         | `on('focus')` / `on('closed')` 接 alerter                                                                                                    | 否                                                     |
| 同上                                                              | `createRouter(...)` 参数        | 传 `onExtUiResponded: (id) => alerter.onResolved(id)`                                                                                        | 否                                                     |
| `src/main/ipc/handlers.ts`                                        | 122–130（deps 声明）+ 1054–1063 | 新增可选 `onExtUiResponded` 并在 respond 分支调用                                                                                            | 否（可选字段）                                         |
| `src/renderer/features/settings/SettingsPanel.tsx`                | 82–110 / 140–150 / 288–305 附近 | 草稿 + 同步块 + `save()` 补 `approvalAlert` + 新增 `<select data-testid="settings-approval-alert">`                                          | 否                                                     |
| `src/renderer/features/tasks/TaskList.tsx`                        | 24–40（Props）/ 150–175         | 新增可选 `approvalCounts?: Record<string, number>`；`> 0` 时渲染 `task-approval-badge`                                                       | 否（可选 prop）                                        |
| `src/renderer/app/App.tsx`                                        | 275–305                         | 从 `permissionStore` 汇总 `approvalCounts`；渲染 `<PendingApprovalElsewhere selectedId={selectedId} />`；把 `approvalCounts` 传给 `TaskList` | 否                                                     |
| `src/renderer/app/styles.css`                                     | `.badge` 附近 + 末尾            | `.badge--attention`、`.approval-elsewhere`（一行提示条，右侧按钮）                                                                           | 否                                                     |
| `tests/integration/fixtures/mock-pi.mjs`                          | 732–765                         | 新增 `MOCK_PI_APPROVAL_DELAY_MS`（默认 0，仅测试夹具用）                                                                                     | 否（测试夹具）                                         |
| `tests/unit/{config-store,bridge-probe,renderer-actions}.test.ts` | 字面量处                        | 补 `approvalAlert: 'focus'`                                                                                                                  | 编译期必改                                             |
| `docs/architecture.md`                                            | §5.5 / §6.3                     | 补一节「审批提醒」交叉引用                                                                                                                   | 否                                                     |

**不动的文件（明确边界）**：`src/shared/ipc-channels.ts`、`src/preload/index.ts`、`src/renderer/lib/approval.ts`（审批状态机本身不变）、`src/extensions/permission/*`（扩展协议零改动）、`src/main/services/session-service.ts`。

### 3.3 Breaking 与风险

- **B1 类型强制**：`AppConfigView` 新增字段后，`tests/unit/{config-store,bridge-probe,renderer-actions}.test.ts` 的字面量需补 `approvalAlert`（与 A44 的 B1 完全同型）。
- **B2 落盘**：`userData/config.json` 多出 `"approvalAlert": "focus"`，`version` 仍为 2。旧版读新配置会走「未知字段 → 逐字段回退 + warning」（`persistedConfigSchema.strict()`），仍可用。
- **R1**：`app.setAppUserModelId` 与 NSIS 快捷方式写入的 AppUserModelID 必须一致（`electron-builder.yml:1` 的 `com.pidesktop.app`）。不一致会表现为「打包版有通知、dev 版没有」——注释里写明取值来源。
- **R2**：`flashFrame(true)` 在 Windows 上会一直闪到聚焦或 `flashFrame(false)`。**必须**在 `on('focus')`、`onResolved`、超时兜底、`dispose` 四处都能关掉，否则会出现「关了应用任务栏还在闪」这类幽灵现象。
- **R3**：全屏 + 通知被专注助手拦截 = 无有效提醒（只剩一闪而过的任务栏）。属已知限制，写进设置页说明文案末尾。

---

## 4. 测试矩阵

### 4.1 决策纯函数（`tests/unit/approval-alert.test.ts`）

| 编号 | 用例                            | 断言                                                                                                                                                                                                                                                                |
| ---- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1   | `classifyWindowPresence` 顺序   | `{exists:true,destroyed:false,minimized:true,visible:false,focused:true}` → `'minimized'`（最小化优先于 visible / focused）；`{visible:false}` → `'hidden'`；`{exists:false}` / `{destroyed:true}` → `'none'`；`{focused:true}` → `'focused'`；其余 → `'unfocused'` |
| U2   | 决策表 5×3 = 15 行（D2 表逐格） | `decideApprovalAlert({...}).join(',')` 精确等于表中动作序列，例如 `minimized+focus → 'restore,show,focus,flash,notify'`、`focused+focus → ''`                                                                                                                       |
| U3   | `off` 档                        | 任意 presence 都返回 `[]`                                                                                                                                                                                                                                           |
| U4   | 去重                            | `alreadyAlerted: true` → `[]`（对 `focus` / `notify` 都成立）                                                                                                                                                                                                       |
| U5   | 冷却                            | `coolingDown: true` + `unfocused` → `[]`；`coolingDown: false` → 有动作                                                                                                                                                                                             |
| U6   | 全屏降级                        | `selfFullScreen: true` + `presence:'minimized'` + `mode:'focus'` → `['flash','notify']`（无 `restore/show/focus`）                                                                                                                                                  |
| U7   | `decideApprovalResolved`        | 恒 `['stopFlash','closeNotification']`                                                                                                                                                                                                                              |
| U8   | `normalizeApprovalAlertMode`    | `'notify'→'notify'`；`'FOCUS'` / `''` / `undefined` / `42` → `'focus'`                                                                                                                                                                                              |

### 4.2 配置与设置页

| 编号 | 文件                                               | 断言                                                                                                                                                                                                                                  |
| ---- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U9   | `tests/unit/config-store.test.ts`                  | `getConfigView().approvalAlert === 'focus'`；老配置（无该字段）解析后 `'focus'` 且 **warnings 为空**；磁盘 `"approvalAlert":"loud"` → `'focus'` + warning 提及字段名；`update({approvalAlert:'off'})` 往返持久化；`update({})` 不清零 |
| U10  | `tests/unit/channels.test.ts`（或 schemas 用例块） | `configUpdateInputSchema.safeParse({approvalAlert:'notify'}).success === true`；`'loud'` / `'FOCUS'` 为 false；未知键仍被 strict 拒绝                                                                                                 |
| U11  | E2E 内覆盖                                         | `[data-testid="settings-approval-alert"]` 恰好 3 个 option，初始值 = `config.approvalAlert`；切换 → 保存 → 重新展开仍为新值                                                                                                           |

### 4.3 E2E（`tests/e2e/approval-alert.e2e.test.ts`，独立实例 + `MOCK_PI_APPROVAL=1`）

准备（`beforeAll`）：与 `app.e2e.test.ts:300–330` 同构；额外 `MOCK_PI_APPROVAL_DELAY_MS=1500`；首窗就绪后打桩：

```ts
await app.evaluate(({ BrowserWindow, Notification }) => {
  const win = BrowserWindow.getAllWindows()[0]!
  const g = globalThis as unknown as Record<string, unknown[]>
  g['__flash'] = []
  g['__notes'] = []
  // 只记录调用，不真的闪；断言才可读
  win.flashFrame = (flag: boolean) => {
    ;(g['__flash'] as boolean[]).push(flag)
  }
  const proto = Notification.prototype as unknown as Record<string, unknown>
  proto['show'] = function (this: { title: string; body: string }) {
    ;(g['__notes'] as unknown[]).push({ title: this.title, body: this.body })
  }
  proto['close'] = function () {
    ;(g['__notes'] as unknown[]).push({ closed: true })
  }
})
```

> 打桩说明：`flashFrame` 是 `BrowserWindow` 实例方法（实例是普通 JS 对象，可覆写）；`Notification.prototype.show/close` 同理。两处都**不改产品代码**。若未来 Electron 把原型方法改成不可写属性，退化为「只断言窗口状态」（E1/E2/E6 的核心项），并在测试文件头注明替代依据。

| 编号 | 场景                                                                                            | 断言值                                                                                                                                                                       |
| ---- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1   | 最小化 + 默认 `focus`：点发送后立刻 `win.minimize()`，等 `MOCK_PI_APPROVAL_DELAY_MS` 后审批到达 | `expect.poll(() => win.isMinimized()).toBe(false)`（≤5s）；`__flash` 深等于 `[true]`；`__notes[0].title === 'pi-desktop：等待工具审批'`，`body` 含 `bash` 与 `ls -la`        |
| E2   | 回答后收尾                                                                                      | 点 `[data-testid="approval-allow-once"]` → `expect.poll(() => __flash).toEqual([true,false])`；`__notes` 末项为 `{closed:true}`                                              |
| E3   | 失焦但可见：`win.blur()` 后触发审批                                                             | `win.isMinimized() === false`（不还原）；`__flash` 含 `true`；`__notes.length === 1`                                                                                         |
| E4   | 冷却：20s 内两条审批                                                                            | `__flash` 只出现一次 `true`（第二条不抢焦点）；未关闭通知最多 1 条                                                                                                           |
| E5   | 超时收尾：`MOCK_PI_APPROVAL_TIMEOUT_MS=2000`，不点任何按钮                                      | 轮询到 `__flash` 含 `false`；`__notes` 含 `{closed:true}`；页面出现「审批超时」banner                                                                                        |
| E6   | `off` 档：设置页选 `off` 并保存 → 新建任务 → 发送后最小化                                       | 3s 后 `win.isMinimized() === true`；`__flash.length === 0`；`__notes.length === 0`；`[data-testid="approval-dialog"]` 仍在 DOM（提醒开关不影响审批本身）                     |
| E7   | 跨任务：A 产生审批并允许 → 新建 B 产生审批 → 点回 A                                             | `approval-dialog` 不可见；`[data-testid="approval-elsewhere"]` 可见且文案含 `bash`；`[data-testid="task-item"][data-task-id="<B>"] [data-testid="task-approval-badge"]` 存在 |
| E8   | 跳转：点 `[data-testid="approval-elsewhere-jump"]`                                              | `approval-dialog` 重新出现；B 行变 `task-item--active`；`approval-elsewhere` 消失                                                                                            |

**时序注意**：E1 不能在最小化之后再靠 `page.click()` 点发送（最小化窗口的命中测试/合成器可能被节流）。两条可行路径：① 先点发送，再 `win.minimize()`，靠 `MOCK_PI_APPROVAL_DELAY_MS` 保证「审批晚于最小化」；② 最小化后用 `page.evaluate` 在 DOM 里直接 `click()`。推荐 ①（更接近真实路径，夹具开关即为此而加）。

### 4.4 手工验证（Windows 打包版）

1. 默认档：最小化 → 触发审批 → 窗口回来且任务栏停止闪烁；点通知 → 窗口到前台。
2. `notify` 档：最小化 → 只闪 + 通知，窗口不被还原。
3. 打开「专注助手（勿扰）」→ 无 Toast，但任务栏仍闪（D5 兜底）。
4. 全屏播放视频时触发审批 → 不出现置顶窗口（D2 的结构性保证）。

---

## 5. 验收标准

1. `npm run typecheck && npm run lint && npm run test:unit` 全绿；`npm run build && npm run test:e2e` 全绿（含新增 `approval-alert.e2e.test.ts`）。
2. **默认行为即可解决原问题**：窗口最小化时审批到达 → 5s 内窗口被还原并获得焦点；窗口可见但失焦 → 任务栏闪烁 + 系统通知。**不要求用户先去改设置**。
3. 窗口已聚焦时不产生任何窗口动作与通知（`decideApprovalAlert` 短路，U2 覆盖）。
4. 同一 requestId 只提醒一次；20s 内连续审批不重复抢焦点；审批回答 / 超时 / 取消后 `flashFrame(false)` 与通知 `close()` 一定被执行（E2 / E5）。
5. 待审批属于**另一个任务**时：该任务行有「待审批」徽标；对话区有可点击的跳转提示；点击后弹窗出现（E7 / E8）。
6. `config.json` 出现 `approvalAlert`；缺失 / 非法值均回落 `focus` 且不破坏其他字段；设置页三档保存后重启仍生效。
7. 通知不可用（系统关闭）时任务栏闪烁仍生效；提醒失败不影响审批链路（`try/catch` 包裹，最坏退回改动前行为）。
8. 未新增 IPC 通道（`src/shared/ipc-channels.ts`、`src/preload/index.ts` 零改动），renderer 不接触任何密钥。
9. 所有判定逻辑有单测覆盖（U1–U8），主进程代码只负责「把动作映射成副作用」。

---

## 6. 已知限制（写进 PR 说明）

1. `'hidden'` 分支当前不可达（无托盘），仅作未来扩展点；Windows 通知因此主要在「最小化 / 失焦」两种状态下触发。
2. 全屏 + 专注助手 = 可能完全看不到提醒（只剩任务栏闪烁，且被全屏应用遮挡）。不引入置顶来「解决」它，理由见 D2。
3. 通知里没有任务标题（主进程不持有 renderer 的标题状态），用「工具 + 命令摘要 + 工作目录末段」代替。
4. 抢前台在无用户交互时可能被 Windows 前台锁拒绝 —— 闪烁是设计上的兜底，不是失败。

---

## 7. 实现后补充（审查结论）

### 7.1 已落地的偏差

- `hidden + notify` 只发通知、不闪任务栏（不可见窗口没有任务栏按钮可闪），决策表该格已按此实现。
- `extui:respond` handler 不再包 try/catch：`createApprovalAlerter` 内部已全路径吞异常，
  外层再吞一次只会把真实缺陷藏起来。
- E2E 只保留 E1/E2/E5/E6/E7/E8；**E3（失焦但可见）与 E4（20s 冷却）改由单测覆盖** ——
  真实桌面上 `win.blur()` 在无其他窗口时可能不生效、冷却窗口与用例时长互相干扰，断言会随机红绿。

### 7.2 已知限制（后续可做）

1. **先到请求收尾会停掉后到请求的提醒**：20s 冷却内的 B/C 被压制后，A 一旦被回答/超时/取消，
   `onResolved(A)` 会停掉全局唯一的闪烁与通知；若用户仍不在窗口前，B/C 剩余生命周期内不再主动提醒。
   与「全局单通知」同源的固有限制。
2. **执行器（`src/main/services/approval-alert.ts`）暂无 service 级单测**：冷却时间戳、去重 Map、
   通知单例、`onResolved` 的 clearEntry 门控、`dispose` 都只有纯函数侧的间接覆盖。deps 全可注入，补测成本低。
