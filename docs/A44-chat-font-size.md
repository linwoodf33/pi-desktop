# 对话区字体大小设置 — 设计方案（A44）

状态：已实现（实现时两处偏差见 §6）
范围：仅 `.pane--chat` 的**消息正文（含 markdown）**；设置页新增下拉框「对话字体大小」三档。

---

## 1. 现状调研（含行号）

### 1.1 字号来源：全局 13px，正文没有独立字号

`src/renderer/app/styles.css`

| 位置      | 内容                                                                           | 现状                                                                 |
| --------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| 11–58     | `:root` 变量块（`--bg` … `--mono/--sans`、`color-scheme`）                     | 主题/字体的变量集中地，加新变量就放这里                              |
| 61–68     | `body { font-family: var(--sans); font-size: 13px; line-height: 1.55 }`        | **65 行 = 13px**，唯一的正文字号来源；`line-height` 无单位           |
| 542–547   | `.turn__meta { font-size: 11px }`                                              | 轮次元信息（时间/模型），不属正文                                    |
| 549–555   | `.msg` 卡片（border/padding 8px 12px）                                         | 无字号                                                               |
| 562–567   | `.msg__role { font-size: 11px }`                                               | 「你 / 助手」标签                                                    |
| 568–571   | `.msg__body { min-width: 0; overflow-wrap: anywhere }`                         | **无 font-size → 继承 body 的 13px**（关键：这里加变量即可整体换挡） |
| 591–604   | `.md > :first-child / :last-child`、`.md p,ul,ol,blockquote { margin: 6px 0 }` | 间距按 px 绝对值给，与字号无关（见 R1）                              |
| 611–615   | `.md blockquote`（左边框 3px、`color: var(--text-dim)`）                       | 无字号 → 跟随                                                        |
| 617–624   | `.md h1,h2,h3,h4 { font-size: 14px; line-height: 1.3 }`                        | **622 行硬编码 14px**                                                |
| 626–633   | `.md table { font-size: 12px; display:block; overflow-x:auto }`                | **629 行 12px**                                                      |
| 635–640   | `.md th, .md td`（padding 4px 8px）                                            | 无字号 → 跟随 table                                                  |
| 642–645   | `.md pre, .md-code { margin: 8px 0 }`                                          | —                                                                    |
| 647–655   | `.md pre { font-size: 12px; line-height: 1.5 }`                                | **653 行 12px**                                                      |
| 657–663   | `.md :not(pre) > code { font-size: 12px }`                                     | **662 行 12px**（行内 code）                                         |
| 786–803   | `.tool-card__args { font-size: 11px }`                                         | 工具卡参数（等宽小字）                                               |
| 805–814   | `.tool-card__output pre { font-size: 11.5px }`                                 | 工具输出                                                             |
| 967–994   | `.msg__error-title 12.5px / -retry 11.5px / -hint 11.5px / -detail 11px`       | 错误卡片元信息                                                       |
| 1015–1020 | `.msg__note { font-size: 11px }`                                               | 中止注脚                                                             |
| 1174–1188 | `.composer__input { font-size: 13px }`                                         | 输入框（不属于「对话正文」）                                         |

结论：正文与 md 子元素的字号只有 5 个落点（65 的 body 继承点，加上 622 / 629 / 653 / 662 四处硬编码），其余靠继承。**只要给 `.msg__body` 一个可变字号，并把上述 4 处 px 改成相对单位，中档就能做到像素级不变。**

### 1.2 配置链路（贯穿 5 个文件）

