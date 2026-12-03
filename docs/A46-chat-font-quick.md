# 对话头部字号快捷档位 — 设计方案（A46）

状态：待实现（本文件只有设计，不含代码）
前置：A44（对话字体三档 12 / 13 / 15px，入口只有设置页下拉）
范围：renderer 层。**不新增 IPC**；`styles.css` **只新增规则**（不改既有声明）。

---

## 0. 背景与目标

A44 已把字号做成可配置项，但入口埋在底部 `设置 → 对话字体大小`（`<details>` 折叠面板内）。用户的真实诉求是「在已经打开的对话框里直接调」——读长回复嫌小、切回看结构嫌大，需要**一次点击、不离开对话**。

目标（可验收）：

1. 对话头部出现字号快捷控件，**一次点击**完成切换并**持久化**；
2. 与设置页下拉**双向同步**，不产生第二套真源；
3. 不破坏 A44 的三条硬约束：唯一 DOM 写入者（`useAppliedChatFont`）、只影响 `.pane--chat` 消息正文、中档 13px 零回归；
4. 1280 宽（默认窗口）头部不横向溢出。

---

## 1. 调研结论（现状事实，含行号）

### 1.1 字号链路（A44 已就位，A46 只需换入口）

| 环节            | 位置                                                                                | 事实                                                                                                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 注册表          | `src/shared/contracts/chat-font.ts`                                                 | `CHAT_FONT_SIZES = [small 12, medium 13, large 15]`；`normalizeChatFontSize` 未知值 → `medium`；`chatFontCssVars` 出 `{ '--chat-font-size': '13px' }`                                                                                       |
| 唯一 DOM 写入者 | `src/renderer/lib/chat-font.ts`                                                     | `useAppliedChatFont(size)` 只写 `<html>` 的 `--chat-font-size`，卸载不清理；`undefined` 直接 return                                                                                                                                         |
| 调用点          | `src/renderer/app/App.tsx:89-92`                                                    | `useAppliedChatFont(chatFontPreview ?? config?.chatFontSize)`                                                                                                                                                                               |
| 预览通道        | `src/renderer/stores/appStore.ts:31-32, 101, 113-115`                               | `chatFontPreview: ChatFontSizeId \| undefined` + setter；语义「面板里未保存的预览」                                                                                                                                                         |
| 面板显示值      | `src/renderer/features/settings/SettingsPanel.tsx:86-87`                            | `chatFontPreview ?? config.chatFontSize`                                                                                                                                                                                                    |
| 面板切档        | 同上 `306-315`                                                                      | `select[data-testid="settings-chat-font-size"]` 的 onChange **只写预览**，不落盘                                                                                                                                                            |
| 面板落定        | 同上 `122-168`                                                                      | `save()` → `saveSettings({... chatFontSize})`，成功后 `setChatFontPreview(undefined)`                                                                                                                                                       |
| 关闭面板回滚    | `src/renderer/app/App.tsx:400-406`                                                  | `<details onToggle>` 关闭时清预览（`<details>` 关闭只是 `display:none`，组件不卸载）                                                                                                                                                        |
| 唯一配置出口    | `src/renderer/lib/actions.ts:532-546`                                               | `saveSettings(patch, deps)` → `api.config.update` → `setConfig` → banner「设置已保存」                                                                                                                                                      |
| 补丁 schema     | `src/shared/contracts/schemas.ts:184-215`                                           | `configPatchShape` 全部 `.optional()`，`chatFontSize: z.enum([...CHAT_FONT_SIZE_IDS]).optional()` → **`saveSettings({ chatFontSize })` 是合法最小补丁**，主进程 `mergePatch` 只改这一个字段                                                 |
| 头部结构        | `src/renderer/features/chat/Conversation.tsx:167-200`                               | `.pane__header` → `.pane__title` + `.pane__badges`；badges 内：`StatsBadges`(tokens/cost/上下文) + `ModelSwitcher`(`<details class="model-switch">`) + `ForkMenu`(`<details class="fork-menu">`)；`task === undefined` 时 badges 整体不渲染 |
| 头部样式        | `src/renderer/app/styles.css:196-236`                                               | `.pane__header{display:flex; justify-content:space-between; gap:8px; padding:10px 12px; min-height:44px}`；`.pane__title{min-width:0}`；`.pane__badges{display:flex; gap:6px; flex:0 0 auto}`                                               |
| 徽标样式        | 同上 `246-254` / `1539-1547`                                                        | `.badge{padding:2px 8px; font-size:11px; border-radius:999px}`；`.badge--button` 是 `<summary>` 专用（去 marker）                                                                                                                           |
| 弹层样式        | 同上 `1559-1578`                                                                    | `.model-switch__body` 绝对定位 `right:0; top:calc(100%+6px)`，`min-width:260px`，`z-index:20`                                                                                                                                               |
| 布局宽度        | 同上 `134-150`                                                                      | `grid-template-columns: 268px minmax(0,1fr) 312px`；`@media (max-width:1320px)` → `236px / 1fr / 268px`                                                                                                                                     |
| 窗口约束        | `src/main/window.ts:142-145`                                                        | 默认 `1280×820`，**`minWidth: 940`**                                                                                                                                                                                                        |
| 虚拟滚动键      | `src/renderer/features/chat/Conversation.tsx:110-117`                               | `timelineCacheKey = ${task.id}#${chatFontLevel}`（A44 R2：换档即换高度缓存）                                                                                                                                                                |
| 换键语义        | `src/renderer/lib/use-virtual-timeline.ts:34-37, 200-207`                           | `cacheKey` 变化 = 「会话切换」：清锚点/跳转 → `applyFollowing(true)` → **回到底部**                                                                                                                                                         |
| 既有测试        | `tests/unit/chat-font.test.ts`（U1–U3）、`tests/e2e/chat-font.e2e.test.ts`（S1–S8） | 单测只守数据；E2E 用 computed style 守三档与「未保存回滚 / 保存后持久化」                                                                                                                                                                   |

