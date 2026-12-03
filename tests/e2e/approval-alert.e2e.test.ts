import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * A45 审批提醒 E2E。
 *
 * 打桩说明（不改产品代码）：
 * - `BrowserWindow#flashFrame` 是实例方法 → 在主进程里覆写为「只记录」；
 * - `Notification.prototype.show/close` → 覆写为「只记录」，这样断言才可读。
 * 若未来 Electron 把它们变成不可写属性，退化为「只断言窗口状态」（E1/E2/E6 的核心项）。
 *
 * 覆盖范围：E1/E2（最小化 → 还原 + 闪烁 + 通知 → 回答后收尾）、E6（off 档不打扰但保留弹窗）、
 * E5（超时收尾）、E7/E8（跨任务徽标 + 跳转条）。
 * 「失焦但可见」（unfocused）与「冷却 20s 内不重复抢焦点」**不放在 E2E**：
 * 它们在真实桌面上依赖系统前台策略（`win.blur()` 在无其他窗口时可能不生效、冷却与用例时长互相干扰），
 * 断言会变成随机红绿；这两条由 `tests/unit/approval-alert.test.ts` 的决策表 U2 / 冷却 U5 覆盖。
 *
 * 已知偏差：E1 断言 `__flash[0] === true` 而不是深等于 `[true]`。
 * 原因是 D2 要求「窗口 focus 事件也停闪」，而本方案的 focus 动作本身会触发 focus 事件，
 * 于是真实序列是 `[true, false]`——深等于 `[true]` 会把正确实现判红。
 */
const APP_ROOT = process.cwd()
const MOCK_PI = resolve(APP_ROOT, 'tests/integration/fixtures/mock-pi.mjs')

interface Harness {
  app: ElectronApplication
  page: Page
  tempRoot: string
  workDir: string
}

async function launch(env: Record<string, string>): Promise<Harness> {
  const tempRoot = await mkdtemp(join(tmpdir(), 'pi-desktop-e2e-alert-'))
  const workDir = join(tempRoot, 'workspace')
  const sessionDir = join(tempRoot, 'sessions')
  await mkdir(workDir, { recursive: true })
  await mkdir(sessionDir, { recursive: true })

  const wrapper = join(tempRoot, 'mock-pi.cmd')
  await writeFile(wrapper, `@echo off\r\nnode "${MOCK_PI}" %*\r\n`, 'utf8')

  const app = await electron.launch({
    args: ['.', `--user-data-dir=${join(tempRoot, 'userdata')}`],
    cwd: APP_ROOT,
    env: {
      ...process.env,
      PI_DESKTOP_PI_COMMAND: wrapper,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      MOCK_PI_DELAY_MS: '20',
      MOCK_PI_REPLY: '好的 已经 完成',
      MOCK_PI_TOOL: '1',
      MOCK_PI_APPROVAL: '1',
      MOCK_PI_SESSION_FILE: join(sessionDir, '--work--', 'mock-session.jsonl'),
      ...env
    }
  })
  const page = await app.firstWindow()
  await page.waitForSelector('[data-testid="bridge-status"]', { timeout: 30_000 })

  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [dir] })
  }, workDir)

  // A45：只记录调用，不真的闪 / 不真的弹 Toast
  await app.evaluate(({ BrowserWindow, Notification }) => {
    const win = BrowserWindow.getAllWindows()[0]
    const g = globalThis as unknown as Record<string, unknown[]>
    g['__flash'] = []
    g['__notes'] = []
    if (win !== undefined && win !== null) {
      win.flashFrame = (flag: boolean) => {
        ;(g['__flash'] as boolean[]).push(flag)
      }
    }
    const proto = Notification.prototype as unknown as Record<string, unknown>
    proto['show'] = function (this: { title: string; body: string }) {
      ;(g['__notes'] as unknown[]).push({ title: this.title, body: this.body })
    }
    proto['close'] = function () {
      ;(g['__notes'] as unknown[]).push({ closed: true })
    }
  })

  return { app, page, tempRoot, workDir }
}

async function createTask(h: Harness): Promise<void> {
  await h.page.click('[data-testid="new-task-button"]')
  await h.page.waitForSelector('[data-testid="new-task-dialog"]', { timeout: 20_000 })
  await h.page.click('[data-testid="new-task-pick-directory"]')
  await expect
    .poll(async () => h.page.inputValue('[data-testid="new-task-cwd"]'), { timeout: 10_000 })
    .toBe(h.workDir)
  await h.page.click('[data-testid="new-task-submit"]')
  await h.page.waitForSelector('[data-testid="task-item"]', { timeout: 20_000 })
}

async function send(h: Harness, text: string): Promise<void> {
  await h.page.fill('.composer__input', text)
  await h.page.click('[data-testid="send-button"]')
}

/*
 * 读主进程里的桩调用记录。
 *
 * 注意 `ElectronApplication.evaluate` 的回调第一个参数是 electron 模块（不是自定义 arg），
 * 所以这里不传 arg、在回调里直接从 globalThis 取；返回值按 unknown 收窄，
 * 避免 `Promise<any>` 一路漏进断言。
 */