1. `src/shared/contracts/types.ts:36–47` — `appConfigViewSchema`（渲染层/主进程共用视图契约），`theme` 在 43 行、`permission` 在 45 行；47 行 `export type AppConfigView`。注意 `permission.noUi` 在 26 行用了 `z.enum([...]).default('deny')`，是「老配置缺字段不迁移、解析时补默认」的既有范式。
2. `src/shared/contracts/schemas.ts:201–214` — `configPatchShape`（`.strict()`），`theme` 在 210 行；220–228 `configUpdateInputSchema`（+ 密钥字段名拦截）与 `ConfigUpdateInput`。
3. `src/main/services/config-store.ts`
   - 29 行 `CONFIG_VERSION = 2`；
   - 34–37 `persistedConfigSchema`（`appConfigViewSchema.omit({sessionDir}).extend(...).strict()`）；
   - 60–81 `defaultConfigView()`（`theme: 'system'` 在 68 行，`permission` 69–79）；
   - 86–121 `migrateConfig()`：**先整体 `safeParse`，失败再逐字段回退**（105–119），非法字段落默认值并写 warning —— 非法值兜底已在这里，不必新增迁移；
   - 123–149 `createConfigStore.update()`；
   - 208–241 `mergePatch()`：`theme` 归一再 214 行，`permission` 合并 220–233；
   - 248–255 `cloneView()`；266–268 `normalizeTheme()`。
4. `src/renderer/features/settings/SettingsPanel.tsx`
   - 70–82 草稿 state（`72: const [theme, setTheme] = useState<AppConfigView['theme']>(config.theme)`）；
   - 89–100 「渲染期校正」同步块（93 行 `setTheme(config.theme)`）——**新增草稿字段必须同时在这里同步**，否则保存后回填不同步；
   - 122–142 `save()`（132 行 `theme,`）；
   - 246–265 主题下拉框：`<select id="theme" className="field__input" data-testid="settings-theme">` + `<span className="settings__note">` —— 新下拉框照此写，`data-testid="settings-chat-font-size"`。
5. `src/renderer/lib/actions.ts:531–546` — `saveSettings(patch: ConfigUpdateInput, deps)`：`api.config.update(patch)` → `useAppStore.getState().setConfig(result.data)` → banner。补丁对象**无需任何改动**，新字段只要在 `configPatchShape` 里就自动透传。

### 1.3 主题注入范式（要复用的写法）

- `src/renderer/lib/theme.ts:14–46` `useAppliedTheme(selection: string | undefined)`：`useEffect` 内 `resolveTheme` → `document.documentElement.style.setProperty(name, value)`（22–24 行）→ `dataset.theme` / `colorScheme`；`selection === undefined` 时 return（首帧由样式表默认值兜底）。
- `src/renderer/app/App.tsx:37` import、`66` 行 `useAppliedTheme(config?.theme)` —— 在 App 顶层调一次，配置到达即生效。
- 设置面板挂载点：`App.tsx:363–368`，`<details className="settings-toggle">` 内渲染 `<SettingsPanel config={config} piStatus={piStatus} />`。**注意 `<details>` 关闭只是 `display:none`，组件不会卸载**，所以「关闭面板回滚预览」不能靠 effect cleanup（见 D5）。

---

## 2. 设计决策

### D1 三档取值：12 / 13 / 15 px（中档 = 现值 13px）

| 档位   | px  | 相对中档 | 说明                                                                                           |
| ------ | --- | -------- | ---------------------------------------------------------------------------------------------- |
| small  | 12  | −7.7%    | 与既有小字 11–12px 同区间，不出现「比注释还小」；中文可读下限                                  |
| medium | 13  | 基准     | **必须等于 `styles.css:65` 的现值**，默认档，零视觉回归                                        |
| large  | 15  | +15.4%   | 再上一档（16）会把 md h1 冲到约 17.2px，与 `pane__header h2` 13px 反差过大，且长行中文行宽变窄 |

行高：**保持无单位**（`body` 1.55、`.md pre` 1.5），随字号等比缩放；不给 `.msg__body` 覆写 `line-height`，保证三档行距手感一致。

### D2 CSS 变量 `--chat-font-size`，作用范围只限消息正文