### 1.2 头部宽度口径（1280 默认窗口）

中栏宽 = `1280 − 236 − 268 = 776px`，减 `.pane__header` 左右 padding 24 → **752px 可用**，由「标题 + 徽标组」分。

徽标组粗估（11px 字号；CJK≈11px/字，拉丁≈5.6px/字符，`padding:2px 8px` + 1px 边框）：

| 徽标                                                 | 估算宽度       | 依据                            |
| ---------------------------------------------------- | -------------- | ------------------------------- |
| `stats-tokens`（含 `(in … · out … · cache …)` 明细） | 250–280px      | `Conversation.tsx:320-350` 文本 |
| `stats-cost`                                         | ≈50px          | `$0.02`                         |
| `stats-context`                                      | ≈75px          | `上下文 42%`                    |
| `model-switch`（`claude-sonnet-4-5 · high`）         | ≈140px         | `Conversation.tsx:376-380`      |
| `fork-menu`（`分叉`）                                | ≈40px          | —                               |
| 4 个 gap                                             | 24px           | `.pane__badges{gap:6px}`        |
| **合计**                                             | **≈560–590px** | 留 ≈160–190px 给标题            |

> 结论：1280 下新增 ≤80px 控件后标题仍有 ≈80–110px（`.pane__title{min-width:0}` + `h2` 省略号已具备）；**940（minWidth）下中栏仅 436px，现有徽标已经超宽**（现状缺陷，见 §8 R2），A46 不能加剧它 → 窄窗降级策略见 Q5/D5。

---

## 2. 八问速答

| #   | 问题                               | 结论                                                                                                                      | 详见 |
| --- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---- |
| Q1  | UI 形态                            | **三段分段控件（小/中/大）**，总宽 ≤80px                                                                                  | D1   |
| Q2  | 是否点一下即持久化                 | **是**：乐观预览 + 后台合流落盘 + 失败回滚；不 debounce                                                                   | D2   |
| Q3  | 唯一真源                           | `chatFontPreview ?? config.chatFontSize ?? medium`，抽成 `selectChatFontLevel` 三处共用                                   | D3   |
| Q4  | 可访问性 / testid                  | `role="group"` + `aria-label` + 每段 `aria-pressed` + `title`；`chat-font-quick` / `chat-font-quick-{small,medium,large}` | D4   |
| Q5  | ≤1100 窄窗                         | **隐藏控件**（设置面板仍是保底路径），不做第二套交互                                                                      | D5   |
| Q6  | `task === undefined` 空态          | **不显示**（沿用 `.pane__badges` 既有分支）；有任务但零消息 → 显示                                                        | D6   |
| Q7  | 换档触发 `timelineCacheKey` → 回底 | **本期不修**（沿用 A44 §6.4 已知限制），给出可选补丁 P1 与放弃条件                                                        | D7   |
| Q8  | 测试矩阵                           | 新增 U4–U10、E2E Q1–Q7                                                                                                    | §6   |

---

## 3. 设计决策（含否决理由）

### D1 UI 形态：三段分段控件（小 / 中 / 大）

```
[ 小 | 中 | 大 ]     ← 放进 .pane__badges，位置在 StatsBadges 之前
```

**选它**：

1. **一次点击完成**，且**当前档位常驻可见**（`aria-pressed` 高亮）。字号是「三选一」的离散状态，用户需要知道「我现在在哪一档」——分段控件天然表达状态，循环按钮不表达。
2. 三段直接映射三个档位（**绝对语义**），不存在「再点一次才到目标」的二段操作。
3. 文案复用 `CHAT_FONT_SIZES[].label`（小/中/大），与设置页下拉选项**同一份数据**，不会漂移；`title` 里带 px，便于对齐设置页的「小 (12px)」。
4. 键盘可达性天然满足：三个原生 `<button>`，Tab 可达、Enter/Space 触发。

**宽度预算**（硬约束 ≤80px）：

