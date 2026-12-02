# A42-R：右栏上下分段（产物／任务）方案

> 关系：本文是 `docs/A42-todo-dock.md`（下称 **A42**）的**布局修订版**。A42 拍板的是 **D2「Composer 上方任务坞（28px 折叠条 + 向上浮层）」**；用户新口径改为**右栏上下两段**。本文替换 **§3（布局）、§4（DOM/契约）、§6（交互）、§7.3（E2E）**；**§2 数据层、§5 视觉、§7.1 单测 T1–T34、§9 契约核实全部原样沿用**。
>
> 标注约定沿用 A42：**【读代码确认】**＝本机仓库已核实；**【估算】**＝需实机量。

---

## 0. 结论与取舍

| 项       | 结论                                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 形态     | 右栏 `<aside>` 内**上下两段**：上＝产物（可折叠成顶部 28px 横条），下＝任务清单（可折叠成底部 28px 横条）；两段之间无拖拽分隔条（v1） |
| 网格     | **`grid-template-columns` 完全不动**（312 / 268@≤1320 / 360@≥1800 保持原值），整栏折叠仍是 46px rail                                  |
| 数据     | `lib/todo.ts`（A42 §2）**零改动**；数据来自既有 `ToolItem.argsText` 回放，**不加 IPC、不改 reducer、不落盘**                          |
| 新增状态 | 新 store `stores/rightDockStore.ts`（只存两段折叠形态，UI-only，不存 todo 数据）                                                      |
| 工作量   | **4.75 人日开发 + 0.5 审查 ≈ 5.25**（D2 为 3.25 + 0.5 = 3.75，**+1.5**，归因见 §6.4）                                                 |

### 0.1 与 D2 的取舍差异（核心对比）

| 维度         | D2（Composer 上方坞）                                                                                                                                                                                                                                                                                                                                                                          | A42-R（右栏上下分段）                                                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 中栏几何风险 | **三个真实风险**：① 坞展开改 `.pane__scroll` 的 `clientHeight` → `ResizeObserver` → `isAtBottom()`（阈值 32px）误判 `following=false` 且不自动恢复（`use-virtual-timeline.ts:213-229`、`virtual-window.ts:27`）；② 展开占 28+3+`min(30vh,260px)`，820 高窗口时间线 568→290（−49%）；③ `.scroll-bottom{bottom:84px}` 按「滚动区底=Composer 顶」硬编码（`styles.css:470-474`），坞一插进去就错位 | **全部消失**：右栏是独立 grid 列，段内高度变化不触碰中栏任何盒模型；`bottom:84px` 无需改；虚拟滚动观察的仍是同一个 `.pane__scroll` 且尺寸不变        |
| 实现约束强度 | 必须用绝对定位浮层 + `padding-bottom` 补偿 + `Esc` 不冒泡（A42 §10.4 红线 9/10/11）                                                                                                                                                                                                                                                                                                            | 无需浮层 → 红线 9 降级为「天然满足的验收断言」，红线 11 **不再适用**；红线 10 保留（因为仍有「定位」跳转）                                           |
| 可见性       | 任务坞贴在输入框上方，视线落点最好；但只有 28px，详情要开浮层                                                                                                                                                                                                                                                                                                                                  | 常驻可见，展开即列表（无需浮层），但**只在右栏**，视线需右移                                                                                         |
| 空间代价     | 抢中栏垂直空间（对话内容被压）                                                                                                                                                                                                                                                                                                                                                                 | 抢**右栏内部**垂直空间（产物被压到 `min-height:120px`，见 §2.3）；不改中栏                                                                           |
| 宽度预算     | 无（横跨中栏全宽）                                                                                                                                                                                                                                                                                                                                                                             | **268px（≤1320 时）是硬约束**：行内只能放 3 个字段，`#id` 与状态文字需在窄窗隐藏（§7.2）                                                             |
| 回归面       | 只碰 `Conversation.tsx`（+37 行）                                                                                                                                                                                                                                                                                                                                                              | **要重构产物面板**：`Artifacts.tsx` 拆成「外壳 + Panel」，动到 M6 的全部 testid 承载；需跑 `app / settings-layout / virtual-scroll / theme` 四套 E2E |
| 工作量       | 3.25 + 0.5                                                                                                                                                                                                                                                                                                                                                                                     | 4.75 + 0.5                                                                                                                                           |

**推荐 R（右栏上下分段）**：用户口径已定，而且它把 D2 里最难保证的三条机制风险直接消除；代价集中在「宽度预算」与「一次 pane 重构」，两者都可用明确规格 + E2E 断言封住。

---

## 1. 背景与目标

### 1.1 现状【读代码确认】

- `App.tsx:287` `<main className={artifactsCollapsed ? 'layout layout--artifacts-collapsed' : 'layout'}>`；`:361` `<Artifacts />` 是**唯一的第三列子节点**（`TaskList` / `Conversation` / `Artifacts`）。
- `.layout` = `268px minmax(0,1fr) 312px`（`styles.css:132-139`）；`.layout--artifacts-collapsed` 第三列 `46px`（`:140-143`）；断点只有 1320 / 1800（`:144-162`），**没有 ≤1100 规则**。
- `Artifacts.tsx` 是 `.pane--artifacts`：整栏折叠时 `return` 一个 46px `<aside class="pane pane--artifacts pane--artifacts-collapsed">` + `.pane__rail`（竖排「产物」按钮），**整棵子树卸载**；展开态 = `.pane__header`(44px) + `.pane__scroll`(flex:1)。
- `artifactStore.collapsed` 是**整栏**折叠位（`artifactStore.ts:22-31`），无持久化（全仓无 localStorage/sessionStorage）。
- `ChatState` = `{ messages, streaming, streamingTools, phase }`（`reducer.ts:105-160`）；`ToolItem` 有 `toolName/argsText/argsSummary/status/output/...`（`reducer.ts:21-38`）。
- `sessionStore` 按 `taskId` 分桶 `chats` + `truncated`（`sessionStore.ts:55-63`）；`runStore` 只有 `phases/statuses/aborting/...`，**不含消息**；`lib/timeline.ts` 只做 turn 分组，**不含 todo**。
- 全 `src/` 搜 `todo` 仅命中 `main/services/fs-bridge.ts:9`（注释）→ **无任何 todo 逻辑、无新通路**。

### 1.2 目标

1. 右栏同时承载产物与任务清单，两段各自可折叠，折叠后仍是可点击的恒高横条（上段贴顶、下段贴底）。
2. 任务清单 = 当前会话 `todo` 调用的只读镜像（回放），切任务/分叉/重启一致、不落盘。
3. **产物面板的全部既有功能与 testid 不变**（红线 R-1）。
4. 中栏几何（`conversation-scroll` 的 `clientWidth` / `clientHeight`）不受右栏任何折叠动作影响。

### 1.3 非目标

- 不做拖拽调节两段高度（v1，见 §7.3 P1-6）。
- 不做整栏折叠的形态改造（46px 竖 rail 原样保留）。
- 不做跨会话聚合、通知、可写清单（沿用 A42 §1.3）。
- 不新增持久化文件 / IPC 通道 / 主题变量。

---

## 2. A. DOM / CSS 结构

### 2.1 组件与文件划分