- 变量声明在 `:root`（默认 `13px`，兜底首帧），运行时由 hook 写到 `document.documentElement`（与主题同一写入点）。
- **不用 `.pane--chat { font-size: ... }`**：那会让工具卡、`pane__header`、composer 全部跟着变，违反「只动消息正文」。
- 消费点只有一处新增规则：
  ```css
  .pane--chat .msg__body {
    font-size: var(--chat-font-size);
  }
  ```
  其余 md 子元素改为相对该字号的 `em`（见 D3）。消费者一律带 `.pane--chat` 前缀，因此**不会泄漏到右栏产物 / 任务清单里的 `.md`**（`ArtifactsPanel`、`TodoDock` 也渲染 markdown，必须保持 13px）——这也说明为什么不能直接改全局 `.md` 规则。

推荐做法：把「根变量写入」与「作用域消费」解耦 —— 变量全局唯一，消费永远带前缀。未来要加「产物区字号」只需换前缀。

### D3 哪些跟随、哪些不跟随

跟随（改成相对单位，中档精确等于现值）：

| 选择器                                                   | 现值      | 改法                               | 中档实际          |
| -------------------------------------------------------- | --------- | ---------------------------------- | ----------------- |
| `.pane--chat .msg__body`                                 | 继承 13px | `font-size: var(--chat-font-size)` | 13px              |
| `.md h1,h2,h3,h4`                                        | 14px      | `font-size: 1.077em`（=14/13）     | 14.0px            |
| `.md table`                                              | 12px      | `font-size: 0.923em`（=12/13）     | 12.0px            |
| `.md pre`                                                | 12px      | `font-size: 0.923em`               | 12.0px            |
| `.md :not(pre) > code`                                   | 12px      | `font-size: 0.923em`               | 12.0px            |
| `.md p/ul/ol/li/blockquote/th/td`、`.md-link`、`.md img` | 继承      | 不动                               | 12/13/15 自动跟随 |

不跟随（保持绝对 px，避免「整块 UI 一起胖」与等宽对齐错乱）：

- `.msg__role`（11px，562–567）、`.turn__meta`（11px，542–547）、`.msg__note`（11px，1015）、错误卡片 `.msg__error-*`（11–12.5px，967–994）
- 工具卡全体：`.tool-card__head/-status/-duration/-args/-output pre/-toggle/-empty`（11–12px，753–832）
- `.pane__header` / `.pane__badges` / `.badge`（11–13px）、`composer__input`（13px，1185）、右栏与侧栏全部

理由：这些是「壳信息」与等宽技术文本；跟随放大会让 800px 高的窗口一屏只剩两条消息，且 `.tool-card__output pre` 的 `max-height: 260px` 与行高假设要保持稳定。

### D4 数据模型

- `AppConfigView` 新增**必填** `chatFontSize: 'small' | 'medium' | 'large'`。
- 老配置兼容**用 zod default，不升 `CONFIG_VERSION`**：`z.enum(CHAT_FONT_SIZE_IDS).default('medium')`（照抄 `types.ts:26` 的 `permission.noUi` 做法）。这样不带该字段的 v2 配置一次 `safeParse` 就能过，不落 warning、不进入 §1.2(3) 的逐字段回退分支。`appConfigViewSchema.partial()` 与 `persistedConfigSchema` 都继承该 default，落盘时字段一定写出。
- `configPatchShape` 加可选枚举（**不带 default**，否则补丁语义被默认值污染）：
  ```ts
  chatFontSize: z.enum(CHAT_FONT_SIZE_IDS).optional(),
  ```
- `config-store`：`defaultConfigView()` 加 `chatFontSize: 'medium'`；`mergePatch()` 加
  ```ts
  if (patch.chatFontSize !== undefined)
    next.chatFontSize = normalizeChatFontSize(patch.chatFontSize)
  ```
  （与 `normalizeThemeId` 同风格：未知值 → `'medium'`；磁盘上的 `"huge"` 这类非法值由逐字段回退兜底为 `'medium'` 并记 warning。）
- `saveSettings`：**零改动**（`ConfigUpdateInput` 放宽后自动透传），只改 `SettingsPanel.save()` 里多传一个字段。

### D5 即时预览语义：**下拉 change 即时生效**，保存后持久化