| 项                                    | 值                     |
| ------------------------------------- | ---------------------- |
| 每段文字                              | CJK 11px ≈ 11px        |
| 每段 padding                          | `2px 6px` → +12px      |
| 每段宽                                | ≈23px                  |
| 3 段 + 2 条分隔线（1px）+ 外框（2px） | 69 + 2 + 2 = **≈73px** |
| 加 `.pane__badges{gap:6px}`           | **≈79px**              |

**否决**：

| 方案                                                                                      | 宽度       | 否决理由                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单按钮循环（点一次切下一档）                                                              | ≈40px      | 省 40px 但**不显示状态**（只显示当前值，无法一眼看出还有几档）；误点多一次就多一次落盘写；与「三选一」语义不匹配                                                                                        |
| `<details>` 弹出层（`<summary>` 显示当前档 + 3 个选项）                                   | ≈44px 收起 | **两次点击**；`.model-switch__body` 是 `min-width:260px` 的绝对定位层，为 3 个 23px 的按钮开 260px 弹层会盖住时间线顶部；交互模型与 `model-switch`（表单 + 应用按钮）不同，无法复用；代码量与测试面最大 |
| 放进 Composer 工具行（`composer__actions` 已有 agent/state/compact/pick-file/abort/send） | —          | 那里已 6 个控件，「字号」与「发送/中止」语义层级不同；且**两处放置 = 两套 E2E**，收益仅「头部更空」                                                                                                     |
| 顶栏 `.app__bar`                                                                          | —          | 顶栏是应用级（模型管理入口），字号是会话级观感；且顶栏已有 `margin-left:auto` 的 badge，插进去会打乱右对齐                                                                                              |

### D2 点一下即持久化：乐观预览 + 合流落盘 + 失败回滚（不 debounce）

**决策：是，点一下即落盘。** 否则「点完切走/关窗口就丢」，与控件摆在对话里的直觉冲突（对话里没有「保存」按钮，用户不会想到还要去设置页按保存）。

时序（一次点击）：

```
click(id)
  ├─ 若已是当前档位 → 直接 return（无写盘，U10）
  ├─ setChatFontPreview(id)            ← 乐观：App 的 useAppliedChatFont 立刻改 CSS 变量
  └─ queue.request(id)                 ← 后台落盘
        write: saveSettings({ chatFontSize: id }, { silent: true })
          ├─ ok   → setConfig(view)；若 preview 仍 === id → setChatFontPreview(undefined)
          └─ fail → reportError（既有 error banner）；若 preview 仍 === id → 清空（= 回滚到已落盘值）
```

要点与理由：

1. **乐观更新，不等 IPC 返回**。`--chat-font-size` 是纯视觉变量，写错的代价只是「等一下弹回来」；等返回再变会让点击到视觉反馈之间出现一帧 IPC 延迟（`config:update` 要落盘）。
2. **与 `chatFontPreview` 的关系**：预览通道的含义从「面板里未保存的草稿」扩成「**UI 已生效、尚未被持久化确认**的值」。落盘成功即清空（此时 `config.chatFontSize === preview`，视觉零跳变，与 A44 的 `SettingsPanel.save()` 同一手法）；落盘失败也清空（回到 `config`，即最后持久化值）→ **界面永远不会显示一个没写进磁盘的值**。
3. **连点竞态**：不做 debounce（会引入定时器状态、延迟落盘、E2E 还得等定时器）。改用**合流队列**（`createChatFontSaveQueue`）：
   - 无在途写 → 立即写；
   - 有在途写 → 只记住**最新** id（覆盖，不排队），在途写结束后若 latest 与刚写值不同再写一次；
   - 因此「连点 5 次」最多 2 次写盘，且**最后一次点击一定胜出**（last-write-wins），也不会出现「旧响应后到把 config 写回旧值」（同一时刻只有一个在途写）。
   - 失败 → 丢弃 latest、结束队列（不重试：`config:update` 失败通常是校验/磁盘问题，重试只会刷屏 banner）。
4. **失败提示**：复用 `saveSettings` 内的 `reportError` → `ErrorBanner`（`src/renderer/app/ErrorBanner.tsx:17` 的 `data-testid="error-banner"`）。不新造 toast。
5. **不弹「设置已保存」**：`saveSettings` 默认每次成功 push info banner（`actions.ts:544`），字号连点会刷屏。给 `saveSettings` 加可选 `silent?: boolean`，快捷控件传 `silent: true`；设置页保存仍走默认（既有 E2E 断言「设置已保存」不受影响）。
6. **不新增 IPC**：`configPatchShape.chatFontSize` 已存在，`saveSettings({ chatFontSize })` 就是最小合法补丁（`schemas.ts:184-215` + `config-store.mergePatch`）。

**否决**：

- **等返回再改 UI**：一帧延迟 + 失败时 UI 从没变过，用户不知道点中了没有。
- **debounce 200ms**：连点场景收益被合流队列覆盖，却引入「关窗口时挂起的写丢失」窗口期。
- **每次点击直接 `api.config.update`**：绕过 `saveSettings` 会破坏「config:update 唯一出口」（`setConfig` 与错误上报都在那里）。