```
src/renderer/features/artifacts/Artifacts.tsx        外壳（既有文件，改造）：rail 早返回 + 两段渲染（~70 行）
src/renderer/features/artifacts/ArtifactsPanel.tsx   原 Artifacts 内容体（新抽，~250 行，逻辑/JSX/testid 全部搬移）
src/renderer/features/todo/TodoDock.tsx              任务段（head + body + 列表，~110 行）
src/renderer/features/todo/TodoHead.tsx              28px 折叠条（~50 行）
src/renderer/features/todo/TodoRow.tsx               单行（~55 行）
src/renderer/lib/todo.ts                             A42 §2 原样（~300 行）
src/renderer/lib/use-todo-board.ts                   A42 §2.1 原样（~45 行）
src/renderer/stores/rightDockStore.ts                两段折叠形态（新，~60 行）
src/renderer/app/App.tsx                             **0 行**（仍 `<Artifacts />`，导出名不变）
src/renderer/app/styles.css                          +130 行（`.pane--right-dock` / `.right-dock__*` / `.todo-dock__*`）
```

> `App.tsx` 零改动是刻意的：`<Artifacts />` 仍是第三列唯一子节点，网格与 footer 接线不动，回归面最小。

### 2.2 DOM 与类名（BEM）

```tsx
// Artifacts.tsx —— 右栏外壳（导出名保持 `Artifacts`，App.tsx 不感知变化）
if (railCollapsed) {
  return (
    <aside className="pane pane--artifacts pane--artifacts-collapsed" aria-label="产物">
      <button
        className="btn btn--ghost pane__rail"
        data-testid="artifacts-toggle"
        title="展开右栏"
        onClick={toggleRail}
      >
        产物
      </button>
    </aside>
  )
}

return (
  <aside
    className="pane pane--artifacts pane--right-dock"
    aria-label="产物"
    data-testid="right-dock"
  >
    {/* ---- 上段：产物 ---- */}
    <section
      className="right-dock__segment right-dock__segment--artifacts"
      data-segment="artifacts"
      data-form={artifactsForm}
      data-testid="right-dock-artifacts"
    >
      {artifactsForm === 'open' ? (
        <header className="pane__header">
          <h2>
            产物{' '}
            {count > 0 && (
              <span className="badge badge--pending artifact-badge" data-testid="artifacts-count">
                {count}
              </span>
            )}
          </h2>
          <div className="pane__badges">
            <button className="btn btn--ghost" data-testid="artifacts-refresh">
              刷新
            </button>
            <button
              className="btn btn--ghost"
              data-testid="right-dock-artifacts-segment-toggle"
              aria-expanded="true"
              aria-controls="right-dock-artifacts-body"
              title="折叠产物面板到顶部"
            >
              ⌃
            </button>
            <button
              className="btn btn--ghost"
              data-testid="artifacts-toggle"
              title="收起整栏（对话区变宽）"
            >
              收起
            </button>
          </div>
        </header>
      ) : (
        <button
          className="right-dock__head"
          data-testid="right-dock-artifacts-segment-toggle"
          aria-expanded="false"
          aria-controls="right-dock-artifacts-body"
          title="展开产物面板"
        >
          <span className="right-dock__head-title">产物</span>
          {count > 0 && <span className="right-dock__head-note">{count}</span>}
          <span className="right-dock__caret" aria-hidden="true">
            ⌄
          </span>
        </button>
      )}
      <div
        className="pane__scroll right-dock__body"
        id="right-dock-artifacts-body"
        hidden={artifactsForm === 'head'}
      >
        <ArtifactsPanel /> {/* 原 Artifacts 的全部内容 + 全部既有 testid */}
      </div>
    </section>

    {/* ---- 下段：任务清单（无 todo 时整段不渲染：红线 R-12）---- */}
    <TodoDock form={todoForm} onToggleForm={toggleTodo} tools={tools} truncated={truncated} />
  </aside>
)
```

```tsx
// TodoDock.tsx
<section className="right-dock__segment right-dock__segment--todo todo-dock"
         data-segment="todo" data-form={form} data-testid="todo-dock" aria-label="任务清单">
  <TodoHead form={form} count={count} active={active} onToggle={onToggleForm} />
  <div className="todo-dock__body" id="todo-dock-body" hidden={form === 'head'}>
    <div className="todo-dock__progress" role="progressbar" aria-valuemin={0} aria-valuemax={total}
         aria-valuenow={done} aria-label="任务完成进度">
      <span className="todo-dock__progress-fill" style={{ width: `${pct}%` }} />
    </div>
    <ul className="todo-dock__list" role="list" data-testid="todo-list">
      <TodoRow key={node.localKey} node={node} blocked={…} onReveal={onReveal} />
    </ul>
  </div>
</section>
```

**类名清单（新增，全部新前缀，不与既有冲突）**

| 类名                                                                                                    | 作用                                               |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `.pane--right-dock`                                                                                     | 右栏外壳（与 `.pane--artifacts` 并用，继承左边框） |
| `.right-dock__segment` / `--artifacts` / `--todo`                                                       | 两段容器                                           |
| `.right-dock__head`                                                                                     | 折叠后的 28px 横条（整条是 `<button>`）            |
| `.right-dock__head-title` / `__head-note` / `__caret`                                                   | 横条内三段文本                                     |
| `.right-dock__body`                                                                                     | 段的滚动体（沿用 `.pane__scroll` 叠加）            |
| `.todo-dock` / `.todo-dock__body` / `__progress` / `__progress-fill` / `__list`                         | 任务段（沿用 A42 §4.2）                            |
| `.todo-item` / `--in_progress` / `__glyph` / `__id` / `__subject` / `__meta` / `__blocked` / `__reveal` | 任务行（沿用 A42 §4.2/§5.1）                       |

**属性契约（CSS / 测试的唯一真相）**

- 段根：`data-segment="artifacts|todo"`、`data-form="open|head"`。
- 不用 `data-expanded`：A42 §10.2 已把 `data-expanded` → `data-form` 改过；这里沿用 `data-form` 并下放到**每个段**（不再用 `data-artifacts-form` 这种复合命名，避免两个来源）。
- `aria-expanded` 由 `data-form === 'open'` 派生，**只写在触发按钮上**，不写在段根。

### 2.3 高度策略（flex 模型）

```css
.pane--right-dock {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  overflow: hidden; /* 中间留白区不产生滚动 */
}

/* 上段：有 todo 段时被压缩，无 todo 段时占满右栏 */
.right-dock__segment--artifacts {
  flex: 1 1 auto;
  min-height: 120px; /* 展开态保底：至少能看到 3 条产物 */
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.right-dock__segment--artifacts[data-form='head'] {
  flex: 0 0 28px;
  height: 28px;
  min-height: 28px;
  overflow: hidden;
}

/* 下段：贴底；内容决定高度但封顶 */
.right-dock__segment--todo {
  flex: 0 0 auto;
  margin-top: auto; /* 关键：上段不再 grow（已折叠）时把它推到底部 */
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.right-dock__segment--todo[data-form='head'] {
  height: 28px;
  min-height: 28px;
  overflow: hidden;
}

/* 恒高 28px 横条：红线 R-4，禁止被 flex 压缩 / 换行撑高 */
.right-dock__head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 28px;
  min-height: 28px;
  padding: 0 12px;
  border: 0;
  background: var(--bg-panel);
  color: var(--text-dim);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-align: left;
  cursor: pointer;
}
.right-dock__head:hover {
  color: var(--text);
  background: var(--bg-hover);
}
.right-dock__head-title {
  flex: 0 0 auto;
  font-weight: 600;
}
.right-dock__head-note {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.right-dock__caret {
  margin-left: auto;
  flex: 0 0 auto;
}

/* 任务段主体：约 8–12 行 */
.todo-dock__body {
  max-height: min(38vh, 320px);
  overflow-y: auto;
  overflow-x: hidden;
}
/* 红线 R-7：任何 display 声明都必须配套 [hidden]，否则 hidden 失效 */
.todo-dock__body[hidden],
.right-dock__body[hidden] {
  display: none;
}
```