- 理由：字号是纯视觉、零副作用（不像 `piCommand`/`permission` 要等子进程重启），必须在中/大之间来回切才能判断；「先保存再看效果」等于盲选。主题下拉的说明文案本来就是「立即生效并持久化」（`SettingsPanel.tsx:264`），字号沿同一语义更一致。
- 实现（**单一 DOM 写入者**，避免面板与 App 抢变量）：
  1. `useAppliedChatFont(size)` 仍在 `App.tsx` 调一次，写入 `--chat-font-size`；
  2. 面板 onChange 只把草稿写进 `appStore.chatFontPreview`（新增字段 + setter），App 计算
     `const effectiveChatFont = chatFontPreview ?? config?.chatFontSize`；
  3. 落定 / 回滚：
     - `save()` 成功后（`saveSettings` 返回非 `undefined`）调 `setChatFontPreview(undefined)` —— 此时 config 已等于草稿，视觉无跳变；
     - 关闭面板时回滚：`App.tsx` 的 `<details>` 加 `onToggle`，`!open` 时 `setChatFontPreview(undefined)`（**不能靠 unmount / effect cleanup**，`<details>` 关闭不卸载子组件）。
- 备选（不推荐）：仅保存后生效。实现最省事（无需 preview 通道），但三档变盲选，且与主题语义不一致。

---

## 3. 落地清单（按文件，标注 breaking）

### 3.1 新增 `src/shared/contracts/chat-font.ts`（单一真源，照 `theme.ts` 的结构）

```ts
export const CHAT_FONT_SIZE_IDS = ['small', 'medium', 'large'] as const
export type ChatFontSizeId = (typeof CHAT_FONT_SIZE_IDS)[number]

export interface ChatFontSizeDefinition {
  id: ChatFontSizeId
  label: string
  px: number
}

export const CHAT_FONT_SIZES: readonly ChatFontSizeDefinition[] = [
  { id: 'small', label: '小', px: 12 },
  { id: 'medium', label: '中', px: 13 },
  { id: 'large', label: '大', px: 15 }
]
export const DEFAULT_CHAT_FONT_SIZE: ChatFontSizeId = 'medium'

/** 未知值回落默认（主进程归一 + 设置页回填都用它） */
export function normalizeChatFontSize(value: unknown): ChatFontSizeId

/** { '--chat-font-size': '13px' }（hook 直接 for..of setProperty，与 paletteToCssVars 同构） */
export function chatFontCssVars(id: string | undefined): Record<string, string>
```

为什么不并进 `theme.ts`：主题是「颜色集合」，字号是「排版档位」，生命周期不同（字号不随 `prefers-color-scheme` 重算），混在一起会让 `resolveTheme` 承担无关参数。

### 3.2 新增 `src/renderer/lib/chat-font.ts`

```ts
/** 把字号档位写到 <html> 的 --chat-font-size；undefined 时不写（首帧靠样式表 13px 兜底） */
export function useAppliedChatFont(size: string | undefined): void
```

实现照 `theme.ts:14–46`：`useEffect` + `chatFontCssVars` + `root.style.setProperty`，依赖 `[size]`，无媒体查询监听。

### 3.3 修改清单