### D3 唯一真源：抽 `selectChatFontLevel`

现状三处各写一遍：`App.tsx:92`（`preview ?? config`）、`SettingsPanel.tsx:87`（同）、`Conversation.tsx:116`（三段落）。A46 再加一个消费点后就有四份，容易漂移。

**决策**：在 `stores/appStore.ts` 导出纯选择器，四个消费点共用：

```ts
export function selectChatFontLevel(
  state: Pick<AppStore, 'chatFontPreview' | 'config'>
): ChatFontSizeId {
  return state.chatFontPreview ?? state.config?.chatFontSize ?? DEFAULT_CHAT_FONT_SIZE
}
```

- 头部显示值 = `chatFontPreview ?? config.chatFontSize`（+ 默认兜底）→ **与设置页下拉显示值、与 DOM 变量来源完全同源**，因此「双向同步」不是靠事件对齐，而是**同一表达式**。
- **设置页有未保存 preview 时，头部显示 preview**（不是已保存值）。这是刻意的：preview 已经是屏幕上的真实字号，头部若显示别的值就是自相矛盾。
- 反向：点头部 → 写 preview + 落盘 → 面板下拉（`preview ?? config`）自动跟着变；面板里已有的未保存 preview 会被覆盖并立即落盘（用户意图更明确，见 §8 R4）。
- 保留 `useAppliedChatFont` 的 `undefined → 不写` 分支不动（它是「尚未配置」的契约，样式表 `:root` 已有 13px 兜底）；App 传 selector 结果后首个 render 会写 `13px`，与 `:root` 默认值相同，**无闪变**。

### D4 可访问性与 testid

```tsx
<div
  className="chat-font-quick"
  role="group"
  aria-label="对话字体大小"
  data-testid="chat-font-quick"
>
  {CHAT_FONT_SIZES.map((size) => (
    <button
      key={size.id}
      type="button"
      className="chat-font-quick__btn"
      data-testid={`chat-font-quick-${size.id}`}
      aria-pressed={level === size.id}
      title={`对话字体：${size.label}（${size.px}px）`}
      onClick={() => {
        onSetChatFont(size.id)
      }}
    >
      {size.label}
    </button>
  ))}
</div>
```

- `role="group"` + `aria-label`：读屏播报「对话字体大小 分组」。**不用 `role="radiogroup"`**：那要求实现 roving tabindex + 方向键切换（ARIA APG），而三个 `<button aria-pressed>` 用原生 Tab 就能完整操作，代码与测试面小得多（否决理由：为 3 个按钮手写方向键状态机，收益是「语义更准」，风险是「键盘陷阱 + 新单测」）。
- `aria-pressed` 而非 `aria-current`：这是「三态开关组」，不是导航定位。
- `title` 带 px：补足「小」到底多小的信息，与设置页 `小 (12px)` 对齐；不做 tooltip 组件。
- `:focus-visible` 用**内嵌描边**（`outline-offset:-2px`）：容器 `overflow:hidden`，外描边会被裁掉。
- testid 命名固定为 `chat-font-quick` 与 `chat-font-quick-small|medium|large`（与 `CHAT_FONT_SIZES[].id` 一一对应，E2E 可直接用 id 拼）。

### D5 窄窗（≤1100px）：隐藏控件

事实（§1.2）：≤1100 时中栏 = `1100 − 236 − 268 = 596px`，可用 572px，而现有徽标已 560–590px + 新增 79px → 必然溢出（`.layout{overflow:hidden}` 会直接裁掉最右侧的「分叉」）。

**决策**：`@media (max-width: 1100px) { .chat-font-quick { display: none } }`（新增规则，不动既有声明）。

- 断点复用项目既有的 1100 断点（`styles.css:2953`、`3179` 的右栏窄窗规则），不引入新断点。
- 此时设置面板路径仍可用（它是全宽布局，与中栏宽度无关）。
- **否决「≤1100 降级为单按钮循环」**：需要第二套交互 + JS 媒体查询（项目现在没有任何 `matchMedia` 监听，主题/字号都刻意不监听）+ 双份 E2E，只覆盖 940–1100 这一小段；而该段头部本来就已经超宽，控件露出来也是被裁掉一半。
- **否决「≤1100 顺手隐藏 tokens 明细来腾地方」**：那是另一个产品决策（用户可能正需要看 token），超出 A46 边界 → 记入 §8 后续项（A47）。

### D6 `task === undefined` 空态：不显示

`.pane__badges` 在 `task === undefined` 时整体不渲染（`Conversation.tsx:173-200`），快捷控件放在该分支内 → 自动满足，无需额外判断。理由：无任务时对话区是「新建任务」空态（`EmptyState`），没有正文可调字号，出现一个无效控件只会增加噪声。