async function flashLog(h: Harness): Promise<boolean[]> {
  const raw: unknown = await h.app.evaluate(() => {
    const g = globalThis as unknown as Record<string, unknown>
    return g['__flash'] ?? []
  })
  return Array.isArray(raw) ? (raw as boolean[]) : []
}

async function noteLog(h: Harness): Promise<Array<Record<string, unknown>>> {
  const raw: unknown = await h.app.evaluate(() => {
    const g = globalThis as unknown as Record<string, unknown>
    return g['__notes'] ?? []
  })
  return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
}

async function notifications(h: Harness): Promise<Array<{ title: string; body: string }>> {
  return (await noteLog(h)).filter(
    (item): item is { title: string; body: string } =>
      typeof item['title'] === 'string' && typeof item['body'] === 'string'
  )
}

async function minimize(h: Harness): Promise<void> {
  await h.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.minimize()
  })
}

async function isMinimized(h: Harness): Promise<boolean> {
  return h.app.evaluate(
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMinimized() ?? false
  )
}

describe('A45 审批提醒（默认 focus 档）', () => {
  let h: Harness

  beforeAll(async () => {
    h = await launch({
      MOCK_PI_APPROVAL_DELAY_MS: '1500',
      MOCK_PI_APPROVAL_TIMEOUT_MS: '10000'
    })
  }, 120_000)

  afterAll(async () => {
    await h?.app.close().catch(() => {})
    if (h !== undefined) await rm(h.tempRoot, { recursive: true, force: true }).catch(() => {})
  })

  it('E1 最小化 + 审批到达 → 还原 + 闪烁 + 通知', async () => {
    await createTask(h)
    // 先点发送再最小化：最小化窗口的合成器可能节流点击（见 §4.3 时序注意）
    await send(h, '列出目录')
    await minimize(h)

    await expect.poll(async () => isMinimized(h), { timeout: 8_000 }).toBe(false)
    await h.page.waitForSelector('[data-testid="approval-dialog"]', { timeout: 20_000 })

    expect((await flashLog(h))[0]).toBe(true)
    const notes = await notifications(h)
    expect(notes.length).toBeGreaterThan(0)
    expect(notes[0]?.title).toBe('pi-desktop：等待工具审批')
    expect(notes[0]?.body).toContain('bash')
    expect(notes[0]?.body).toContain('ls -la')
  })

  it('E2 回答后收尾 → stopFlash + 关通知', async () => {
    // 只认「回答之后新增」的停闪：E1 的 focus 动作已经产生过一条 false，
    // 若按「存在 false」断言，这条用例在 respond 还没走完时就恒真（假绿）。
    const baseline = (await flashLog(h)).length
    await h.page.click('[data-testid="approval-allow-once"]')
    await expect
      .poll(async () => (await flashLog(h)).length, { timeout: 10_000 })
      .toBeGreaterThan(baseline)
    expect((await flashLog(h)).at(-1)).toBe(false)
    const notes = await noteLog(h)
    expect(notes.at(-1)).toEqual({ closed: true })
  })

  it('E6 off 档：不还原、不闪、不通知，但审批弹窗本身仍在', async () => {
    // 设置页选 off 并保存（以磁盘 config.json 为准判断保存完成）
    await h.page.click('.settings-toggle > summary')
    await h.page.selectOption('[data-testid="settings-approval-alert"]', 'off')
    await h.page.click('[data-testid="settings-save"]')
    const configPath = join(h.tempRoot, 'userdata', 'config.json')
    await expect
      .poll(
        async () => {
          try {
            const raw = JSON.parse(await readFile(configPath, 'utf8')) as {
              config?: { approvalAlert?: string }
            }
            return raw.config?.approvalAlert
          } catch {
            return undefined
          }
        },
        { timeout: 10_000 }
      )
      .toBe('off')
    await h.page.click('.settings-toggle > summary')

    const flashBefore = (await flashLog(h)).length
    const notesBefore = (await noteLog(h)).length

    await createTask(h)
    await send(h, 'off 档审批')
    await minimize(h)
    await new Promise((resolveWait) => setTimeout(resolveWait, 3_000))

    expect(await isMinimized(h)).toBe(true)
    expect((await flashLog(h)).length).toBe(flashBefore)
    expect((await noteLog(h)).length).toBe(notesBefore)
    // 提醒开关不影响审批链路本身
    expect(await h.page.locator('[data-testid="approval-dialog"]').count()).toBe(1)

    await h.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.restore()
    })
    await h.page.waitForSelector('[data-testid="approval-dialog"]', { timeout: 10_000 })
    await h.page.click('[data-testid="approval-allow-once"]')
  })
})