| 文件                                               | 位置              | 改法                                                                                                                                                                                                                                                                              |
| -------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/contracts/types.ts`                    | 36–47             | 加 import（与 43 行 `THEME_IDS` 同处）；在 `theme` 后加 `chatFontSize: z.enum(CHAT_FONT_SIZE_IDS).default('medium')`，注释「A44：老配置缺字段按 default 补，不升 CONFIG_VERSION」                                                                                                 |
| `src/shared/contracts/schemas.ts`                  | 201–214           | `configPatchShape` 加 `chatFontSize: z.enum(CHAT_FONT_SIZE_IDS).optional()`（放在 210 行 `theme` 之后）                                                                                                                                                                           |
| `src/main/services/config-store.ts`                | 10 import / 62–79 | import `normalizeChatFontSize`；`defaultConfigView()` 加 `chatFontSize: 'medium'`                                                                                                                                                                                                 |
| 同上                                               | 208–241           | `mergePatch()` 加 D4 那一行归一；`cloneView`（248–255）标量自动带出，无需改                                                                                                                                                                                                       |
| `src/renderer/app/styles.css`                      | 11–58 `:root`     | 加 `--chat-font-size: 13px;`（放 `--sans` 附近，注释「A44：对话正文档位，运行时由 useAppliedChatFont 覆盖」）                                                                                                                                                                     |
| 同上                                               | 622               | `.md h1..h4` `14px` → `1.077em`                                                                                                                                                                                                                                                   |
| 同上                                               | 629               | `.md table` `12px` → `0.923em`                                                                                                                                                                                                                                                    |
| 同上                                               | 653               | `.md pre` `12px` → `0.923em`                                                                                                                                                                                                                                                      |
| 同上                                               | 662               | `.md :not(pre) > code` `12px` → `0.923em`                                                                                                                                                                                                                                         |
| 同上                                               | 568–571 之后      | 新增 `.pane--chat .msg__body { font-size: var(--chat-font-size); }`（**不要**给 `.md` 或 `.pane--chat` 本身设 font-size）                                                                                                                                                         |
| `src/renderer/lib/theme.ts`                        | —                 | 不动（单一职责）                                                                                                                                                                                                                                                                  |
| `src/renderer/stores/appStore.ts`                  | 23 / 100 附近     | 加 `chatFontPreview?: ChatFontSizeId` + `setChatFontPreview`                                                                                                                                                                                                                      |
| `src/renderer/app/App.tsx`                         | 37–40 import；66  | 加 `useAppliedChatFont(chatFontPreview ?? config?.chatFontSize)`                                                                                                                                                                                                                  |
| 同上                                               | 363–368           | `<details className="settings-toggle" onToggle={...}>`：关闭时清 preview                                                                                                                                                                                                          |
| `src/renderer/features/settings/SettingsPanel.tsx` | 72 后             | 加 `const [chatFontSize, setChatFontSize] = useState<AppConfigView['chatFontSize']>(config.chatFontSize)`                                                                                                                                                                         |
| 同上                                               | 89–100            | 同步块加 `setChatFontSize(config.chatFontSize)`                                                                                                                                                                                                                                   |
| 同上                                               | 132 后            | `save()` 补 `chatFontSize`；`await saveSettings(...)` 返回非 `undefined` 后 `setChatFontPreview(undefined)`                                                                                                                                                                       |
| 同上                                               | 246–265 之后      | 新增一行「对话字体大小」`<select id="chat-font-size" data-testid="settings-chat-font-size">`，选项来自 `CHAT_FONT_SIZES`（`小 (12px) / 中 (13px) / 大 (15px)`），onChange 同时 `setChatFontSize` + `setChatFontPreview`；说明文案：「只影响对话正文；切换即时预览，点保存后记住」 |
| `src/renderer/features/chat/Conversation.tsx`      | 223               | `cacheKey={task.id}` → 见风险 R2                                                                                                                                                                                                                                                  |

不新增 IPC 通道、不改 preload、不改 `config:update` handler（`src/main/ipc/handlers.ts:1044` 走 `configUpdateInputSchema`）。

### 3.4 Breaking / 风险

- **B1 类型强制**：`AppConfigView` 加必填字段后，手写视图字面量必须补 `chatFontSize`：`tests/unit/bridge-probe.test.ts:10–20`、`tests/unit/renderer-actions.test.ts:71–83`、`tests/unit/config-store.test.ts:30–40 / 75–120 / 145–155`。否则 `typecheck` 红。
- **B2 截图**：设置面板多一行 → `docs/screenshots/settings-*.png` / `app-*.png` 等整窗截图会变（`settings-layout` / `theme` / `models-manager` 的 E2E 会重写 `docs/screenshots/*.png`，按既有惯例提交前 `git checkout -- docs/screenshots` 剔除二进制 churn 并单独说明）。对话区中档字号不变，聊天截图不应有差异 —— 可作为「中档零回归」的旁证。
- **B3 落盘**：`userData/config.json` 多出 `"chatFontSize": "medium"`，版本仍为 2。
- **R1（风险）间距**：`.md p/ul/ol/blockquote { margin: 6px 0 }`（599–604）保持绝对 px。大档下相对间距略紧、小档略松，可接受；后续若嫌大档拥挤，改 `0.46em`（=6/13）即可（本方案不做，避免扩大改动面）。
- **R2（风险，建议一并处理）虚拟滚动高度缓存**：`lib/use-virtual-timeline.ts:79` 用 `cacheKey` 取 `turnHeightCache`，`Conversation.tsx:223` 传 `task.id`。换字号后**已卸载轮次**的缓存高度过期，几何可能抖动/错位一屏。改法：把 cacheKey 拼成 `task.id + '#' + 当前档位`（Conversation 自己从 store 读 config + preview 即可，不必层层传参）。`ResizeObserver`（`use-virtual-timeline.ts:221/237`）会重测已挂载轮次，所以是「抖动」而非「内容错乱」，但不改会在 E2E 里表现为偶发滚动跳动。
- **R3（已知，不修）** 旧客户端读新 config.json：`persistedConfigSchema` 是 `.strict()`，`chatFontSize` 在旧版属未知键 → 旧版走逐字段回退并落 warning，仍可用。兼容性只保证「新读旧」。

---

## 4. 测试矩阵

### 4.1 单测

| 编号 | 文件                                                | 用例                    | 断言                                                                                                                                                                                                  |
| ---- | --------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1   | `tests/unit/chat-font.test.ts`（新增）              | 注册表完整性            | `CHAT_FONT_SIZES.map(s=>s.px)` = `[12,13,15]`；`medium === 13`（锁死「中档=现值」）；id 全覆盖 `CHAT_FONT_SIZE_IDS`；label 无重复                                                                     |
| U2   | 同上                                                | `normalizeChatFontSize` | `'large'`→`'large'`；`'huge'` / `''` / `undefined` / `42` → `'medium'`；`'LARGE'`→`'medium'`（与 theme 的严格风格一致）                                                                               |
| U3   | 同上                                                | `chatFontCssVars`       | `'small'`→`{'--chat-font-size':'12px'}`；`undefined` 的行为在签名注释写死（建议 → `{}`，不写变量）                                                                                                    |
| U4   | `tests/unit/config-store.test.ts`                   | 默认值                  | `getConfigView().chatFontSize === 'medium'`                                                                                                                                                           |
| U5   | 同上                                                | 老配置迁移              | 裸对象 `{ piCommand:'pi', maxActiveSessions:2 }`（无版本、无 chatFontSize）→ 结果 `'medium'` 且 **warnings 为空**（证明走 zod default 而非回退分支）                                                  |
| U6   | 同上                                                | 非法值回落              | 磁盘写 `{"version":2,"config":{...,"chatFontSize":"huge"}}` → `'medium'`，`lastLoadWarning()` 含 `chatFontSize`                                                                                       |
| U7   | 同上                                                | 写入往返                | `update({ chatFontSize:'large' })` → 视图 `'large'`、磁盘 `'large'`、重开 store 仍 `'large'`；再 `update({})` 后仍 `'large'`（不清零）                                                                |
| U8   | `tests/unit/channels.test.ts`                       | 补丁 schema             | `configUpdateInputSchema.safeParse({chatFontSize:'large'}).success === true`；`'huge'` / `'LARGE'` 为 false；未知键仍被 strict 拒绝                                                                   |
| U9   | `tests/unit/renderer-actions.test.ts`               | `saveSettings` 透传     | fake api 收到 `{chatFontSize:'small'}`；`setConfig` 被调用一次并带返回视图                                                                                                                            |
| U10  | `tests/unit/chat-font-hook.test.tsx`（可选，jsdom） | hook 写变量             | `renderHook(() => useAppliedChatFont('large'))` → `document.documentElement.style.getPropertyValue('--chat-font-size') === '15px'`；`rerender(undefined)` 不改写；unmount 不清理（与 theme 语义一致） |

### 4.2 设置页渲染测试（可在 E2E 内覆盖，不必新建组件单测）

| 编号 | 断言                                                                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------------ |
| S1   | `[data-testid="settings-chat-font-size"]` 存在，`option` 恰好 3 个且 `value` 顺序为 small / medium / large         |
| S2   | 初始 `value` 等于 `config.chatFontSize`；外部 config 变化后回填（验证同步块）                                      |
| S3   | 切换后（未保存）`.pane--chat .msg__body` 的 computed font-size 已变（即时预览）；关闭 `<details>` 后回到已保存档位 |
| S4   | 点保存 → banner「设置已保存」+ 重新展开面板值不变（持久化）                                                        |

### 4.3 E2E（新增 `tests/e2e/chat-font.e2e.test.ts`，用 `mock-pi.mjs` 造出带 markdown 的对话）

1. 打开设置 → `selectOption('[data-testid="settings-chat-font-size"]', 'small')`
2. 断言 computed：`.pane--chat .msg__body` → `12px`；`.md pre` → `11.08px`（0.923×12，允许 ±0.3px 容差）；`.md h1` → `12.92px`；`.msg__role` → `11px`（不跟随）；右栏产物里的 `.md` → `13px`（不泄漏）
3. 保存 → 重载页面 / 重启 Electron → 仍为 `12px`
4. medium → `13px`，`.md pre` `12px`，`.md h1` `14px`（**中档零回归基准**）
5. large → `15px`，`.md pre` `13.85px`，`.md h1` `16.15px`
6. 切到 large 后不保存、直接关闭面板 → 回到 `13px`
7. 截图 `docs/screenshots/chat-font-{small,medium,large}.png`（人工复核）

---

## 5. 验收标准

1. `typecheck` / `lint` / `test:unit` / `test:e2e` 全绿；U1–U9（+U10）、S1–S4、E2E 第 1–6 步全过。
2. **中档零回归**：`medium` 下 `.pane--chat .msg__body` computed 为 `13px`，`.md h1` `14px`、`.md pre` / `table` / 行内 code `12px`；聊天区截图与改动前一致。
3. 三档切换即时可见，且**只**影响 `.pane--chat` 消息正文；侧栏、顶栏、右栏（含右栏 markdown 产物与任务清单）、工具卡、`msg__role`、时间戳、composer 输入框字号全部不变（E2E 断言 + 人工截图核对）。
4. `config.json` 出现 `chatFontSize`；缺失/非法值均回落 `medium` 且不破坏其他字段（U5–U7）。
5. 设置页新增一行在 1280×800 / 1920×1080 下无横向溢出、保存按钮仍可点击（复用 `settings-layout.e2e.test.ts` 的既有断言）。
6. 换档后滚动位置不跳变（若 R2 未处理，需在 PR 说明中列为已知限制）。

---

## 6. 实现偏差与已知限制

1. **设置页不存 `chatFontSize` 草稿**，改为派生 `chatFontPreview ?? config.chatFontSize`。
   E2E 抓到草稿方案的真实缺陷：「切档 → 不保存 → 关闭面板 → 重新展开」时下拉显示残留值，
   与生效值不一致（`<details>` 关闭只是 `display:none`，组件不卸载，草稿不会自愈）。
2. **`--chat-font-size` 加入 `tests/unit/styles-theme-vars.test.ts` 的 exempt 名单**（非主题色变量）。
3. **行内 code 的 em 复合**：`.md :not(pre) > code { font-size: .923em }` 在表格 / 标题内会二次复合
   （表格内 13×0.923² ≈ 11.08px，旧值 12px）。已补两条还原规则（`.md table code { 1em }`、
   `.md h1..h4 code { .857em }`），并由 E2E 断言守住中档 12px。
4. **已知限制：换档会把虚拟滚动回到底部**。`cacheKey` 变化命中「会话切换」语义
   （`use-virtual-timeline.ts` 清锚点 + `applyFollowing(true)`），在历史位置切档预览会被拉到底部。
   方向可接受（看最新消息的新字号），但与「滚动位置不跳变」有张力。