有任务但**零消息**时**显示**：用户可能想先定字号再开始读；且此时 `config` 必然已到达（`tasks` 来自 `session:list`，桥接 ok 后才有）。

### D7 换档触发 `timelineCacheKey` → 虚拟滚动回底：本期不处理

**事实链**：`timelineCacheKey` 含档位（A44 R2，为了不拿旧字号的高度去估算新字号）→ `use-virtual-timeline.ts:200-207` 把 `cacheKey` 变化当「会话切换」→ `applyFollowing(true)` → 下一帧 `scrollTop = scrollHeight - clientHeight`，**在历史位置切档会被拉到底部**。A44 §6.4 已把它记为已知限制。

**决策：接受，不在 A46 修**。理由：

1. **无损失场景占多数**：停在底部时（刚发完消息、正在看流式回复）切档，`scrollTop` 本来就等于目标值，**完全无感**；只有「上滚读历史时切档」才有损失。
2. **修复要动虚拟滚动核心**：`cacheKey` 同时承担「高度缓存隔离」与「滚动重置」两个职责。拆键（新增 `resetKey`）后换档不再清缓存，但**新键的缓存是空的** → 全轮次退回估算高度 → `measureMounted` 记锚点用的正是这份估算几何 → 还原位置可能偏差几十到几百 px（比「回到底部」更糟）。要做对必须再叠一层「按 px 比例搬迁缓存」（`carryTurnHeightCache(oldKey, newKey, 15/13)`）+ 旧几何快照，改动面远超本需求，且落在「可能引入新抖动」的高风险区。
3. 回到底部是**可逆且可预期**的动作（用户再滚回去），而滚动错位是「说不清哪里不对」的坏体验。

**可选补丁 P1（不在本期，独立 PR，需单独立项）**：

- `useVirtualTimeline` 增 `resetKey?: string`（默认 `cacheKey`，零破坏），`[cacheKey]` 那个 effect 改依赖 `resetKey`；
- `Conversation` 点击切档时先 `carryTurnHeightCache(oldKey, newKey, ratio)`（`ratio = toPx / fromPx`，`CHAT_FONT_SIZES` 里有 px），再改状态；
- 放弃条件（写死，避免烂尾）：E2E 显示「上滚 → 切档」后**首个可见轮次 id 改变**或 `scrollTop` 漂移 > 16px，则放弃 P1，保留本决策。

E2E 本期仍要断言「**在底部切档不产生空白/跳走**」（Q7），把无感场景钉住。

### D8 分层：Conversation 保持「无业务状态」

`Conversation` 现在只读 store、动作一律通过 props 上抛（`onSwitchModel` / `onFork` / `onCompact`）。A46 沿用：

- 新增 prop `onSetChatFont: (id: ChatFontSizeId) => void`（必填）；
- App 接线：`onSetChatFont={(id) => { void saveChatFontSize(id) }}`；
- 「写 preview + 合流落盘 + 失败回滚」全部在 `lib/actions.ts` 的 `saveChatFontSize` 里 → 可单测，组件里只剩一个 `onClick`。

---

## 4. 数据流

```
[click 大]
   │
   ├─(1) appStore.setChatFontPreview('large')          ← 乐观，同一 tick
   │        └─ App: selectChatFontLevel → 'large'
   │             └─ useAppliedChatFont → html{--chat-font-size:15px}
   │                  ├─ .pane--chat .msg__body 立刻 15px（唯一消费点，A44）
   │                  ├─ 头部控件 aria-pressed 移到「大」
   │                  ├─ 设置页 select（若面板开着）显示「大」
   │                  └─ Conversation: timelineCacheKey 变 → 换高度缓存（→ 回底，D7）
   │
   ├─(2) chatFontSaveQueue.request('large')
   │        └─ saveSettings({ chatFontSize:'large' }, { silent:true })
   │             ├─ ok:   api.config.update → 主进程 mergePatch → 落盘 config.json
   │             │        → setConfig(view) → config.chatFontSize='large'
   │             │        → preview 仍==='large' ? 清空 : 保留（更新的点击）
   │             └─ fail: reportError → error banner；preview 仍==='large' ? 清空（回滚）
   │
   └─(3) 后续点击走「合流」：在途期间只更新 latest，写完再补一次
```

**真源与派生**：磁盘 `config.json` 是持久真源；`config`（store）是它的内存视图；`chatFontPreview` 是「已生效未确认」的短暂覆盖层；`--chat-font-size` 是唯一渲染产物。

---

## 5. 按文件落地清单（标注 breaking）

### 5.1 新增文件

