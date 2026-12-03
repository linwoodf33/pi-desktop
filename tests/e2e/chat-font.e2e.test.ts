import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { CHAT_FONT_SIZES, type ChatFontSizeId } from '../../src/shared/contracts/chat-font'

/**
 * A44：对话区「字体大小」E2E。
 *
 * 守四件事（单测只能守数据，守不了浏览器算出来的字号）：
 * 1. **中档零回归**：medium 下正文 13px、md h1 14px、pre/table 12px，与改动前一致；
 * 2. 三档切换**只**影响 `.pane--chat` 的消息正文（角色标签 / 顶栏标题 / 输入框不动）；
 * 3. 即时预览语义：下拉改动立刻生效；**未保存**关闭设置面板即回滚到已保存档位；
 * 4. 保存后持久化（重载窗口仍是该档位）。
 *
 * 右栏 `.md`（产物 / 任务清单）不在这里断言：新增的消费点只有
 * `.pane--chat .msg__body` 一条规则，右栏由 CSS 前缀隔离。
 *
 * 截图 `docs/screenshots/chat-font-{small,medium,large}.png` 在保存后、面板收起时拍，
 * 供人工复核观感（中档那张同时是零回归旁证），仅在跑 E2E 时生成。
 */
const APP_ROOT = process.cwd()
const MOCK_PI = resolve(APP_ROOT, 'tests/integration/fixtures/mock-pi.mjs')
const SHOT_DIR = resolve(APP_ROOT, 'docs/screenshots')

/** mock 的助手回复：同时带标题 / 代码块 / 表格，才能量到 md 子元素的相对字号 */
const REPLY = [
  '# 字号回归',
  '',
  '正文一段，用来量消息正文的 computed font-size。',
  '',
  '```js',
  'const answer = 42',
  '```',
  '',
  '| 档位 | px |',
  '| --- | --- |',
  '| 中 | `13` |'
].join('\n')

const SHOT_SIZES: readonly ChatFontSizeId[] = ['small', 'medium', 'large']

let app: ElectronApplication
let page: Page
let tempRoot: string
let workDir: string

/** 读元素实际字号（px）；元素缺失返回 -1，失败时一眼看出是「没渲染」还是「值不对」 */
async function fontSize(selector: string): Promise<number> {
  return page.evaluate((sel: string) => {
    const element = document.querySelector<HTMLElement>(sel)
    if (element === null) return -1
    return Number.parseFloat(getComputedStyle(element).fontSize)
  }, selector)
}

/** 手写轮询（`expect.poll` 只能在 `it` 内用，beforeAll 里会抛） */
async function waitUntil(check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await page.waitForTimeout(100)
  }
  throw new Error('等待超时')
}

async function openSettings(): Promise<void> {
  const toggle = page.locator('.settings-toggle')
  const isOpen = await toggle.evaluate((el) => (el as HTMLDetailsElement).open)
  if (!isOpen) await page.click('.settings-toggle > summary')
  await page.waitForSelector('[data-testid="settings-chat-font-size"]', { timeout: 30_000 })
}

async function closeSettings(): Promise<void> {
  const toggle = page.locator('.settings-toggle')
  const isOpen = await toggle.evaluate((el) => (el as HTMLDetailsElement).open)
  if (isOpen) await page.click('.settings-toggle > summary')
  await page.waitForTimeout(150)
}