**决策与理由**

| 问题            | 决策                                                                       | 理由                                                                                                                    |
| --------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 上段            | `flex: 1 1 auto; min-height: 120px`                                        | 产物是右栏主诉求；`min-height` 防止任务段把它挤成 0；120px ≈ header 44 + 2 行产物 + 一点预览                            |
| 下段            | `flex: 0 0 auto` + `margin-top: auto` + body `max-height: min(38vh,320px)` | 高度随任务数；`margin-top:auto` 一条规则同时满足「两段都折叠时下段贴底」与「上段展开时下段紧跟其后」，不需要 filler div |
| 两段都折叠      | 上条 28 + 中间空白 + 下条 28                                               | 用户明确要求「上段贴顶、下段贴底」；空白区**不加任何文案/装饰**（噪音 > 收益），仅在 P1-5 记为待观察                    |
| 折叠条恒高      | **28 ± 2px**（沿用 A42 §10.2）                                             | 与既有 `.pane__rail`（46px 宽）/ `.pane__header`（44px 高）不混淆；`height` + `min-height` 双写防压缩                   |
| 展开态上段 head | 复用 `.pane__header`（44px）                                               | 零新增样式，`artifacts-refresh` 等按钮位置不变                                                                          |
| 拖拽分隔条      | **v1 不做**                                                                | 右栏 268px 下拖拽收益低于成本（比例持久化 + 键盘 + 边界 + E2E 几何断言 ≈ +0.25 人日）；固定「任务 8–12 行」已满足扫一眼 |

### 2.4 `grid-template-columns` 是否改动

**不改。** 312px（默认）/ 268px（≤1320）/ 360px（≥1800）与折叠 46px 全部保持原值（`styles.css:132-162`）。

- 理由 1：改列宽会同时移动 `.pane__header` 内按钮密度与 `settings-layout.e2e` 的几何基线，收益只是「多 20px」，不值。
- 理由 2：`layout--artifacts-collapsed` 的 46px 是**整栏**折叠，与段内折叠正交；若把段内折叠也做成改列宽，就会出现「右栏宽度 46/312 二态 × 内部 4 态」的笛卡尔积，E2E 与用户心智都爆炸。
- 代价：268px 下的信息密度必须在行内解决（§7.2），这是本方案唯一真实的宽度预算压力。

### 2.5 两套折叠如何共存（避免打架）

| 整栏 rail（`artifactStore.collapsed`） | 上段（产物） | 下段（任务） | 渲染结果                                                                    |
| -------------------------------------- | ------------ | ------------ | --------------------------------------------------------------------------- |
| 折叠                                   | 任意         | 任意         | 只有 46px 竖 rail；两个段状态**保留在 store 里但不渲染**                    |
| 展开                                   | `open`       | `open`       | 产物 flex:1（44px head + 滚动体）+ 任务 28px head + ≤`min(38vh,320px)` 列表 |
| 展开                                   | `head`       | `open`       | 顶部 28px「产物 N」横条 + 中间任务列表（`margin-top:auto` 使其贴底）        |
| 展开                                   | `open`       | `head`       | 产物吃满 + 底部 28px「任务 3/8 …」横条                                      |
| 展开                                   | `head`       | `head`       | 顶部 28 + 空白 + 底部 28                                                    |

**共存规则（写入红线）**

1. 段内折叠**只**通过 `data-form` + flex / `hidden` 表达，**永不**改写 `.layout` 的 class 或 `grid-template-columns`（R-2）。
2. 两个 store 互不写入：`artifactStore.collapsed` 与 `rightDockStore.*` 各自独立（R-3）；整栏折叠时不清空段状态。
3. `useTodoBoard` 必须在 `Artifacts`（外壳）的**任何早 return 之前**无条件调用（R-5）；否则整栏折叠的天然早返回会改变 hook 调用顺序。
4. 段内折叠**不卸载**子树（用 `hidden`）；整栏折叠**才**卸载（现状不变）。语义分层：`hidden` =「这一层还在，只是看不见」，卸载 =「整栏都不在了」。

> 为什么段内折叠用 `hidden` 而不是卸载：产物段子树承载用户的**交互位置**（选中条目、diff/text 视图、待确认的外部打开）；任务段承载 ≤200 行列表。卸载会让「折叠再展开」看起来像重置。代价是 200 行 todo 常驻 DOM（P1-4）。

---

## 3. B. 折叠交互规格

### 3.1 上段（产物）折叠到顶部

| 项             | 规格                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 触发 1         | 展开态 `.pane__header` 里新增的 `right-dock-artifacts-segment-toggle`（图标按钮 ⌃，24×24）                                                      |
| 触发 2         | 折叠态整条 `right-dock__head` 点击（整条是 `<button>`，高 28px，占满右栏宽）                                                                    |
| 折叠后形态     | **只有一条 head 横条**：`产物` + `12`（计数，>0 才显示）+ `⌄`；**不加浮层**                                                                     |
| 为什么不加浮层 | 右栏 268–360px 宽，向上/向下浮层会盖住另一段（两段共享同一列）；「点开就是列表」已零成本。浮层的全部价值（D2 里避免推挤中栏）在右栏版**不存在** |
| 展开后形态     | 恢复原 44px header + `.pane__scroll`（滚动位置不一定保留：`hidden` 后浏览器可能复位 `scrollTop`，不作为验收项，见 P1-9）                        |
| 键盘           | head 是原生 `<button>`，`Enter/Space` 可切；`aria-expanded` + `aria-controls="right-dock-artifacts-body"`；折叠后 Tab 顺序仍能到达该按钮        |
| Esc            | **不处理**（无浮层）。明确禁止在右栏注册会吞 Esc 的 `keydown`（红线 R-11）                                                                      |

### 3.2 下段（任务清单）折叠到底部

| 项                     | 规格                                                                                                                                                                                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 折叠态                 | 28px 横条：`任务 3/8` · `正在「编写 TodoDock」` · `⌃`（向上 caret，语义「点这里往上展开」）                                                                                                                                                                                                                             |
| 展开态                 | head（28px，同一元素，caret 变 `⌄`）+ body（进度条 + 列表，`max-height:min(38vh,320px)`）                                                                                                                                                                                                                               |
| 位置                   | 段根 `margin-top:auto` → 恒贴右栏底部；展开时列表**向上生长**（head 留在底部）                                                                                                                                                                                                                                          |
| 文本                   | `nowrap + ellipsis`，`title` 给全文；数字与 activeForm 之间用 `·` 分隔                                                                                                                                                                                                                                                  |
| 无 todo                | 整段**不渲染**（红线 R-12，沿用 A42 §5 红线 4「零占位」）。第一次出现时下段插入 28px+，上段被压缩 28px —— 可接受（中栏不受影响）                                                                                                                                                                                        |
| 空态与零占位的冲突裁决 | **零占位优先**：不显示「任务 0/0」空条。理由：右栏空间是共享预算，常驻空条会永久牺牲产物 28px；「跑一轮突然多出一条」的跳变只发生一次且因果明确（pi 开始建任务）。**不建议**为布局稳定而违反零占位；若评审要求稳定，唯一可接受形态是**仅当 `phase !== 'idle'` 时**显示灰色 `任务 —` 条（记为 P1-5 的可选变体，不进 v1） |
| 键盘                   | head 原生 `<button>`；`aria-expanded` / `aria-controls="todo-dock-body"`；`aria-live="polite"` **只加在 head 的计数+activeForm 文本节点**上（A42 §6：不给列表加 live，避免流式刷屏）                                                                                                                                    |
| 行内「定位」           | 保留（A42 §6）：点行尾「定位」→ `onReveal(toolCallId, messageKey)` → 中栏 `scrollToTurn`；窄窗下收成图标（§7.2）                                                                                                                                                                                                        |

