import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { realpathNative } from '../../src/main/services/realpath-native'

/**
 * A42-R R4：右栏上下分段（产物／任务）E2E —— ER1–ER12（`docs/A42-right-dock.md` §6.2）。
 *
 * 前置：先 `npm run build`（本用例启动 `out/main/index.js`）。
 *
 * 三个独立实例（不同 env 决定「有 / 无 / 很多」todo）：
 * - 主实例：`MOCK_PI_TODO=1` → 3 条任务（第 1 条已完成 → `任务 1/3`），覆盖 ER1–ER5、ER8、ER9、ER11、ER12、ER10；
 * - `MOCK_PI_TODO` 关闭：ER6（零占位，R-12）；
 * - `MOCK_PI_TODO=100`：ER7（100 条、段内滚动、无横向溢出、时间线不重挂）。
 *
 * 不可测条目与替代断言（详见文末注释与本文件各用例内说明）：
 * - ER7「100 条」由 `MOCK_PI_TODO=100` 承担（文档只写了 `=1`，此处按 ER7 语义放宽为「正整数」）；
 * - ER9「流式期间连续变更」→ 替代为「跨轮 todo 变更」：mock 与真实 pi 一致，todo 工具调用在
 *   轮末批量出现，不在 text delta 里穿插；同时用 DOM 标记断言 Timeline 未整体重挂；
 * - ER12「Composer 的中止快捷键仍生效」→ 当前 `Composer.tsx` **没有** Esc 中止快捷键
 *   （只有 Enter 发送与「停止」按钮），故替代为「Esc 后焦点 / 输入 / phase / 段形态全不变」；
 * - ER8「scroll-to-bottom 与中栏底边距离恒定」→ 保持跟随时该浮层**不存在**，故替代为
 *   「存在性不变 + 存在时距离恒定」。
 */
const APP_ROOT = process.cwd()
const MOCK_PI = resolve(APP_ROOT, 'tests/integration/fixtures/mock-pi.mjs')

/** 一轮持续 ~1s（26 个 token × 40ms），ER9 才有稳定的流式窗口 */
const LONG_REPLY =
  '已经 列出 当前 目录 内容 如下 请 查看 附件 列表 一共 两个 文件 都 很 正常 没有 异常 继续 保持 已 完成 收尾 结束'

interface Rect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

interface Harness {
  app: ElectronApplication
  page: Page
  tempRoot: string
  workDir: string
  close: () => Promise<void>
}

/**
 * 启动一个实例。
 *
 * `MOCK_PI_SESSION_FILE` 必须落在 `PI_CODING_AGENT_SESSION_DIR` 内（`session:history` 的路径校验），
 * 与 `app.e2e.test.ts` 的处理一致；`realpathNative` 归一 Windows 8.3 短路径，否则产物路径比较会假红。
 */