/** 切档（不保存）→ 等变量落到 <html>（预览即时生效） */
async function previewFont(id: ChatFontSizeId): Promise<void> {
  await openSettings()
  await page.selectOption('[data-testid="settings-chat-font-size"]', id)
  const px = CHAT_FONT_SIZES.find((size) => size.id === id)?.px ?? 0
  await page.waitForFunction(
    (want) => document.documentElement.style.getPropertyValue('--chat-font-size') === want,
    `${String(px)}px`,
    { timeout: 20_000 }
  )
}

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'pi-desktop-e2e-chat-font-'))
  workDir = join(tempRoot, 'workspace')
  const sessionDir = join(tempRoot, 'sessions')
  await mkdir(workDir, { recursive: true })
  // mock 的会话文件落在会话根内的分组目录下（session:history 的路径校验要求父目录存在）
  await mkdir(join(sessionDir, '--work--'), { recursive: true })
  await mkdir(SHOT_DIR, { recursive: true })

  const wrapper = join(tempRoot, 'mock-pi.cmd')
  await writeFile(wrapper, `@echo off\r\nnode "${MOCK_PI}" %*\r\n`, 'utf8')

  app = await electron.launch({
    args: ['.', `--user-data-dir=${join(tempRoot, 'userdata')}`],
    cwd: APP_ROOT,
    env: {
      ...process.env,
      PI_DESKTOP_PI_COMMAND: wrapper,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      MOCK_PI_REPLY: REPLY,
      MOCK_PI_SESSION_FILE: join(sessionDir, '--work--', 'mock-chat-font.jsonl')
    }
  })
  page = await app.firstWindow()
  await page.waitForSelector('[data-testid="bridge-status"]', { timeout: 60_000 })
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900)
  })

  // 目录选择是原生对话框：直接在主进程内打桩（不改产品代码）
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [dir] })
  }, workDir)

  // 建任务 + 跑一轮回复，时间线里才会有 .md h1 / pre / table
  await page.click('[data-testid="new-task-button"]')
  await page.waitForSelector('[data-testid="new-task-dialog"]', { timeout: 20_000 })
  await page.click('[data-testid="new-task-pick-directory"]')
  await waitUntil(
    async () => (await page.inputValue('[data-testid="new-task-cwd"]')) === workDir,
    10_000
  )
  await page.click('[data-testid="new-task-submit"]')
  await page.waitForSelector('[data-testid="task-item"]', { timeout: 30_000 })

  await page.fill('.composer__input', '量一下字号')
  await page.click('[data-testid="send-button"]')
  await page.waitForSelector('[data-testid="msg-assistant"] .md h1', { timeout: 30_000 })
  // 等本轮收尾（agent_settled → 空闲）再量字号，避开流式中间态
  await waitUntil(
    async () => (await page.textContent('[data-testid="composer-state"]')) === '空闲',
    60_000
  )
}, 240_000)

afterAll(async () => {
  await app?.close().catch(() => {})
  if (tempRoot !== undefined) await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
})