### 3.3 折叠状态持久化

| 项                              | 决策                                              | 理由                                                                                                                                                                                           |
| ------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 存放                            | **`stores/rightDockStore.ts`（zustand，进程内）** | 与 `artifactStore.collapsed` 同层同寿命；两段折叠是**单一全局 UI 偏好**，不是会话数据                                                                                                          |
| 是否按 `taskId`                 | **否**                                            | 按任务分桶会让切会话时右栏高度跳变（同一块屏幕、两种布局），观感差且难以解释；右栏是「视图」，不是「会话状态」                                                                                 |
| 是否 localStorage / config.json | **v1 否**                                         | 全仓无 localStorage 先例；`docs/architecture.md:647-672` 只允许偏好进 `config.json`。跨重启记忆列为 P1-2（可选 `config.ui.rightDock = { artifacts: 'open', todo: 'open' }`，零风险但不是需求） |
| 默认值                          | 两段都 `'open'`                                   | 需求就是「两段都在」，首屏即符合口径；用户收起后本进程内尊重                                                                                                                                   |
| 不持久化的后果                  | 重启回 `open`                                     | 与 `artifactStore.collapsed` 现状一致，不引入新的「为什么我的设置丢了」类问题                                                                                                                  |

```ts
// src/renderer/stores/rightDockStore.ts
export type SegmentForm = 'open' | 'head'

export interface RightDockState {
  artifacts: SegmentForm
  todo: SegmentForm
  toggle: (segment: 'artifacts' | 'todo') => void
  setForm: (segment: 'artifacts' | 'todo', form: SegmentForm) => void
  reset: () => void
}

export const useRightDockStore = create<RightDockState>()((set) => ({
  artifacts: 'open',
  todo: 'open',
  toggle: (segment) => set((s) => ({ [segment]: s[segment] === 'open' ? 'head' : 'open' })),
  setForm: (segment, form) => set({ [segment]: form }),
  reset: () => set({ artifacts: 'open', todo: 'open' })
}))
```

### 3.4 props / selector 契约

```ts
// Artifacts.tsx（外壳）自取 store，无 props —— App.tsx 零改动
export function Artifacts(): JSX.Element

// ArtifactsPanel.tsx：无 props（全部来自 artifactStore / sessionStore），与现在等价
export function ArtifactsPanel(): JSX.Element

export interface TodoDockProps {
  /** messages 依次 flatMap(m => m.tools ?? [])，再接 streamingTools（顺序与 reducer 追加语义一致） */
  tools: readonly ToolItem[]
  /** 历史回放被截断 → complete 恒 false + 板顶提示 */
  truncated: boolean
  form: SegmentForm
  onToggleForm: () => void
  onReveal?: (toolCallId: string, messageKey: string) => void
}

// use-todo-board.ts（A42 §2.1 原样）
export function useTodoBoard(tools: readonly ToolItem[], truncated: boolean): TodoBoard
```

**selector 清单（渲染期唯一读数来源）**

| 组件                | selector                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Artifacts`（外壳） | `artifactStore.collapsed`；`rightDockStore.artifacts` / `.todo`；`sessionStore.selectedId`；`sessionStore.chats[selectedId]`；`sessionStore.truncated[selectedId]` |
| `ArtifactsPanel`    | 同现有 `Artifacts`（`lists/selected/diffs/previews/scanning/loading/errors`，全部按 `selectedTaskId` 取）                                                          |
| `TodoDock`          | 无 store 直读（props 传入 `tools` / `truncated`），只有 `form` 由外壳注入                                                                                          |

---

## 4. C. 数据层与数据流

### 4.1 `lib/todo.ts` 是否仍按 A42 §2 落地

**是，逐字不改。** 类型（`TodoBoard/TodoNode/TodoEdge/TodoWarning/localKey/generation`）、规则表、id 校正正则、`clear` 的 generation 不变式、合成键命名空间、34 例单测全部沿用。理由：

- 它与「坞在哪」完全无关（纯函数，入参 `ToolItem[]`）；
- 右栏版没有引入任何新的 todo 语义需求。

**唯一新增**：`lib/use-todo-board.ts` 里的 `flattenTodoTools(chat)` 保持 A42 §4.3 的拼接顺序（`messages` 依次 → `streamingTools`），`useMemo` + 逐项引用复用。

### 4.2 数据来源（回答「是否已有通路」）

**已有，无需新增通路。**

```
pi 进程 stdout（docs/json.md）
  tool_execution_start / tool_execution_end
        │ main: lib/rpc.ts 解析 → webContents.send('evt:record')
        ▼
sessionStore.applyRecord(taskId, record)          （sessionStore.ts:230-234）
        ▼
reducer.reduceRecord  →  ChatState {
        messages[].tools[]: ToolItem { toolName:'todo', argsText, output, … }   ← 结构化事实的唯一来源
        streamingTools:      ToolItem[]                                          ← 流式期（同一形状）
      }
        ▼  selector（只读）
flattenTodoTools(chat)  →  replayTodo(tools, { truncated })  [useMemo + 引用复用]
        ▼