async function launch(extraEnv: Record<string, string> = {}): Promise<Harness> {
  const tempRoot = await mkdtemp(join(tmpdir(), 'pi-desktop-e2e-rightdock-'))
  const rawWorkDir = join(tempRoot, 'workspace')
  const sessionDir = join(tempRoot, 'sessions')
  await mkdir(rawWorkDir, { recursive: true })
  await mkdir(sessionDir, { recursive: true })
  const workDir = await realpathNative(rawWorkDir)

  const wrapper = join(tempRoot, 'mock-pi.cmd')
  await writeFile(wrapper, `@echo off\r\nnode "${MOCK_PI}" %*\r\n`, 'utf8')

  const app = await electron.launch({
    args: ['.', `--user-data-dir=${join(tempRoot, 'userdata')}`],
    cwd: APP_ROOT,
    env: {
      ...process.env,
      PI_DESKTOP_PI_COMMAND: wrapper,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      MOCK_PI_DELAY_MS: '40',
      MOCK_PI_REPLY: LONG_REPLY,
      MOCK_PI_SESSION_FILE: join(sessionDir, '--work--', 'mock-session.jsonl'),
      ...extraEnv
    }
  })
  const page = await app.firstWindow()
  await page.waitForSelector('[data-testid="bridge-status"]', { timeout: 30_000 })

  return {
    app,
    page,
    tempRoot,
    workDir,
    close: async () => {
      await app.close().catch(() => {})
      await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/** 手写轮询（`expect.poll` 只能在 `it` 内调用，`beforeAll` 里会抛 "must be called inside a test"） */
async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`)
}

/** 新建任务（目录选择是原生对话框，用主进程内替换 `dialog.showOpenDialog`，不改产品代码） */
async function createTask(harness: Harness): Promise<void> {
  const { app, page, workDir } = harness
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [dir] })
  }, workDir)

  await page.click('[data-testid="new-task-button"]')
  await page.waitForSelector('[data-testid="new-task-dialog"]', { timeout: 20_000 })
  await page.click('[data-testid="new-task-pick-directory"]')
  await waitUntil(
    async () => (await page.inputValue('[data-testid="new-task-cwd"]')) === workDir,
    10_000,
    '新建任务对话框的 cwd 未回填'
  )
  await page.click('[data-testid="new-task-submit"]')
  await page.waitForSelector('[data-testid="task-item"]', { timeout: 20_000 })
}

async function totalTurns(page: Page): Promise<number> {
  return page.evaluate(() =>
    Number(
      document.querySelector<HTMLElement>('[data-testid="timeline"]')?.dataset['totalTurns'] ?? '0'
    )
  )
}

async function mountedTurns(page: Page): Promise<number> {
  return page.evaluate(() =>
    Number(
      document.querySelector<HTMLElement>('[data-testid="timeline"]')?.dataset['mountedTurns'] ??
        '0'
    )
  )
}

/** 发一条消息并等到「轮次已落地 + 回到空闲」，避开「发出去但还没开始流式」的竞态 */
async function sendAndSettle(page: Page, text: string): Promise<void> {
  const before = await totalTurns(page)
  await page.fill('.composer__input', text)
  await page.click('[data-testid="send-button"]')
  await waitUntil(async () => (await totalTurns(page)) > before, 90_000, '新轮次未落地')
  await waitUntil(
    async () =>
      ((await page.textContent('[data-testid="composer-state"]')) ?? '').trim() === '空闲',
    90_000,
    '会话未回到空闲'
  )
}

async function rectOf(page: Page, selector: string): Promise<Rect | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel)
    if (el === null) return null
    const rect = el.getBoundingClientRect()
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    }
  }, selector)
}

async function formOf(page: Page, testId: string): Promise<string | null> {
  return page.getAttribute(`[data-testid="${testId}"]`, 'data-form')
}

/**
 * 把某个段调到指定形态。
 *
 * 段内折叠状态挂在 `rightDockStore`（进程内、跨用例存活），所以每条用例开头都显式归位，
 * 避免用例之间的顺序耦合（loop 兜底 React 提交与属性读取的时序）。
 */
async function ensureForm(
  page: Page,
  segment: 'artifacts' | 'todo',
  form: 'open' | 'head'
): Promise<void> {
  const testId = segment === 'todo' ? 'todo-dock' : 'right-dock-artifacts'
  const toggleId = segment === 'todo' ? 'todo-dock-toggle' : 'right-dock-artifacts-segment-toggle'
  await page.waitForSelector(`[data-testid="${testId}"]`, { timeout: 20_000 })

  for (let attempt = 0; attempt < 4; attempt += 1) {
    if ((await formOf(page, testId)) === form) return
    await page.click(`[data-testid="${toggleId}"]`)
    await page.waitForTimeout(120)
  }
  expect(await formOf(page, testId)).toBe(form)
}

/**
 * 切到文本预览并等 `artifact-preview` 出现。
 *
 * 为什么带重试：CI 上偶发「点预览后 20s 都不出现」（本地与 CI attempt 1 都是 316ms 通过）。
 * 文件刚写入就立刻 `fs:readText` 时，Windows 上可能被索引/杀软短暂占用而读取失败，
 * 界面这时显示的是 `artifacts-error` 而不是预览。这里把「错误条」当成可重试信号，
 * 切回差异视图再点一次预览（会重新触发一次 loadArtifactPreview）。
 * 三次都失败则把错误条文本带进断言消息，避免下次又是「20s 超时」这种无信息量的红。
 */
async function openTextPreview(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.click('[data-testid="artifact-view-text"]')
    const outcome = await Promise.race([
      page
        .waitForSelector('[data-testid="artifact-preview"]', { timeout: 8_000 })
        .then(() => 'ok' as const)
        .catch(() => 'timeout' as const),
      page
        .waitForSelector('[data-testid="artifacts-error"]', { timeout: 8_000 })
        .then(() => 'error' as const)
        .catch(() => 'timeout' as const)
    ])
    if (outcome === 'ok') return
    // 切回差异视图，让下一次「点预览」重新触发加载（loading/previews 缓存已复位）
    await page.click('[data-testid="artifact-view-diff"]').catch(() => undefined)
  }
  const errorText = await page.locator('[data-testid="artifacts-error"]').allTextContents()
  throw new Error(`文本预览未出现；错误条：${errorText.join(' | ') || '（无）'}`)
}

/** `conversation-scroll` 的中栏几何 + 回底浮层状态（R-9 / R-10） */
async function chatGeometry(page: Page): Promise<{
  clientWidth: number
  clientHeight: number
  scrollTop: number
  scrollBottomCount: number
  scrollBottomDistance: number | null
}> {
  return page.evaluate(() => {
    const scroll = document.querySelector<HTMLElement>('[data-testid="conversation-scroll"]')
    const pane = document.querySelector<HTMLElement>('.pane--chat')
    const button = document.querySelector<HTMLElement>('[data-testid="scroll-to-bottom"]')
    return {
      clientWidth: scroll?.clientWidth ?? -1,
      clientHeight: scroll?.clientHeight ?? -1,
      scrollTop: scroll?.scrollTop ?? -1,
      scrollBottomCount: button === null ? 0 : 1,
      scrollBottomDistance:
        button === null || pane === null
          ? null
          : Math.round(pane.getBoundingClientRect().bottom - button.getBoundingClientRect().bottom)
    }
  })
}

let main: Harness | undefined

describe('右栏上下分段（MOCK_PI_TODO=1，3 条任务）', () => {
  beforeAll(async () => {
    main = await launch({ MOCK_PI_TODO: '1' })
    await createTask(main)
    await sendAndSettle(main.page, '给我看一下这个会话的任务清单')
    await main.page.waitForSelector('[data-testid="todo-dock"]', { timeout: 30_000 })
  }, 180_000)

  afterAll(async () => {
    await main?.close()
    main = undefined
  })

  /** ER1：结构 —— 同宽同列、上段在上、下段贴底 */
  it('ER1 两段竖向排列，任务段贴右栏底边', async () => {
    const page = main!.page
    await ensureForm(page, 'artifacts', 'open')
    await ensureForm(page, 'todo', 'open')

    const dock = await rectOf(page, '[data-testid="right-dock"]')
    const artifacts = await rectOf(page, '[data-testid="right-dock-artifacts"]')
    const todo = await rectOf(page, '[data-testid="todo-dock"]')
    expect(dock).not.toBeNull()
    expect(artifacts).not.toBeNull()
    expect(todo).not.toBeNull()

    // 同一列：左边界相差 ≤1px
    expect(Math.abs(artifacts!.left - todo!.left)).toBeLessThanOrEqual(1)
    // 上段在上、下段在下
    expect(todo!.top).toBeGreaterThan(artifacts!.top)
    // 下段贴底（右栏底边）
    expect(Math.abs(todo!.bottom - dock!.bottom)).toBeLessThanOrEqual(1)
    // 上段贴顶（首个子节点）
    expect(Math.abs(artifacts!.top - dock!.top)).toBeLessThanOrEqual(1)
  })

  /** ER2：下段折叠 —— data-form=head、28±2px、body 高度 0、计数不变、可复原 */
  it('ER2 点任务段折叠条：只剩 28px 横条，计数仍为 任务 1/3', async () => {
    const page = main!.page
    await ensureForm(page, 'todo', 'open')
    expect(await page.textContent('[data-testid="todo-dock-count"]')).toBe('任务 1/3')

    await page.click('[data-testid="todo-dock-toggle"]')
    await page.waitForTimeout(150)
    expect(await formOf(page, 'todo-dock')).toBe('head')

    const collapsed = await rectOf(page, '[data-testid="todo-dock"]')
    expect(collapsed!.height).toBeGreaterThanOrEqual(26)
    expect(collapsed!.height).toBeLessThanOrEqual(30)
    expect(
      await page.evaluate(
        () => document.querySelector<HTMLElement>('#todo-dock-body')?.offsetHeight ?? -1
      )
    ).toBe(0)
    // 折叠后计数（N/M）仍然可读（横条是唯一的摘要入口）
    expect(await page.textContent('[data-testid="todo-dock-count"]')).toBe('任务 1/3')

    // 再点恢复
    await page.click('[data-testid="todo-dock-toggle"]')
    await page.waitForTimeout(150)
    expect(await formOf(page, 'todo-dock')).toBe('open')
    expect(await page.isVisible('[data-testid="todo-list"]')).toBe(true)
  })

  /** ER3：上段折叠 —— 贴顶、28±2px、列表不可见、aria-expanded=false */
  it('ER3 点产物段折叠按钮：上段贴顶且列表隐藏', async () => {
    const page = main!.page
    await ensureForm(page, 'artifacts', 'open')

    await page.click('[data-testid="right-dock-artifacts-segment-toggle"]')
    await page.waitForTimeout(150)
    expect(await formOf(page, 'right-dock-artifacts')).toBe('head')

    const dock = await rectOf(page, '[data-testid="right-dock"]')
    const collapsed = await rectOf(page, '[data-testid="right-dock-artifacts"]')
    expect(collapsed!.height).toBeGreaterThanOrEqual(26)
    expect(collapsed!.height).toBeLessThanOrEqual(30)
    // 贴顶
    expect(Math.abs(collapsed!.top - dock!.top)).toBeLessThanOrEqual(1)
    // 折叠态滚动体被 [hidden] 真切隐藏（R-7）：容器高度 0，列表即使存在也不可见
    expect(
      await page.evaluate(
        () => document.querySelector<HTMLElement>('#right-dock-artifacts-body')?.offsetHeight ?? -1
      )
    ).toBe(0)
    expect(
      await page.evaluate(
        () =>
          document.querySelector<HTMLElement>('[data-testid="artifact-list"]')?.offsetHeight ?? 0
      )
    ).toBe(0)
    expect(
      await page.getAttribute(
        '[data-testid="right-dock-artifacts-segment-toggle"]',
        'aria-expanded'
      )
    ).toBe('false')

    // 复原
    await ensureForm(page, 'artifacts', 'open')
  })

  /** ER4：两段都折叠 —— 一条贴顶、一条贴底、中间留自由高度、无第三个可见块 */
  it('ER4 两段都折叠：贴顶 + 贴底 + 中间空出自由高度', async () => {
    const page = main!.page
    await ensureForm(page, 'artifacts', 'head')
    await ensureForm(page, 'todo', 'head')

    const dock = await rectOf(page, '[data-testid="right-dock"]')
    const artifacts = await rectOf(page, '[data-testid="right-dock-artifacts"]')
    const todo = await rectOf(page, '[data-testid="todo-dock"]')

    expect(Math.abs(artifacts!.top - dock!.top)).toBeLessThanOrEqual(1)
    expect(Math.abs(todo!.bottom - dock!.bottom)).toBeLessThanOrEqual(1)
    // 中间自由高度 > 0（两条横条之间确实空出来了）
    expect(todo!.top - artifacts!.bottom).toBeGreaterThan(0)

    // 右栏内除两条横条外没有其它可见节点
    const visibleChildren = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="right-dock"]')
      if (el === null) return -1
      return Array.from(el.children).filter((child) => (child as HTMLElement).offsetHeight > 0)
        .length
    })
    expect(visibleChildren).toBe(2)

    await ensureForm(page, 'artifacts', 'open')
    await ensureForm(page, 'todo', 'open')
  })

  /** ER5：整栏折叠 → 展开，段状态保留（R-2 / R-3） */
  it('ER5 整栏折叠成 46px rail，展开后段形态与折叠前一致', async () => {
    const page = main!.page
    await ensureForm(page, 'artifacts', 'open')
    await ensureForm(page, 'todo', 'head')
    const artifactsBefore = await formOf(page, 'right-dock-artifacts')
    const todoBefore = await formOf(page, 'todo-dock')

    await page.click('[data-testid="artifacts-toggle"]')
    await page.waitForSelector('.pane__rail', { timeout: 20_000 })
    await page.waitForTimeout(200)

    expect(await page.locator('[data-testid="right-dock"]').count()).toBe(0)
    expect(await page.locator('.pane__rail').count()).toBe(1)
    const rail = await rectOf(page, '.pane--artifacts')
    expect(Math.abs(rail!.width - 46)).toBeLessThanOrEqual(2)

    await page.click('.pane__rail')
    await page.waitForSelector('[data-testid="right-dock"]', { timeout: 20_000 })
    await page.waitForTimeout(200)

    const layoutClass = await page.evaluate(() => document.querySelector('main')?.className ?? '')
    expect(layoutClass).not.toContain('layout--artifacts-collapsed')
    // R-3：整栏折叠不清段状态
    expect(await formOf(page, 'right-dock-artifacts')).toBe(artifactsBefore)
    expect(await formOf(page, 'todo-dock')).toBe(todoBefore)

    // 归位，避免影响后续用例
    await ensureForm(page, 'todo', 'open')
  })

  /** ER8：折叠/展开任一右栏段，中栏几何严格不变（R-9 / R-10） */
  it('ER8 折叠与展开前后 conversation-scroll 的宽高严格相等', async () => {
    const page = main!.page
    await ensureForm(page, 'artifacts', 'open')
    await ensureForm(page, 'todo', 'open')
    const before = await chatGeometry(page)

    await ensureForm(page, 'todo', 'head')
    await ensureForm(page, 'artifacts', 'head')
    await ensureForm(page, 'artifacts', 'open')
    await ensureForm(page, 'todo', 'open')

    const after = await chatGeometry(page)

    // 严格相等（不是容差比较）：右栏段内折叠只改右栏内部 flex
    expect(after.clientWidth).toBe(before.clientWidth)
    expect(after.clientHeight).toBe(before.clientHeight)
    // 回底浮层：存在性不变；存在时与聊天区底边距离恒定
    expect(after.scrollBottomCount).toBe(before.scrollBottomCount)
    if (before.scrollBottomDistance !== null) {
      expect(after.scrollBottomDistance).toBe(before.scrollBottomDistance)
    }
  })

  /**
   * ER9：todo 变更不引发 Timeline 整体重挂。
   *
   * 替代说明（见文件头）：mock 的 todo 调用出现在轮末（与真实 pi 一致），因此在「上一轮已
   * 落地」与「下一轮已落地」之间比较：DOM 标记仍在（未重挂）且挂载轮次数变化 ≤1。
   */
  it('ER9 跨轮 todo 变更后 Timeline 未重挂、挂载轮次稳定', async () => {
    const page = main!.page
    await ensureForm(page, 'todo', 'open')

    await page.evaluate(() => {
      document
        .querySelector<HTMLElement>('[data-testid="timeline"]')
        ?.setAttribute('data-e2e-marker', 'right-dock')
    })
    const before = await mountedTurns(page)
    const itemsBefore = await page.locator('[data-testid="todo-item"]').count()

    await sendAndSettle(page, '把任务进度再更新一次')

    // 时间线容器没有重建（标记还在）
    expect(await page.getAttribute('[data-testid="timeline"]', 'data-e2e-marker')).toBe(
      'right-dock'
    )
    const after = await mountedTurns(page)
    expect(Math.abs(after - before)).toBeLessThanOrEqual(1)
    // 清单只是增量更新：条数不变、计数口径不变
    expect(await page.locator('[data-testid="todo-item"]').count()).toBe(itemsBefore)
    expect(await page.textContent('[data-testid="todo-dock-count"]')).toBe('任务 1/3')
  })

  /** ER11：产物功能回归（补齐 M6 既有 E2E 空缺） */
  it('ER11 产物列表 → 选中 → 文本预览 → 打开确认取消 → 刷新可点', async () => {
    const page = main!.page
    await ensureForm(page, 'artifacts', 'open')

    // 会话开始后（快照已建立）新增一个文件 → 非 git 链路的快照比对应给出 added 条目
    await writeFile(
      join(main!.workDir, 'right-dock-notes.md'),
      '# 右栏分段\n\n产物面板回归用例。\n',
      'utf8'
    )

    await page.click('[data-testid="artifacts-refresh"]')
    await page.waitForSelector('[data-testid="artifact-item"]', { timeout: 60_000 })
    const item = page.locator('[data-testid="artifact-item"]').first()
    expect(await item.textContent()).toContain('right-dock-notes.md')
    // R-1：列表容器与计数（有产物时计数徽标出现）
    expect(await page.locator('[data-testid="artifact-list"]').count()).toBe(1)
    expect(await page.locator('[data-testid="artifacts-count"]').count()).toBe(1)
    // 非 git 工作区必有说明条（R-1 的 artifacts-note）
    expect(await page.locator('[data-testid="artifacts-note"]').count()).toBe(1)

    await item.click()
    await page.waitForSelector('[data-testid="artifact-detail"]', { timeout: 20_000 })
    expect(await page.isVisible('[data-testid="artifact-view-diff"]')).toBe(true)

    // 切到文本预览 → artifact-preview 出现并含文件内容
    await openTextPreview(page)
    expect(await page.textContent('[data-testid="artifact-preview"]')).toContain('产物面板回归用例')

    // 用系统程序打开需要二次确认；取消后确认条消失（不真的打开外部程序）
    await page.click('[data-testid="artifact-open"]')
    await page.waitForSelector('[data-testid="artifact-open-confirm"]', { timeout: 20_000 })
    await page.click('[data-testid="artifact-open-confirm-no"]')
    await expect
      .poll(async () => page.locator('[data-testid="artifact-open-confirm"]').count(), {
        timeout: 10_000
      })
      .toBe(0)

    // 刷新按钮仍可点（扫描已收尾）
    await expect
      .poll(async () => page.isEnabled('[data-testid="artifacts-refresh"]'), { timeout: 20_000 })
      .toBe(true)
  })

  /**
   * ER12：Esc 不被打断（R-11）。
   *
   * 替代说明（见文件头）：当前 Composer 没有 Esc 中止快捷键，所以「中止快捷键仍生效」改为
   * 「Esc 之后焦点 / 输入 / phase / 段形态全都不变」，即右栏没有偷偷注册 Esc 分支或 stopPropagation。
   */
  it('ER12 右栏聚焦时按 Esc：焦点、输入、phase、段形态都不变', async () => {
    const page = main!.page
    await ensureForm(page, 'todo', 'open')

    await page.locator('[data-testid="todo-dock-toggle"]').focus()
    const focusBefore = await page.evaluate(
      () => document.activeElement?.getAttribute('data-testid') ?? ''
    )
    const inputBefore = await page.inputValue('.composer__input')
    const phaseBefore = await page.textContent('[data-testid="composer-state"]')
    const formBefore = await formOf(page, 'todo-dock')

    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)

    expect(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '')
    ).toBe(focusBefore)
    expect(await page.inputValue('.composer__input')).toBe(inputBefore)
    expect(await page.textContent('[data-testid="composer-state"]')).toBe(phaseBefore)
    // Esc 不能被右栏当成「折叠/展开」的快捷键
    expect(await formOf(page, 'todo-dock')).toBe(formBefore)
  })
})

describe('ER6 无 todo 的会话（MOCK_PI_TODO 关闭）', () => {
  let plain: Harness | undefined

  beforeAll(async () => {
    plain = await launch()
    await createTask(plain)
    await sendAndSettle(plain.page, '这个会话没有任务清单')
  }, 180_000)

  afterAll(async () => {
    await plain?.close()
    plain = undefined
  })

  it('ER6 右栏没有任务段占位，产物段吃满整栏（R-12）', async () => {
    const page = plain!.page
    await page.waitForSelector('[data-testid="right-dock"]', { timeout: 20_000 })
    expect(await page.locator('[data-testid="todo-dock"]').count()).toBe(0)

    const dock = await rectOf(page, '[data-testid="right-dock"]')
    const artifacts = await rectOf(page, '[data-testid="right-dock-artifacts"]')
    expect(Math.abs(artifacts!.height - dock!.height)).toBeLessThanOrEqual(1)

    // 除上段外没有第二个可见子节点（不出现空白占位条）
    const visibleChildren = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="right-dock"]')
      if (el === null) return -1
      return Array.from(el.children).filter((child) => (child as HTMLElement).offsetHeight > 0)
        .length
    })
    expect(visibleChildren).toBe(1)
  })
})

describe('ER7 100 条任务（MOCK_PI_TODO=100）', () => {
  let many: Harness | undefined

  beforeAll(async () => {
    many = await launch({ MOCK_PI_TODO: '100' })
    await createTask(many)
    await sendAndSettle(many.page, '创建一百条任务')
    await many.page.waitForSelector('[data-testid="todo-item"]', { timeout: 60_000 })
  }, 180_000)

  afterAll(async () => {
    await many?.close()
    many = undefined
  })

  it('ER7 长清单：段内滚动、无横向溢出、时间线挂载轮次不变', async () => {
    const page = many!.page
    await ensureForm(page, 'todo', 'open')

    expect(await page.locator('[data-testid="todo-item"]').count()).toBe(100)
    expect(await page.textContent('[data-testid="todo-dock-count"]')).toBe('任务 1/100')

    const overflow = await page.evaluate(() => {
      const dock = document.querySelector<HTMLElement>('[data-testid="right-dock"]')
      const body = document.querySelector<HTMLElement>('#todo-dock-body')
      return {
        dockScrollWidth: dock?.scrollWidth ?? -1,
        dockClientWidth: dock?.clientWidth ?? -1,
        bodyScrollHeight: body?.scrollHeight ?? -1,
        bodyClientHeight: body?.clientHeight ?? -1
      }
    })
    // R-8：268px 下无横向溢出
    expect(overflow.dockScrollWidth).toBeLessThanOrEqual(overflow.dockClientWidth + 1)
    // 段内滚动（不是把右栏整体撑高）
    expect(overflow.bodyScrollHeight).toBeGreaterThan(overflow.bodyClientHeight)

    const before = await mountedTurns(page)
    await sendAndSettle(page, '再更新一次进度')
    const after = await mountedTurns(page)
    // 新增一轮属于「自然轮次」，允许 ±1；不允许因右栏重排而全量重挂
    expect(Math.abs(after - before)).toBeLessThanOrEqual(1)
    // 增量更新不新增任务
    expect(await page.locator('[data-testid="todo-item"]').count()).toBe(100)
  })
})

describe('ER10 窄窗 1280×800（右栏 268px）', () => {
  beforeAll(async () => {
    // 独立实例：上一条 `describe` 的 `afterAll` 已把 `main` 置空，靠它撑不住
    main = await launch({ MOCK_PI_TODO: '1' })
    await createTask(main)
    await sendAndSettle(main.page, '给我看一下这个会话的任务清单')
    await main.page.waitForSelector('[data-testid="todo-dock"]', { timeout: 30_000 })
  }, 180_000)

  afterAll(async () => {
    await main?.close()
    main = undefined
  })

  async function setContentSize(width: number, height: number): Promise<void> {
    await main!.app.evaluate(
      ({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height)
      },
      { width, height }
    )
    await main!.page.waitForTimeout(250)
  }

  it('ER10 1280×800：无横向溢出、#id 与状态文字裁掉、折叠条单行、aria 与 data-form 一致', async () => {
    const page = main!.page
    await setContentSize(1280, 800)
    await ensureForm(page, 'artifacts', 'open')
    await ensureForm(page, 'todo', 'open')

    const report = await page.evaluate(() => {
      const dock = document.querySelector<HTMLElement>('[data-testid="right-dock"]')
      const head = document.querySelector<HTMLElement>('[data-testid="todo-dock-toggle"]')
      const id = document.querySelector<HTMLElement>('.todo-item__id')
      const meta = document.querySelector<HTMLElement>('.todo-item__meta')
      const active = document.querySelector<HTMLElement>('.todo-dock__active')
      const displayOf = (el: HTMLElement | null): string =>
        el === null ? 'missing' : getComputedStyle(el).display
      return {
        dockScrollWidth: dock?.scrollWidth ?? -1,
        dockClientWidth: dock?.clientWidth ?? -1,
        dockWidth: dock?.getBoundingClientRect().width ?? -1,
        headScrollHeight: head?.scrollHeight ?? -1,
        headHeight: head?.getBoundingClientRect().height ?? -1,
        idDisplay: displayOf(id),
        metaDisplay: displayOf(meta),
        activeDisplay: displayOf(active),
        todoExpanded: head?.getAttribute('aria-expanded') ?? '',
        todoSegmentForm:
          document.querySelector<HTMLElement>('[data-testid="todo-dock"]')?.dataset['form'] ?? '',
        artifactsSegmentForm:
          document.querySelector<HTMLElement>('[data-testid="right-dock-artifacts"]')?.dataset[
            'form'
          ] ?? '',
        artifactsExpanded:
          document
            .querySelector('[data-testid="right-dock-artifacts-segment-toggle"]')
            ?.getAttribute('aria-expanded') ?? ''
      }
    })

    // 右栏宽 268px（≤1320 断点）
    expect(Math.abs(report.dockWidth - 268)).toBeLessThanOrEqual(2)
    // R-8：无横向溢出
    expect(report.dockScrollWidth).toBeLessThanOrEqual(report.dockClientWidth + 1)
    // §7.2：窄窗裁掉 #id / 状态文字 / activeForm
    expect(report.idDisplay).toBe('none')
    expect(report.metaDisplay).toBe('none')
    expect(report.activeDisplay).toBe('none')
    // 折叠条单行（不被换行撑高）
    expect(report.headScrollHeight).toBeLessThanOrEqual(30)
    expect(report.headHeight).toBeGreaterThanOrEqual(26)
    // aria-expanded 与 data-form 一致
    expect(report.todoExpanded).toBe(String(report.todoSegmentForm === 'open'))
    expect(report.artifactsExpanded).toBe(String(report.artifactsSegmentForm === 'open'))
  })

  it('ER10b 1440×900 同样无横向溢出，且 #id 恢复可见', async () => {
    const page = main!.page
    await setContentSize(1440, 900)
    await ensureForm(page, 'todo', 'open')

    const report = await page.evaluate(() => {
      const dock = document.querySelector<HTMLElement>('[data-testid="right-dock"]')
      const id = document.querySelector<HTMLElement>('.todo-item__id')
      return {
        dockScrollWidth: dock?.scrollWidth ?? -1,
        dockClientWidth: dock?.clientWidth ?? -1,
        idDisplay: id === null ? 'missing' : getComputedStyle(id).display
      }
    })
    expect(report.dockScrollWidth).toBeLessThanOrEqual(report.dockClientWidth + 1)
    expect(report.idDisplay).not.toBe('none')

    // 还原默认窗口尺寸（1280×820），避免影响后续人工调试
    await setContentSize(1280, 820)
  })
})