| 文件                                 | 内容                                                                                                                                                                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/renderer/lib/chat-font-save.ts` | `createChatFontSaveQueue(write: (id) => Promise<boolean>)`：返回 `{ request(id): Promise<void>; idle(): Promise<void> }`。**纯 TS、无 React、无 store 依赖**（便于单测直接构造）。注释写「为什么合流而不是 debounce / 排队」 |

### 5.2 修改文件

| #   | 文件                                               | 位置                                 | 改法                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | breaking                                                                                                                                  |
| --- | -------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `src/renderer/stores/appStore.ts`                  | 文件尾（`createAppStore` 之后）      | 新增导出 `selectChatFontLevel(state)`（`DEFAULT_CHAT_FONT_SIZE` 从 `shared/contracts/chat-font` import）；注释说明「头部/面板/DOM 变量共用，避免四份表达式漂移」                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 否（新增导出）                                                                                                                            |
| 2   | `src/renderer/lib/actions.ts`                      | `532-546`                            | `saveSettings(patch, deps: SaveSettingsOptions = {})`，`SaveSettingsOptions extends ActionDeps { silent?: boolean }`；`if (!deps.silent) pushBanner(...)`。**默认行为不变**（`ActionDeps` 是它的结构子集，既有调用点零改动）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 否（参数类型放宽，结构兼容）                                                                                                              |
| 3   | 同上                                               | 文件尾                               | 新增 `saveChatFontSize(id, deps: ActionDeps = {}): Promise<void>`：no-op 判定 → `setChatFontPreview(id)` → `queue.request(id)`；模块级 `const chatFontQueue = createChatFontSaveQueue(writer)`，writer 内 `saveSettings(..., { silent:true })` 并在 `preview === id` 时清空                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 否（新增导出）                                                                                                                            |
| 4   | `src/renderer/features/chat/Conversation.tsx`      | `110-117`                            | 三段落改为 `const chatFontLevel = useAppStore(selectChatFontLevel)`；`timelineCacheKey` 表达式不变（`#${chatFontLevel}`）；**A44 R2 注释保留**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 否                                                                                                                                        |
| 5   | 同上                                               | `37-72`（`ConversationProps`）       | 新增 `onSetChatFont: (id: ChatFontSizeId) => void`；import `CHAT_FONT_SIZES` 与 `ChatFontSizeId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | **是（TS）**：`ConversationProps` 新增必填字段。唯一调用方是 `App.tsx:336`，同批更新；无外部消费者、无 `Conversation` 单测 → 运行时零破坏 |
| 6   | 同上                                               | `167-201`                            | `.pane__badges` 内、`<StatsBadges/>` **之前**插入 `<ChatFontQuick level={chatFontLevel} onSet={onSetChatFont} />`；新增同文件子组件 `ChatFontQuick`（与 `StatsBadges` / `ModelSwitcher` 同风格，D4 结构）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 否                                                                                                                                        |
| 7   | `src/renderer/app/App.tsx`                         | `89-92`                              | 改为 `const chatFontLevel = useAppStore(selectChatFontLevel)` + `useAppliedChatFont(chatFontLevel)`（保留 A44 注释，补一句「首个 render 写 13px = 样式表默认值，无闪变」）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 否                                                                                                                                        |
| 8   | 同上                                               | `336-390`（`<Conversation …/>`）     | 新增 `onSetChatFont={(id) => { void saveChatFontSize(id) }}`；import 该 action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 否                                                                                                                                        |
| 9   | `src/renderer/features/settings/SettingsPanel.tsx` | `86-87`                              | 显示值改用 `selectChatFontLevel`（行为等价，去掉本地重复表达式）；`settings__note` 文案补「也可在对话头部一键切换」                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 否（等价重构 + 文案）                                                                                                                     |
| 10  | `src/renderer/app/styles.css`                      | 文件尾「A46」新区块                  | **只新增**：`.chat-font-quick`（`inline-flex; flex:0 0 auto; border:1px solid var(--border-strong); border-radius:999px; background:var(--bg-elevated); overflow:hidden`）、`.chat-font-quick__btn`（`padding:2px 6px; font-size:11px; line-height:16px; border:0; background:transparent; color:var(--text-faint); cursor:pointer`）、`+ .chat-font-quick__btn{border-left:1px solid var(--border)}`、`:hover{color:var(--text)}`、`[aria-pressed='true']{color:var(--text); background:var(--accent-dim)}`、`:focus-visible{outline:2px solid var(--accent); outline-offset:-2px}`，以及 `@media (max-width:1100px){ .chat-font-quick{display:none} }`。**不修改** `.pane__header` / `.pane__badges` / `.badge` 任何既有声明 | 否（只新增规则）                                                                                                                          |
| 11  | `tests/unit/chat-font.test.ts`                     | 追加 describe                        | U4（`selectChatFontLevel`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 否                                                                                                                                        |
| 12  | `tests/unit/chat-font-save.test.ts`                | 新增                                 | U5–U6（合流、失败丢弃）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 否                                                                                                                                        |
| 13  | `tests/unit/renderer-actions.test.ts`              | 追加                                 | U7–U10（成功清 preview、失败回滚 + banner、`silent` 不弹 banner、同值 no-op）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 否                                                                                                                                        |
| 14  | `tests/e2e/chat-font.e2e.test.ts`                  | 追加 `describe('A46：头部快捷档位')` | Q1–Q7                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 否                                                                                                                                        |

**明确不做**：不改 preload、不改 `src/main/**`、不改 `shared/contracts/**`（`chatFontSize` 补丁字段与三档注册表都已存在）。

---

## 6. 测试矩阵

### 6.1 单测（node 环境，纯函数 / 注入 api）

| 编号 | 文件                                  | 用例                         | 断言                                                                                                                                                  |
| ---- | ------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| U4   | `tests/unit/chat-font.test.ts`        | `selectChatFontLevel` 优先级 | `preview='large', config.chatFontSize='small'` → `'large'`；`preview=undefined` → `'small'`；`config=undefined` → `'medium'`（默认兜底，且不抛）      |
| U5   | `tests/unit/chat-font-save.test.ts`   | 连点合流                     | `write` 挂起时连发 `small, medium, large`：`write` 调用序列 = `['small','large']`（首次 + 最新，中间被覆盖）；每个 `request` 的 promise 都 resolve    |
| U6   | 同上                                  | 写失败丢弃队列               | 首次 `write` 返回 `false` 且期间有 latest → 不再调用 `write`；`idle()` resolve（不悬挂）                                                              |
| U7   | `tests/unit/renderer-actions.test.ts` | 成功路径                     | fake api 收到 `{ chatFontSize:'large' }`；调用前 `chatFontPreview==='large'`，成功后 `undefined`；`config.chatFontSize==='large'`；**无** info banner |
| U8   | 同上                                  | 失败回滚                     | api 返回 `{ok:false,error}` → `chatFontPreview` 清空（回到已保存值）、`config` 不变、`error-banner` 文本含错误码                                      |
| U9   | 同上                                  | `silent` 语义                | `saveSettings(patch)`（不传 silent）仍 push「设置已保存」（回归，保 E2E S8）；`saveSettings(patch,{silent:true})` 不 push                             |
| U10  | 同上                                  | 同值 no-op                   | 当前档位已等于点击值 → api **未被调用**、`setChatFontPreview` 未被调用                                                                                |

### 6.2 E2E（`tests/e2e/chat-font.e2e.test.ts`，复用现有 `beforeAll` 的 live 任务与 markdown 回复）

| 编号 | 场景             | 断言                                                                                                                                                                                                                  |
| ---- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1   | 控件存在与初始态 | `[data-testid="chat-font-quick"]` 可见；3 个按钮文本 = `小/中/大`；`chat-font-quick-medium` 的 `aria-pressed === 'true'`，其余 `'false'`；组容器 `role="group"` + `aria-label="对话字体大小"`                         |
| Q2   | 一次点击生效     | 点 `chat-font-quick-large` → `waitForFunction(--chat-font-size === '15px')`；`.pane--chat .msg__body` computed `15`；`.md h1` ≈ `16.15`（±0.1）；`aria-pressed` 转移到 large；`.msg__role` 仍 `11`（不跟随）          |
| Q3   | 点一下即持久化   | 不点任何「保存」，直接 `page.reload()` → `--chat-font-size === '15px'`；header 上 large 仍 `aria-pressed=true`；设置页 `settings-chat-font-size` 的 `inputValue() === 'large'`                                        |
| Q4   | 双向同步         | (a) header 点 `small` → 打开设置面板 → `inputValue()==='small'`；(b) 面板 `selectOption('large')`（仅预览）→ header 的 `aria-pressed` 已到 large（同一真源）；点保存 → 关闭面板 → header 仍 large                     |
| Q5   | 连点竞态（合流） | 依次快速点击 `small → large → small`（间隔 <100ms，不等待）→ `waitForFunction(--chat-font-size==='12px')`；随后 reload → 仍 `12px`（最后意图胜出且已落盘）                                                            |
| Q6   | 窄窗             | `setContentSize(1280, 800)`：控件可见，`getBoundingClientRect().right <= .pane__header 右边界`（不溢出），且组宽 ≤ 80px；`setContentSize(1024, 768)`：`expect(locator).toBeHidden()`（`display:none`）；恢复 1440×900 |
| Q7   | 底部切档无感     | 停在底部（`scroll-to-bottom` 不存在）时点 `large` → 300ms 后 `scroll-to-bottom` 仍不存在，且最后一条 `.msg-assistant` 的 boundingBox 与 `.pane__scroll` 视口相交（没被甩到顶部空白）                                  |

**不做 E2E 的两项及替代依据**：

- **空态（`task === undefined`）**：`.pane__badges` 的 `task === undefined` 分支已保证（`Conversation.tsx:173`），A46 只是往里加子节点 → 结构性保证；写 E2E 需要「取消选中任务」这条不存在于 UI 的路径。
- **失败路径**：renderer 侧无法从 E2E 注入 `api.config.update` 失败（preload 在进程启动时冻结）→ 由 U8 覆盖。

### 6.3 回归（必须全绿，无需新增）

- A44 既有 S1–S8（三档 computed、只影响正文、未保存回滚、保存后持久化）；
- `settings-layout` / `theme` / `models-manager`（头部多一个控件后整窗截图会变，按惯例提交前 `git checkout -- docs/screenshots` 剔除二进制 churn）；
- `virtual-scroll`（`timelineCacheKey` 表达式未变，D7 不改 hook）。

---

## 7. 验收标准

1. `typecheck` / `lint` / `test:unit` / `test:e2e` 全绿；新增 U4–U10、Q1–Q7 全过；A44 的 S1–S8 与 `virtual-scroll` 不回归。
2. **一次点击生效并持久化**：点 header 的「大」→ 正文 computed 立刻 15px；不点保存，重载后仍是 15px（Q2/Q3）。
3. **单一真源**：header 高亮、设置页 `select` 显示值、`.msg__body` computed 三者在任意时刻一致（Q4 双向；含「面板只预览未保存」时 header 也跟随）。
4. **不新增 IPC**：`git diff --stat src/main src/shared` 为空；`saveSettings` 仍是 `config:update` 的唯一出口。
5. **只新增样式**：`styles.css` 的 diff 只有新增行（`git diff -U0 -- src/renderer/app/styles.css | grep -c '^-'` 为 0）。
6. **头部不溢出**：1280×800 下 `chat-font-quick` 的右边界 ≤ `.pane__header` 右边界，组宽 ≤ 80px；≤1100 时控件 `display:none`（Q6）。
7. **可访问性**：`role=group` + `aria-label` + 每个按钮 `aria-pressed` + `title` 含 px；Tab 可依次到达三段，Enter/Space 可切换；`:focus-visible` 描边可见且不被 `overflow:hidden` 裁掉（人工核对 + Q1 属性断言）。
8. **失败不撒谎**：`config:update` 失败时界面回滚到最后持久化档位并出现 error banner（U8）。
9. **连点不产生错序**：三次连点后磁盘值为最后一次点击值，写盘次数 ≤2（U5 + Q5）。
10. **中档零回归**：medium 下 `.msg__body` 13px、`.md h1` 14px、`.md pre/table/code` 12px（A44 S2 已守，A46 不得改动任何字号规则）。

---

## 8. 风险与后续

| #   | 风险                                                            | 处置                                                                                                                                         |
| --- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | 1280 下标题被压到 ≈80–110px（ellipsis 生效）                    | 接受（可读性由 `.pane__title{min-width:0}` + 省略号兜底）。若评审否决：优先「只在 ≥1320 显示」，**不要**挪到 Composer（两处放置 = 两套 E2E） |
| R2  | ≤1100 时头部徽标总量本就超宽（现状缺陷，与 A46 无关）           | A46 隐藏控件避免加剧；单独立项 A47「头部徽标窄窗收纳（tokens 明细折叠 / 更多菜单）」                                                         |
| R3  | 每次点击写 `config.json`（合流后连点 ≤2 次）                    | 可接受（配置文件极小、写入低频）；若未来加更多「快捷偏好」，统一走同一队列                                                                   |
| R4  | 面板里有未保存 preview 时点 header，会覆盖该 preview 并立即落盘 | 接受并写进注释：header 是「立即生效」语义，面板是「预览 + 保存」语义，两者冲突时以用户最后一次明确点击为准                                   |
| R5  | 上滚读历史时切档会被拉回底部（D7）                              | 本期接受（A44 §6.4 已记录）；可选补丁 P1 单独立项，带放弃条件                                                                                |
| R6  | `ConversationProps` 新增必填字段                                | 已标注 breaking（TS 层），同批更新 `App.tsx`；`typecheck` 会兜住漏改                                                                         |

---

## 9. 一句话总结

把「三档字号」从设置页的一条下拉，升级成对话头部一个 ≈73px 宽、`aria-pressed` 明示状态的三段控件：**点一下即乐观生效 + 合流落盘（连点最多 2 次写盘）+ 失败回滚**；显示值与设置页下拉、`--chat-font-size` 共用同一个选择器 `selectChatFontLevel`；≤1100 隐藏（头部已满）；换档回底沿用 A44 已知限制，并给出带放弃条件的可选补丁。

---

## 10. 实现后补充

### 10.1 落地偏差

- E2E Q6 的窗口宽度断言改为**区间 + 轮询**：`setContentSize(1280)` 后 `window.innerWidth` 实测 1281（边框/滚动条差 1px），
  且固定 `waitForTimeout(250)` 在负载高的机器上会假红；现在先 poll「viewport 进入目标区间」再断言布局。
- E2E Q5 的磁盘断言由 `waitForTimeout(600)` 改为 `expect.poll` 读 `config.json`。
- `Q6` 的 header 右边界必须限定 `.pane--chat .pane__header`：三栏各有一个 `.pane__header`，不限定会 strict-mode 违规。

### 10.2 已知小项

- `src/renderer/lib/actions.ts` 的 `chatFontDeps` 是模块级可变变量（供单测注入假 api）。
  生产路径永远传空对象，单测串行执行，因此不会互相干扰；若未来并发调用需要改成闭包参数。