TodoBoard  →  TodoDock / TodoHead / TodoRow 渲染
```

- **不需要**新 IPC、不需要 `evt:status`、不需要 `runStore`（它只有 phase / aborting 等，无消息）、不需要 `lib/timeline.ts`（它只做 turn 分组）。
- `details` 被 reducer 丢弃（`reducer.ts:662-669`）→ 仍从 `argsText` 反解析（A42 §2.6 / §9 V1 不阻塞）。

### 4.3 空态与零占位

| 输入                                      | 渲染                                                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `board.nodes.length === 0`（含全为墓碑）  | **不渲染** `<section class="right-dock__segment--todo">`；产物段 `flex:1` 吃满右栏（无 `border-top`、无空白条、无「任务 0/0」） |
| 有节点但 `board.nodes` 全为 `placeholder` | 渲染（占位也是事实），行灰显 40%，不计入完成数                                                                                  |
| `truncated === true`                      | 正常渲染 + body 顶部一条 `.todo-dock__note`（「历史被截断，清单可能不完整」）                                                   |

### 4.4 渲染频率

- `chat.messages` 身份只在消息变更时改变；流式文本走 `chat.streaming`（每次 delta 变），`streamingTools` 每次 update 换新数组。
- `useTodoBoard` 两层优化（A42 §2.1）：① 只过滤 `toolName === 'todo'`（一次 O(T)）；② 过滤结果逐项引用相同则返回上次 `TodoBoard`（`useRef` 保存 `{items, board}`）。
- 结果：流式期间绝大多数 delta **不触发** `TodoBoard` 重算，`TodoRow` 也不重挂。

---

## 5. D. 与既有红线的冲突仲裁

### 5.1 A42 §10.4 红线 9/10/11 逐条裁决

| 原红线                                                                                             | 右栏版裁决                          | 说明                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **9. 展开/收起不得改变 `[data-testid=conversation-scroll]` 的 `clientHeight`**（浮层必须绝对定位） | **实现约束解除 → 升级为验收断言**   | 右栏段内折叠只改右栏内部 flex；中栏是独立 grid 列且 `.pane` 各自 `min-height:0` + 内部滚动，**结构上不可能**影响中栏。因此不再需要「绝对定位」这种实现禁令，改为 R-9：**任一折叠动作前后，`conversation-scroll` 的 `clientWidth` 与 `clientHeight` 严格相等**（比原文更严：原文只锁高度，这里连宽度一起锁，因为右栏版连列宽都不该变） |
| **10. 除「保持跟随」外不得改写 Timeline 的 `scrollTop`**                                           | **保留**                            | 「定位」跳转仍然存在（点任务行 → 滚到对应 ToolCard）。改写成 R-10：只允许 ① `use-virtual-timeline` 的保持跟随、② 用户显式点「定位」时的 `timelineControls.scrollToTurn(index)`；**禁止**任何 `scrollToBottom()` 兜底、禁止锚点补偿                                                                                                    |
| **11. `Esc` 只关闭浮层且不冒泡**                                                                   | **不适用（无浮层）→ 反向条款 R-11** | 右栏版没有任何浮层，因此**不得**为右栏注册 Esc 处理；显式禁止 `Escape` 上的 `stopPropagation`，避免吞掉 Composer 的中止快捷键                                                                                                                                                                                                         |

### 5.2 仍然必须保留的 D2 红线

| 项                                                                                         | 右栏版规格                                                                                                                                                    |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 折叠条恒高 **28 ± 2px**                                                                    | 两条横条都遵守（`.right-dock__head { height:28px; min-height:28px; flex:0 0 auto }`；段根 `[data-form='head']{height:28px;min-height:28px;overflow:hidden}`） |
| `nowrap + ellipsis` + `title` 全文                                                         | 横条与任务行都遵守                                                                                                                                            |
| **零占位**（无 todo 时 DOM 无任务段）                                                      | 保留，扩写为 R-12（见 §4.3）                                                                                                                                  |
| 不新增主题变量、只用既有 `--accent/--ok/--warn/--text-faint/--border-strong` + `color-mix` | 保留（`tests/unit/styles-theme-vars.test.ts:100-112` 会守卫）                                                                                                 |
| 窄窗收缩（D2 是 `activeForm` 移入浮层）                                                    | 改写：`@media (max-width:1320px)` 里横条只留 `3/8` + caret，`activeForm` 隐藏（`title` 仍给全文）                                                             |
| 不新增 IPC / 不落盘 / 不改 reducer                                                         | 保留                                                                                                                                                          |

### 5.3 右栏版新增红线（R-1 … R-12）

1. **R-1｜不破坏现有产物面板的全部功能与既有 E2E。** 以下 testid 与语义**一个都不能少、不能改名、不能换位置语义**：`artifacts-toggle`、`artifacts-count`、`artifacts-refresh`、`artifacts-empty`、`artifacts-error`、`artifacts-mode`、`artifacts-note`、`artifact-list`、`artifact-item`、`artifact-detail`、`artifact-view-diff`、`artifact-view-text`、`artifact-open`、`artifact-open-confirm`、`artifact-open-confirm-yes`、`artifact-open-confirm-no`、`artifact-binary`、`artifact-preview`、`preview-truncated`。`artifactStore.collapsed` 仍表示**整栏**折叠，`tests/unit/artifact-store.test.ts` 不需改动。
2. **R-2｜段内折叠只改 `data-form` + flex / `hidden`**，不得改写 `.layout` 的 class、`grid-template-columns`、`.pane--artifacts` 的既有边框规则。
3. **R-3｜状态不互污**：`artifactStore.collapsed`（整栏）与 `rightDockStore.artifacts/todo`（段内）互不写入；整栏折叠不清段状态。
4. **R-4｜折叠横条恒高 28±2px**，双写 `height` + `min-height` + `flex: 0 0 auto`，禁止换行撑高、禁止被 flex 压缩。
5. **R-5｜hook 顺序稳定**：`useTodoBoard` 必须在外壳任何早 `return` 之前无条件调用。
6. **R-6｜不改数据契约**：不新增 IPC 通道（`tests/unit/channels.test.ts` 不变）、不改 `ChatState` 形状、不新增持久化文件。
   - **修订（R4 落地时）**：实现中发现 `reducer.ts` 的 `upsertTool` 会把「不带 `args` 的后续事件」（`tool_execution_update/end`、`toolResult`）整体替换成空 `argsText`，导致任务清单拿不到参数。已按最小改动修 `upsertTool`（空参数保留旧值，非空仍覆盖），`ChatState` 与既有工具卡语义不变，回归用例 `tests/unit/reducer-tools.test.ts`。本条其余部分仍然生效。
7. **R-7｜`[hidden]` 必须真的不可见**：任何 `display:` 声明都要有配套 `[hidden] { display: none }`（`.todo-dock__body` / `.right-dock__body` 尤其）。
8. **R-8｜268px 下无横向溢出**：右栏 `scrollWidth <= clientWidth + 1`；`subject` 单行省略；`code/pre` 允许 `overflow-wrap:anywhere`（产物侧已如此）。
9. **R-9｜中栏几何零影响**：任一折叠动作前后 `conversation-scroll` 的 `clientWidth` / `clientHeight` 严格相等（见 §5.1）。
10. **R-10｜只允许两种 `scrollTop` 写入**：保持跟随 + 用户显式「定位」（见 §5.1）。
11. **R-11｜右栏不得吞 `Escape`**：不注册 `keydown` 的 Esc 分支，禁止 `stopPropagation`。
12. **R-12｜零占位**：`board.nodes.length === 0` 时 DOM 中不存在 `[data-testid=todo-dock]`，且右栏不出现任何占位空白条。

---

## 6. E. 测试矩阵与验收标准

### 6.1 单测（vitest，`--project unit`）

| ID     | 文件                                  | 场景                                                | 期望                                                                           |
| ------ | ------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------ |
| T1–T34 | `src/renderer/lib/todo.test.ts`       | **A42 §7.1 原样 34 例**（数据层未改，零成本复用）   | 同 A42                                                                         |
| UR1    | `tests/unit/right-dock-store.test.ts` | 初始状态                                            | `artifacts === 'open' && todo === 'open'`                                      |
| UR2    | 同上                                  | `toggle('artifacts')`                               | 只变 `artifacts`，`todo` 不变                                                  |
| UR3    | 同上                                  | 连续两次 `toggle('todo')`                           | 回到 `'open'`（幂等往返）                                                      |
| UR4    | 同上                                  | `setForm('artifacts','head')` 后再 `toggle('todo')` | 两段独立（不互相覆盖）                                                         |
| UR5    | 同上                                  | `reset()`                                           | 两段都回 `'open'`                                                              |
| UR6    | 同上                                  | 与 `artifactStore.collapsed` 联测                   | 调 `rightDockStore` 任何方法后 `artifactStore.collapsed` 不变；反之亦然（R-3） |
| UR7    | `tests/unit/artifact-store.test.ts`   | **既有用例不改不删**                                | `collapsed` 语义仍是整栏                                                       |

> 无 RTL（`package.json` devDependencies 无 `@testing-library/*`），组件正确性由「单测数据层 + E2E 渲染」双层覆盖，与 A42 §7.2 一致。

### 6.2 E2E（`tests/e2e/right-dock.e2e.test.ts`，Playwright + Electron + `tests/integration/fixtures/mock-pi.mjs`）

新增 `MOCK_PI_TODO=1` 模式：首轮通过既有 `emitToolSequence(toolCallId, toolName, args, output)`（`mock-pi.mjs:616-640`）发
`todo` / `{action:'create', tasks:[…3 条…]}` / `Created #1: … (pending)` 三行，
随后 `{action:'update', id:2, status:'in_progress', activeForm:'…'}` / `Updated #2 (pending → in_progress)`。

| ID   | 场景                                                 | 断言                                                                                                                                                                                            |
| ---- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ER1  | 有 todo 的会话                                       | `right-dock` 存在；`right-dock-artifacts` 与 `todo-dock` 的 `left` 相差 ≤1px，`todo.top > artifacts.top`；`todo-dock` 的 `bottom` 与 `right-dock` 底边相差 ≤1px（贴底）                         |
| ER2  | 点 `todo-dock-toggle`（下段折叠）                    | `todo-dock[data-form='head']`；段 `offsetHeight` ∈ [26,30]；`#todo-dock-body` 的 `offsetHeight === 0`；`todo-dock-count` 文本仍 `任务 1/3`；再点恢复 `data-form='open'` 且 `todo-list` 可见     |
| ER3  | 点 `right-dock-artifacts-segment-toggle`（上段折叠） | `right-dock-artifacts[data-form='head']`；`offsetHeight` ∈ [26,30]；`artifact-list` 的 `offsetHeight === 0`；按钮 `aria-expanded === 'false'`；产物段 top 与 `right-dock` top 相差 ≤1px（贴顶） |
| ER4  | 两段都折叠                                           | 上条 top ≈ 右栏 top；下条 bottom ≈ 右栏 bottom；中间自由高度 > 0；右栏内除两条横条外无其它可见节点                                                                                              |
| ER5  | 整栏折叠 → 展开                                      | 折叠后右栏宽 46±2 且含 `.pane__rail`；展开后 `main` 无 `layout--artifacts-collapsed`，且两段 `data-form` 与折叠前一致（R-3）                                                                    |
| ER6  | 无 todo 的会话（`MOCK_PI_TODO` 关闭）                | `[data-testid=todo-dock]` 数量为 0；`right-dock-artifacts` 吃满右栏高度（R-12）                                                                                                                 |
| ER7  | 100 条 todo                                          | 右栏 `scrollWidth <= clientWidth + 1`；`#todo-dock-body` 可滚动（`scrollHeight > clientHeight`）；`data-mounted-turns` 与加 todo 前一致                                                         |
| ER8  | 折叠 / 展开任一右栏段前后                            | `conversation-scroll` 的 `clientWidth` 与 `clientHeight` **严格相等**（R-9）；`scroll-to-bottom` 与中栏底边的距离恒定                                                                           |
| ER9  | 流式期间 todo 连续变更                               | `timeline` 的 `data-mounted-turns` 不抖动（允许 ±1 个自然轮次，不允许因右栏重排而全量重挂）                                                                                                     |
| ER10 | 1280×800 窗口（右栏 268px）                          | 无横向溢出；`todo-item__id` 与 `.todo-item__meta` 不可见（§7.2）；折叠条单行（`scrollHeight <= 30`）；`aria-expanded` 与 `data-form` 一致                                                       |
| ER11 | 产物功能回归（补齐 M6 既有 E2E 空缺）                | 点 `artifact-item` → `artifact-detail` 出现；`artifact-view-text` 切换生效；`artifact-open` → `artifact-open-confirm` 出现 → `-no` 取消后消失；`artifacts-refresh` 可点                         |
| ER12 | `Esc` 不被打断                                       | 右栏聚焦时按 `Esc`：`document.activeElement` 不变，Composer 的中止快捷键仍生效（R-11）                                                                                                          |

### 6.3 验收标准（编号 A42-R-*）

| 编号                   | 条件                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A42-R-1 正确性**     | 清单 = 当前会话所有 `todo` 调用按序回放的结果；`N/M` 与逐行状态一致；切任务 / 分叉 / 重启一致（不落盘）。（沿用 A42 §7.4-1，数据层未改）                                   |
| **A42-R-2 降级**       | 未知 id / 未知 action / `argsText` 非法或超长 / 环 / `multiple_active` / 截断孤儿 / 跨代引用均不崩溃、不静默；`truncated` 时显示提示条且 `complete === false`              |
| **A42-R-3 布局**       | 无 todo 时 DOM 无 `[data-testid=todo-dock]`（R-12）；两条折叠条高度 ∈ [26,30]px；上段折叠贴顶、下段折叠贴底（ER1/ER3/ER4）；1320 / 1800 断点与整栏 46px rail 无回归（ER5） |
| **A42-R-4 中栏零影响** | 任一折叠动作前后 `conversation-scroll` 的 `clientWidth` / `clientHeight` 严格相等（ER8 / R-9）；`scroll-bottom` 位置不变                                                   |
| **A42-R-5 产物不回归** | R-1 列出的 testid 全在；ER11 全绿；`tests/unit/artifact-store.test.ts` 与 `tests/integration/artifacts-chain.test.ts` 不改而全绿                                           |
| **A42-R-6 主题**       | 只用既有变量；`tests/unit/styles-theme-vars.test.ts` 与 `tests/e2e/theme.e2e.test.ts` 全绿；进行中 / 完成 / 阻塞在浅色主题下对比度 ≥ 4.5（正文）/ ≥ 3（状态色）            |
| **A42-R-7 窄窗**       | 1280×800 与 1440×900 下右栏无横向溢出（ER10）；折叠条与行均单行省略                                                                                                        |
| **A42-R-8 性能**       | 100 条任务 + 5000 工具事件派生 < 50ms（T15 沿用）；流式期间不引发 Timeline 重挂载（ER9）                                                                                   |
| **A42-R-9 工程**       | `typecheck` / `lint` / `test:unit` / `test:e2e` 全绿；无新增 IPC 通道；无新增持久化文件                                                                                    |

### 6.4 分阶段实施拆分（每阶段可独立提交）

| 阶段                   | 内容                                                                                                                                                                            | 文件                                                                                                                                                                                                                                        | 预估行数 | 人日     | 提交信息                                         | 验证命令                                                                                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **R0**（可选，建议做） | 演示页新增 `scheme: 'R'`：右栏上下两段 + 两段折叠 4 态 + 尺寸标注（复用现有「方案 A」右栏宿主 `#rightPane`，把 `#rightHeader/#rightBody` 拆两段；保留 D2 浮层分支作对比）+ 截图 | `docs/demo/todo-dock.html` (+~180)、`docs/demo/shots/` (+6~8 PNG)                                                                                                                                                                           | ~180     | 0.25     | `docs(demo): 新增右栏上下分段方案 R`             | 浏览器手工查看 + 截图落盘（无自动命令）                                                                                                                                                                                                    |
| **R1**                 | 纯函数层 + 单测（**与布局完全无关，可先行 / 并行**，A42-a / a-t 原样）                                                                                                          | `src/renderer/lib/todo.ts` (新 ~300)、`todo.test.ts` (新 ~360)、`lib/use-todo-board.ts` (新 ~45)                                                                                                                                            | ~705     | 1.75     | `feat(todo): todo 回放数据层与 34 例单测`        | `npm run typecheck && npm run lint && npx vitest run --project unit src/renderer/lib/todo.test.ts`                                                                                                                                         |
| **R2**                 | 右栏骨架：外壳 + `ArtifactsPanel` 抽离 + `rightDockStore` + 双折叠 CSS（任务段先放占位 `<section>` 不接数据）                                                                   | `features/artifacts/Artifacts.tsx` (改 ~70)、`ArtifactsPanel.tsx` (新 ~250，纯搬移)、`stores/rightDockStore.ts` (新 ~60)、`tests/unit/right-dock-store.test.ts` (新 ~90)、`app/styles.css` (+~110)                                          | ~580     | 1.25     | `feat(right-dock): 右栏上下分段骨架与产物段折叠` | `npm run typecheck && npm run lint && npm run test:unit && npm run build && npx vitest run --project e2e tests/e2e/app.e2e.test.ts tests/e2e/settings-layout.e2e.test.ts tests/e2e/virtual-scroll.e2e.test.ts tests/e2e/theme.e2e.test.ts` |
| **R3**                 | 任务段接线：`TodoDock` / `TodoHead` / `TodoRow` + 外壳取 `chat`/`truncated` + 窄窗规则 + 「定位」跳转（`data-tool-call-id` on `ToolCard`）                                      | `features/todo/TodoDock.tsx` (~110)、`TodoHead.tsx` (~50)、`TodoRow.tsx` (~55)、`features/artifacts/Artifacts.tsx` (+~20)、`features/chat/ToolCard.tsx` (+3)、`features/chat/Conversation.tsx` (+~15，reveal 回调)、`app/styles.css` (+~25) | ~280     | 0.75     | `feat(right-dock): 右栏任务段接线与定位跳转`     | `npm run typecheck && npm run lint && npm run test:unit`                                                                                                                                                                                   |
| **R4**                 | E2E + fixture + 窄窗 / 主题 / 无障碍走查                                                                                                                                        | `tests/integration/fixtures/mock-pi.mjs` (+~70)、`tests/e2e/right-dock.e2e.test.ts` (新 ~240)                                                                                                                                               | ~310     | 0.75     | `test(right-dock): ER1–ER12 与 mock todo 模式`   | `npm run test:e2e`（含 `npm run build`）                                                                                                                                                                                                   |
| **R5**                 | 文档定稿：`architecture.md` 的 §5.5 右栏 / §9.3 E2E 索引 / §10 A42-R 条目；A42 文档 §0 补「布局已改判 R」指路                                                                   | `docs/architecture.md` (+~30)、`docs/A42-todo-dock.md` (+~6)                                                                                                                                                                                | ~36      | 0.25     | `docs: A42-R 右栏上下分段定稿`                   | `npm run format:check`                                                                                                                                                                                                                     |
| **合计**               | 开发 4.75 + 审查 0.5                                                                                                                                                            | —                                                                                                                                                                                                                                           | ~2090    | **5.25** | —                                                | —                                                                                                                                                                                                                                          |

**顺序**：R0（并行）→ R1（可最先合）→ R2 → R3 → R4 → R5。R2 与 R3 之间必须有一次完整回归（R2 是产物面板重构，风险集中点）。

**与 D2 的 +1.5 人日归因**：产物面板拆段与重构 +0.35；`rightDockStore` + 单测 +0.2；双折叠矩阵（段内 4 态 × 整栏 2 态）的 CSS / 走查 +0.25；E2E 从 8 条增到 12 条（含产物功能回归 ER11）+0.3；窄窗信息密度调整 +0.15；文档 +0.25。

---

## 7. F. 风险与未决项

### 7.1 风险（按发生概率 × 影响排序）

| #   | 风险                                                                   | 影响                                                                                                                                                                                        | 缓解                                                                                                                                              |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **产物面板重构引入回归**（`Artifacts.tsx` → 外壳 + Panel，250 行搬移） | P0 级：产物是既有主功能，且 M6 目前**没有 E2E 覆盖**（全 `tests/` 无 `artifact-list` / `artifacts-toggle` 断言，只有 `artifacts-chain.test.ts` 主进程侧与 `artifact-store.test.ts` 状态机） | R-1 红线 + ER11 补齐产物功能 E2E（本方案顺带补上一个既有缺口）；R2 阶段必须跑四套既有 E2E；**搬移只做物理位移，不改一行逻辑**（评审可 diff 验证） |
| 2   | 268px 宽度下任务行信息密度不足                                         | 用户看不清 `#id` / 状态文字，出现「点开也读不懂」                                                                                                                                           | §7.2 窄窗字段裁剪 + `title` 全文；`#id` 在 ≥1800 恢复                                                                                             |
| 3   | 两段抢高度：任务列表长时把产物压到 `min-height:120px`                  | 产物 diff 只剩 76px 可视（120 − 44）                                                                                                                                                        | `min-height` 保底 + body `max-height:min(38vh,320px)` 封顶；用户可一键折叠任务段                                                                  |
| 4   | 段内折叠用 `hidden` 保留 200 行 DOM                                    | 首次渲染 / 展开略慢                                                                                                                                                                         | T15 派生 <50ms + 200 行上限（A42 §5.1「仅显示前 200 条」）；实测卡顿再切卸载（P1-4）                                                              |
| 5   | `hidden` 与既有 `display:` 冲突导致折叠失效                            | 折叠后内容仍可见（视觉 bug，且 E2E 会红）                                                                                                                                                   | R-7 + 显式 `[hidden]{display:none}` 规则                                                                                                          |
| 6   | 两段都折叠时中间大片空白被误读为「面板坏了」                           | 观感 / 支持成本                                                                                                                                                                             | v1 不加装饰（避免噪音）；若评审反对，加一条 `--text-faint` 的居中极小提示（P2）                                                                   |
| 7   | 折叠状态不跨重启                                                       | 用户每次重启要重新收一次                                                                                                                                                                    | v1 接受（与 `artifactStore.collapsed` 一致）；P1-2 给出 config.json 方案                                                                          |

### 7.2 窄窗（≤1320px，右栏 268px）字段裁剪

| 元素                           | ≥1800（360px） | 默认（312px） | ≤1320（268px）                                 |
| ------------------------------ | -------------- | ------------- | ---------------------------------------------- |
| `todo-item__glyph`             | ✓              | ✓             | ✓                                              |
| `todo-item__id`（`#2`）        | ✓              | ✓             | **隐藏**                                       |
| `todo-item__subject`           | ✓              | ✓             | ✓（`min-width:0` + ellipsis）                  |
| `todo-item__meta`（状态文字）  | ✓              | ✓             | **隐藏**（靠 glyph + `data-status` 传达）      |
| `todo-item__blocked`（`⛓ #1`） | ✓              | ✓             | ✓（`⛓` 图标 + title）                          |
| `todo-item__reveal`（定位）    | 文字「定位」   | 图标          | 图标（24px）                                   |
| 折叠条 `activeForm`            | ✓              | ✓             | **隐藏**（只留 `3/8` + caret，`title` 给全文） |

```css
@media (max-width: 1320px) {
  .todo-item__id,
  .todo-item__meta,
  .todo-dock__active {
    display: none;
  }
  .todo-item {
    height: 22px;
  }
}
/* 仓库当前没有 ≤1100 规则（styles.css:144-162）；新增一条只作用于新类，不影响旧布局 */
@media (max-width: 1100px) {
  .todo-dock__body {
    max-height: 30vh;
  }
}
```

### 7.3 未决项（P1，不阻塞布局拍板）

| ID       | 未决项                                                                        | 说明                                                                                                   | 建议                                                                                                                            |
| -------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| **P1-1** | `endTask` → 新进程 `resume` 后清单可能不一致                                  | 继承 A42 §10.5：pi 侧内存清单可能已空，而右栏显示「历史最后一次回放」，与真实 `list`（`No tasks`）不符 | 同 A42：A42-e 单列。方案 A：resume 后补一次 `list` 校正（+0.25 人日）；方案 B：「历史快照」角标                                 |
| **P1-2** | 折叠状态是否跨重启                                                            | 当前只在进程内                                                                                         | 若坚持：`config.json` 加 `ui.rightDock: { artifacts, todo }`（**不**用 localStorage），+0.25 人日                               |
| **P1-3** | `argsText` 20k 截断 → >200 条任务整条降级                                     | A42 §2.6 原样                                                                                          | 实测出现「任务数 >200」再上 `ToolItem.rawArgs`（仅 todo），改动点 `reducer.ts:481-493` + 类型                                   |
| **P1-4** | 200 行 todo 常驻 DOM（`hidden` 不卸载）                                       | 重新展开无重排，但常驻成本                                                                             | 若实测掉帧：折叠时卸载 body（仅影响 todo 段）                                                                                   |
| **P1-5** | 两段都折叠的中间空白 + 无 todo 时下段「突然出现」                             | 布局跳变（一次性、有因果）                                                                             | 可选变体：`phase !== 'idle'` 时显示灰色 `任务 —` 占位条；**默认不做**（违反零占位 R-12）                                        |
| **P1-6** | 是否要拖拽分隔条                                                              | v1 不做                                                                                                | 若要做：`role="separator"` + `aria-orientation="horizontal"` + `aria-valuenow` + ↑/↓ ±8px + 比例入 `rightDockStore`，+0.25 人日 |
| **P1-7** | `.artifact-preview{max-height:420px}`（`styles.css:1893`）在上段仅 300px 高时 | 不是 bug（外层 `.pane__scroll` 兜底滚动），但视觉上「预览比视口高 40%」略怪                            | 改为 `max-height: min(420px, 60vh)`，一行 CSS，P2                                                                               |
| **P1-8** | 「定位」在窄窗只剩图标，可发现性下降                                          | 需要 `title` + `aria-label="定位到工具调用"`                                                           | R3 内落实，不需要额外排期                                                                                                       |
| **P1-9** | 产物折叠后展开，`.pane__scroll` 的 `scrollTop` 可能复位（`hidden` 行为）      | 体验小损                                                                                               | 不承诺；若用户抱怨，折叠改 `height:0;overflow:hidden`（保留 `scrollTop`，但有布局成本）                                         |

### 7.4 演示页是否需要改

**需要（R0，0.25 人日，建议但不阻塞实现）。** 现状 `docs/demo/todo-dock.html` 已有 `A/B/C/D`（`state.scheme`）与 `D1/D2/折叠`（`state.dockform`）切换，其中「方案 A」就是右栏 Tab 版（`#rightPane` + `#rightHeader` / `#rightBody`，约 `:1599-1605`）。R0 的改法：