describe('A45 E5 超时收尾（独立实例：更短的审批时钟）', () => {
  let h: Harness

  beforeAll(async () => {
    h = await launch({
      MOCK_PI_APPROVAL_DELAY_MS: '1500',
      MOCK_PI_APPROVAL_TIMEOUT_MS: '2000'
    })
  }, 120_000)

  afterAll(async () => {
    await h?.app.close().catch(() => {})
    if (h !== undefined) await rm(h.tempRoot, { recursive: true, force: true }).catch(() => {})
  })

  it('E5 超时自动拒绝 → stopFlash + 关通知 + banner', async () => {
    await createTask(h)
    await send(h, '超时审批')
    await minimize(h)

    await expect.poll(async () => isMinimized(h), { timeout: 10_000 }).toBe(false)
    await expect
      .poll(async () => (await flashLog(h)).filter((flag) => !flag).length, { timeout: 20_000 })
      .toBeGreaterThan(0)
    await expect
      .poll(async () => (await noteLog(h)).some((item) => item['closed'] === true), {
        timeout: 10_000
      })
      .toBe(true)
    await expect
      .poll(async () => h.page.textContent('[data-testid="error-banner"]'), { timeout: 20_000 })
      .toContain('审批超时')
  })
})

describe('A45 跨任务可见性（独立实例：每个用例都从干净状态开始）', () => {
  let h: Harness
  /** E7 建立的两个任务 id，E8 复用 */
  let crossA = ''
  let crossB = ''

  beforeAll(async () => {
    /*
     * 审批延迟 3s 是**为了确定性**：E7 需要在审批到达之前完成「切回任务 A」。
     * 延迟设 0 时两者是竞态 —— 审批先到就会渲染模态弹窗（aria-modal），
     * 遮罩会挡住侧栏的任务行点击，CI 上（慢机）因此稳定失败。
     */
    h = await launch({ MOCK_PI_APPROVAL_DELAY_MS: '3000', MOCK_PI_APPROVAL_TIMEOUT_MS: '30000' })
  }, 120_000)

  afterAll(async () => {
    await h?.app.close().catch(() => {})
    if (h !== undefined) await rm(h.tempRoot, { recursive: true, force: true }).catch(() => {})
  })

  it('E7 跨任务：后台任务产生审批 → 徽标 + 跳转条', async () => {
    // 两个任务：A 先建（稍后被选中），B 负责在后台跑出审批
    await createTask(h)
    const idsAfterFirst = await h.page.$$eval('[data-testid="task-item"]', (items) =>
      items.map((item) => item.getAttribute('data-task-id') ?? '')
    )
    await createTask(h)

    // 在 B 里发消息后立刻切回 A：这才是真实场景 —— 审批发生在**没被选中的任务**上，
    // 弹窗从来不会出现（夹具延迟 3s，保证切换先完成）
    await send(h, 'B 任务')
    crossA = idsAfterFirst[0] ?? ''
    expect(crossA.length).toBeGreaterThan(0)
    await h.page.click(`[data-testid="task-item"][data-task-id="${crossA}"]`)
    // 切换必须真的完成：否则后面会误判成「弹窗该出现却没出现」
    await expect
      .poll(
        async () =>
          h.page
            .locator(`[data-testid="task-item"][data-task-id="${crossA}"]`)
            .evaluate((el) => el.classList.contains('task-item--active')),
        { timeout: 10_000 }
      )
      .toBe(true)

    const allIds = await h.page.$$eval('[data-testid="task-item"]', (items) =>
      items.map((item) => item.getAttribute('data-task-id') ?? '')
    )
    crossB = allIds.find((id) => id !== crossA) ?? ''
    expect(crossB.length).toBeGreaterThan(0)

    // 审批到达：当前任务是 A，B 的弹窗不该渲染，改由跳转条 + 徽标提示
    await h.page.waitForSelector('[data-testid="approval-elsewhere"]', { timeout: 20_000 })
    expect(await h.page.textContent('[data-testid="approval-elsewhere"]')).toContain('bash')
    expect(await h.page.isVisible('[data-testid="approval-dialog"]')).toBe(false)
    await expect
      .poll(
        async () =>
          h.page
            .locator(
              `[data-testid="task-item"][data-task-id="${crossB}"] [data-testid="task-approval-badge"]`
            )
            .count(),
        { timeout: 10_000 }
      )
      .toBe(1)
  })

  it('E8 点「查看」跳回该任务，弹窗重新出现', async () => {
    await h.page.click('[data-testid="approval-elsewhere-jump"]')
    await h.page.waitForSelector('[data-testid="approval-dialog"]', { timeout: 10_000 })
    await expect
      .poll(
        async () =>
          h.page
            .locator(`[data-testid="task-item"][data-task-id="${crossB}"]`)
            .evaluate((el) => el.classList.contains('task-item--active')),
        { timeout: 10_000 }
      )
      .toBe(true)
    await expect
      .poll(async () => h.page.locator('[data-testid="approval-elsewhere"]').count(), {
        timeout: 10_000
      })
      .toBe(0)
    await h.page.click('[data-testid="approval-allow-once"]')
  })
})