describe('A44：对话区字体大小', () => {
  it('S1 三个选项、顺序与文案固定，初始值等于配置（medium）', async () => {
    await openSettings()
    const options = await page
      .locator('[data-testid="settings-chat-font-size"] option')
      .evaluateAll((nodes) =>
        nodes.map((node) => ({
          value: (node as HTMLOptionElement).value,
          label: node.textContent
        }))
      )
    expect(options).toEqual([
      { value: 'small', label: '小 (12px)' },
      { value: 'medium', label: '中 (13px)' },
      { value: 'large', label: '大 (15px)' }
    ])
    expect(await page.locator('[data-testid="settings-chat-font-size"]').inputValue()).toBe(
      'medium'
    )
  })

  it('中档零回归：正文 13px / md h1 14px / pre 与 table 12px', async () => {
    await previewFont('medium')
    expect(await fontSize('.pane--chat .msg__body')).toBe(13)
    // 1.077em / 0.923em 换算会有浮点尾差，容差 0.1px
    expect(await fontSize('.pane--chat .md h1')).toBeCloseTo(14, 1)
    expect(await fontSize('.pane--chat .md pre')).toBeCloseTo(12, 1)
    expect(await fontSize('.pane--chat .md table')).toBeCloseTo(12, 1)
    // 行内 code 在表格单元格里曾被 em 复合到 11.08px（旧值 12px），这里守回归
    expect(await fontSize('.pane--chat .md table code')).toBeCloseTo(12, 1)
  })

  it('小档：正文 12px，md 子元素按 1.077 / 0.923 相对缩放', async () => {
    await previewFont('small')
    expect(await fontSize('.pane--chat .msg__body')).toBe(12)
    expect(await fontSize('.pane--chat .md pre')).toBeCloseTo(11.08, 1)
    expect(await fontSize('.pane--chat .md table')).toBeCloseTo(11.08, 1)
    expect(await fontSize('.pane--chat .md h1')).toBeCloseTo(12.92, 1)
  })

  it('大档：正文 15px，md 子元素同理放大', async () => {
    await previewFont('large')
    expect(await fontSize('.pane--chat .msg__body')).toBe(15)
    expect(await fontSize('.pane--chat .md pre')).toBeCloseTo(13.85, 1)
    expect(await fontSize('.pane--chat .md h1')).toBeCloseTo(16.15, 1)
  })

  it('只影响消息正文：角色标签 / 顶栏标题 / 输入框字号不变', async () => {
    await previewFont('large')
    expect(await fontSize('.pane--chat .msg__role')).toBe(11)
    expect(await fontSize('.pane--chat .pane__header h2')).toBe(13)
    expect(await fontSize('.composer__input')).toBe(13)
  })

  it('三档截图（人工复核用；保存后收起面板再拍）', async () => {
    for (const id of SHOT_SIZES) {
      await previewFont(id)
      await page.click('[data-testid="settings-save"]')
      await page.waitForTimeout(250)
      await closeSettings()
      await page.screenshot({ path: join(SHOT_DIR, `chat-font-${id}.png`), fullPage: false })
    }
  })

  it('未保存就关闭面板 → 回滚到已保存档位（上一步最后保存的是 large）', async () => {
    await previewFont('medium')
    expect(await fontSize('.pane--chat .msg__body')).toBe(13)

    await closeSettings()
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--chat-font-size') === '15px',
      undefined,
      { timeout: 20_000 }
    )
    expect(await fontSize('.pane--chat .msg__body')).toBe(15)

    await openSettings()
    expect(await page.locator('[data-testid="settings-chat-font-size"]').inputValue()).toBe('large')
  })

  it('保存后持久化：重载窗口仍为 small / 12px', async () => {
    await previewFont('small')
    await page.click('[data-testid="settings-save"]')
    await page.waitForSelector('[data-testid="error-banner"]', { timeout: 20_000 })
    expect(await page.textContent('[data-testid="error-banner"]')).toContain('设置已保存')

    await page.reload()
    await page.waitForSelector('[data-testid="bridge-status"]', { timeout: 60_000 })
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--chat-font-size') === '12px',
      undefined,
      { timeout: 30_000 }
    )
    await openSettings()
    expect(await page.locator('[data-testid="settings-chat-font-size"]').inputValue()).toBe('small')
  })
})

/**
 * A46：头部快捷档位（Q1–Q7）。
 *
 * 顺序说明：mock pi 不把普通回复写进会话 JSONL（只有失败尝试会写），所以窗口重载后
 * 任务列表会清空、头部控件随之消失。为此本组用 `beforeAll` 自建一个任务，并把需要
 * 「重载后仍生效」的断言（Q3）放到最后；Q5 的「已落盘」直接读 config.json 验证。
 */