1. 新增 `scheme: 'R'`，复用 `#rightPane` 宿主，把 `#rightHeader` / `#rightBody` 拆成两段（`right-dock__segment--artifacts` / `--todo`）。
2. 控制条新增「上段：展开 / 折叠」「下段：展开 / 折叠」两个 chip（复用现有 `state.dockform` 的思路，但拆成两个独立位，正好用来人工验证 R-3 的独立性）。
3. `D` 分支与 D2 浮层 CSS **原样保留**（评审时对比代价最直观）。
4. 尺寸标注层（`#dims`）增加 28px 横条标尺与「上段贴顶 / 下段贴底」标注。
5. 截图落 `docs/demo/shots/`（命名 `R-*.png`）：两段都展开、上段折叠、下段折叠、两段都折叠、1280 窄窗、浅色主题。

---

## 8. 附：CSS 关键片段（完整可抄）

```css
/* ---------------- 右栏外壳 ---------------- */
.pane--right-dock {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.right-dock__segment {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.right-dock__segment--artifacts {
  flex: 1 1 auto;
  min-height: 120px;
}
.right-dock__segment--artifacts[data-form='head'] {
  flex: 0 0 28px;
  height: 28px;
  min-height: 28px;
  overflow: hidden;
}

.right-dock__segment--todo {
  flex: 0 0 auto;
  margin-top: auto; /* 上段不 grow 时把下段推到底部 */
  border-top: 1px solid var(--border);
}
.right-dock__segment--todo[data-form='head'] {
  height: 28px;
  min-height: 28px;
  overflow: hidden;
}

/* ---------------- 28px 恒高横条（R-4） ---------------- */
.right-dock__head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 28px;
  min-height: 28px;
  padding: 0 12px;
  border: 0;
  background: var(--bg-panel);
  color: var(--text-dim);
  font: inherit;
  font-size: 12px;
  line-height: 28px;
  white-space: nowrap;
  overflow: hidden;
  text-align: left;
  cursor: pointer;
}
.right-dock__head:hover {
  color: var(--text);
  background: var(--bg-hover);
}
.right-dock__head-title {
  flex: 0 0 auto;
  font-weight: 600;
}
.right-dock__head-note {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.right-dock__caret {
  margin-left: auto;
  flex: 0 0 auto;
}

/* ---------------- 任务段 ---------------- */
.todo-dock__body {
  max-height: min(38vh, 320px);
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
}
/* R-7：hidden 必须真的不可见 */
.todo-dock__body[hidden],
.right-dock__body[hidden] {
  display: none;
}

.todo-dock__progress {
  height: 2px;
  margin: 0 12px;
  background: var(--border);
  border-radius: 1px;
  overflow: hidden;
}
.todo-dock__progress-fill {
  display: block;
  height: 100%;
  background: var(--accent);
}

.todo-dock__list {
  list-style: none;
  margin: 4px 0 6px;
  padding: 0 6px;
}
.todo-dock__note {
  margin: 6px 12px 0;
  font-size: 11px;
  color: var(--text-dim);
}

.todo-item {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 6px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--text);
}
.todo-item--in_progress {
  border-left: 2px solid var(--accent);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
}
.todo-item--completed {
  color: var(--text-faint);
}
.todo-item--completed .todo-item__subject {
  text-decoration: line-through;
}
.todo-item--placeholder {
  opacity: 0.4;
  border-left: 1px dashed var(--border-strong);
}
.todo-item__glyph {
  flex: 0 0 auto;
  width: 12px;
  text-align: center;
}
.todo-item__id {
  flex: 0 0 auto;
  font-family: var(--mono);
  font-size: 10px;
  color: var(--text-faint);
}
.todo-item__subject {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.todo-item__meta {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--text-dim);
}
.todo-item__blocked {
  flex: 0 0 auto;
  font-size: 10px;
  color: var(--warn);
  background: color-mix(in srgb, var(--warn) 12%, transparent);
  border-radius: 4px;
  padding: 0 4px;
}
.todo-item__reveal {
  flex: 0 0 auto;
}

@media (max-width: 1320px) {
  .todo-item__id,
  .todo-item__meta,
  .todo-dock__active {
    display: none;
  }
  .todo-item {
    height: 22px;
  }
}
@media (max-width: 1100px) {
  .todo-dock__body {
    max-height: 30vh;
  }
}
```

---

## 9. 一句话交付摘要

右栏改成「产物 / 任务」上下两段，两段各自用 `data-form="open|head"` 折叠成恒高 28px 横条（上段贴顶、下段贴底，靠 `margin-top:auto` 一条规则即成立）；网格列宽与 46px 整栏 rail **一律不动**；数据层 `lib/todo.ts` 与 34 例单测原样复用，数据仍来自既有的 `ToolItem.argsText` 回放（零新 IPC、零落盘）；D2 的三条中栏机制风险在本方案中结构性消失，代价是产物面板一次物理拆段（+1.5 人日）与 268px 的宽度预算，两者都用 R-1 / ER11 / R-8 封住。

---

## 10. 待拍板的 3 个点

1. **R0 演示页要不要做**（0.25 人日）：不做则直接进 R1/R2，评审靠本文与 A42 附录。
2. **两段都折叠时的中间空白**：接受（默认）还是加一条极淡提示（P1-5）。
3. **无 todo 时零占位**：接受一次性跳变（默认，遵守 A42 红线 4）还是仅在 `phase !== 'idle'` 时显示灰条（P1-5 变体）。