describe('A46：头部快捷档位', () => {
  beforeAll(async () => {
    await closeSettings()
    await page.click('[data-testid="new-task-button"]')
    await page.waitForSelector('[data-testid="new-task-dialog"]', { timeout: 20_000 })
    await page.click('[data-testid="new-task-pick-directory"]')
    await waitUntil(
      async () => (await page.inputValue('[data-testid="new-task-cwd"]')) === workDir,
      10_000
    )
    await page.click('[data-testid="new-task-submit"]')
    await page.waitForSelector('[data-testid="task-item"]', { timeout: 30_000 })

    await page.fill('.composer__input', '量一下快捷档位')
    await page.click('[data-testid="send-button"]')
    await page.waitForSelector('[data-testid="msg-assistant"] .md h1', { timeout: 30_000 })
    await waitUntil(
      async () => (await page.textContent('[data-testid="composer-state"]')) === '空闲',
      60_000
    )

    // 统一初始档位为中档（上一组把已保存值留在了 small）
    await page.click('[data-testid="chat-font-quick-medium"]')
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--chat-font-size') === '13px',
      undefined,
      { timeout: 20_000 }
    )
  }, 240_000)

  it('Q1 控件存在与可访问性：分组语义、三档文案、title 含 px、恰好一个 aria-pressed', async () => {
    const quick = page.locator('[data-testid="chat-font-quick"]')
    expect(await quick.isVisible()).toBe(true)
    expect(await quick.getAttribute('role')).toBe('group')
    expect(await quick.getAttribute('aria-label')).toBe('对话字体大小')

    const labels = await quick
      .locator('button')
      .evaluateAll((nodes) => nodes.map((node) => node.textContent))
    expect(labels).toEqual(['小', '中', '大'])

    for (const id of ['small', 'medium', 'large'] as const) {
      const title = await page
        .locator(`[data-testid="chat-font-quick-${id}"]`)
        .getAttribute('title')
      expect(title).toContain('px')
    }

    const pressed = await page
      .locator('[data-testid^="chat-font-quick-"][aria-pressed="true"]')
      .evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.testid))
    expect(pressed).toEqual(['chat-font-quick-medium'])
  })

  it('Q2 一次点击生效：large → 正文 15px / md h1 16.15 / 角色标签仍 11', async () => {
    await page.click('[data-testid="chat-font-quick-large"]')
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--chat-font-size') === '15px',
      undefined,
      { timeout: 20_000 }
    )
    expect(await fontSize('.pane--chat .msg__body')).toBe(15)
    expect(await fontSize('.pane--chat .md h1')).toBeCloseTo(16.15, 1)
    expect(await fontSize('.pane--chat .msg__role')).toBe(11)
    expect(
      await page.locator('[data-testid="chat-font-quick-large"]').getAttribute('aria-pressed')
    ).toBe('true')
    expect(
      await page.locator('[data-testid="chat-font-quick-medium"]').getAttribute('aria-pressed')
    ).toBe('false')
  })

  it('Q4 双向同步：头部 → 设置页；设置页预览 → 头部', async () => {
    await page.click('[data-testid="chat-font-quick-small"]')
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--chat-font-size') === '12px',
      undefined,
      { timeout: 20_000 }
    )
    await openSettings()
    expect(await page.locator('[data-testid="settings-chat-font-size"]').inputValue()).toBe('small')

    await page.selectOption('[data-testid="settings-chat-font-size"]', 'large')
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="chat-font-quick-large"]')
          ?.getAttribute('aria-pressed') === 'true',
      undefined,
      { timeout: 20_000 }
    )

    await page.click('[data-testid="settings-save"]')
    await page.waitForSelector('[data-testid="error-banner"]', { timeout: 20_000 })
    await closeSettings()
    expect(
      await page.locator('[data-testid="chat-font-quick-large"]').getAttribute('aria-pressed')
    ).toBe('true')
  })

  it('Q5 连点竞态：small → large → small 后界面 12px，且磁盘值 = 12px', async () => {
    await page.click('[data-testid="chat-font-quick-small"]')
    await page.click('[data-testid="chat-font-quick-large"]')
    await page.click('[data-testid="chat-font-quick-small"]')
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--chat-font-size') === '12px',
      undefined,
      { timeout: 20_000 }
    )
    // 落盘是异步的：轮询磁盘直到值出现，避免固定 sleep 在慢机上假红
    const configPath = join(tempRoot, 'userdata', 'config.json')
    await expect
      .poll(
        async () => {
          try {
            const raw = await readFile(configPath, 'utf8')
            return (JSON.parse(raw) as { config?: { chatFontSize?: string } }).config?.chatFontSize
          } catch {
            return undefined
          }
        },
        { timeout: 10_000 }
      )
      .toBe('small')
  })

  it('Q6 窄窗：1280 不溢出且组宽 ≤80px；1024 隐藏', async () => {
    const quick = page.locator('[data-testid="chat-font-quick"]')
    // 改窗口尺寸是异步的（合成器 + 布局各一拍），固定 sleep 在负载高的 CI 上会假红：
    // 统一先等 viewport 真的变成目标宽度，再断言布局
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800)
    })
    // innerWidth 与 setContentSize 会差 1px（窗口边框/滚动条），断言区间而不是精确值
    await expect
      .poll(
        async () => {
          const width = await page.evaluate(() => window.innerWidth)
          return width >= 1270 && width <= 1295
        },
        { timeout: 10_000 }
      )
      .toBe(true)
    expect(await quick.isVisible()).toBe(true)
    const box = await quick.boundingBox()
    // 三栏各有一个 .pane__header（左任务 / 中对话 / 右产物），必须限定到对话栏
    const headerRight = await page
      .locator('.pane--chat .pane__header')
      .evaluate((element) => element.getBoundingClientRect().right)
    expect(box).not.toBeNull()
    if (box !== null) {
      expect(box.x + box.width).toBeLessThanOrEqual(headerRight + 0.5)
      expect(box.width).toBeLessThanOrEqual(80)
    }

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 768)
    })
    await expect
      .poll(
        async () => {
          const width = await page.evaluate(() => window.innerWidth)
          return width <= 1100
        },
        { timeout: 10_000 }
      )
      .toBe(true)
    // 断点是 1100：<=1100 时控件整组 display:none（设置面板路径仍然可用）
    await expect.poll(async () => quick.isVisible(), { timeout: 10_000 }).toBe(false)
    expect(await quick.evaluate((element) => getComputedStyle(element).display)).toBe('none')

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900)
    })
    await expect
      .poll(
        async () => {
          const width = await page.evaluate(() => window.innerWidth)
          return width >= 1400
        },
        { timeout: 10_000 }
      )
      .toBe(true)
  })

  it('Q7 底部切档无感：不出现「回到底部」，最后一条消息仍在视口内', async () => {
    await page.click('[data-testid="chat-font-quick-medium"]')
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--chat-font-size') === '13px',
      undefined,
      { timeout: 20_000 }
    )
    await page.waitForTimeout(300)
    expect(await page.locator('[data-testid="scroll-to-bottom"]').count()).toBe(0)

    const lastBox = await page.locator('[data-testid="msg-assistant"]').last().boundingBox()
    const scrollBox = await page.locator('[data-testid="conversation-scroll"]').boundingBox()
    expect(lastBox).not.toBeNull()
    expect(scrollBox).not.toBeNull()
    if (lastBox !== null && scrollBox !== null) {
      expect(lastBox.y).toBeLessThan(scrollBox.y + scrollBox.height)
      expect(lastBox.y + lastBox.height).toBeGreaterThan(scrollBox.y)
    }
  })

  it('Q3 点一下即持久化：large 后重载，仍是 15px，设置页显示 large', async () => {
    await page.click('[data-testid="chat-font-quick-large"]')
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--chat-font-size') === '15px',
      undefined,
      { timeout: 20_000 }
    )
    await page.waitForTimeout(600)

    await page.reload()
    await page.waitForSelector('[data-testid="bridge-status"]', { timeout: 60_000 })
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--chat-font-size') === '15px',
      undefined,
      { timeout: 30_000 }
    )
    await openSettings()
    expect(await page.locator('[data-testid="settings-chat-font-size"]').inputValue()).toBe('large')
  })
})
