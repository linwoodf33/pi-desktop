import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { describe, expect, it } from 'vitest'

/**
 * A43 返工 3：探测失败后的「重试」（force 重探）。
 *
 * 守两件事（都是用户可直接感知的）：
 * 1. `unsupported`（没装 pi-open-agents）也有重试入口。探测结论缓存 600s，
 *    用户在应用**运行中**装上扩展后，点一次重试就该生效，不必等 10 分钟或重启；
 * 2. 重试若仍失败，文案要说「已重试」，否则用户观感是「点了没反应」。
 *
 * mock 的 two 个开关（见 tests/integration/fixtures/mock-pi.mjs）：
 * - `MOCK_PI_HELP_HAS_AGENT_FILE`：按文件内容判定 `--help` 里有没有 `--agent`
 *   （E2E 运行期改文件 = 模拟「刚装上扩展」）；
 * - `MOCK_PI_HELP_LOG`：每次 `--help` 追加一行，用来证明重试真的重新 spawn 了探测。
 */
const APP_ROOT = process.cwd()
const MOCK_PI = resolve(APP_ROOT, 'tests/integration/fixtures/mock-pi.mjs')

async function prepareRoot(prefix: string): Promise<{
  root: string
  agentDir: string
  workDir: string
  sessionDir: string
}> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const agentDir = join(root, 'agent')
  const workDir = join(root, 'workspace')
  const sessionDir = join(root, 'sessions')
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await mkdir(workDir, { recursive: true })
  await mkdir(sessionDir, { recursive: true })
  await writeFile(
    join(agentDir, 'agents', 'scout.md'),
    '---\nname: scout\nmode: primary\n---\n\n正文\n',
    'utf8'
  )
  return { root, agentDir, workDir, sessionDir }
}

async function launchApp(
  root: string,
  workDir: string,
  extraEnv: Record<string, string>
): Promise<{ app: ElectronApplication; page: Page }> {
  // 走 §7 约束 11 的 cmd.exe 分支：与其它 E2E 保持同一种启动形态
  const wrapper = join(root, 'mock-pi.cmd')
  await writeFile(wrapper, `@echo off\r\nnode "${MOCK_PI}" %*\r\n`, 'utf8')
  const app = await electron.launch({
    args: ['.', `--user-data-dir=${join(root, 'userdata')}`],
    cwd: APP_ROOT,
    env: { ...process.env, PI_DESKTOP_PI_COMMAND: wrapper, ...extraEnv }
  })
  const page = await app.firstWindow()
  await page.waitForSelector('[data-testid="bridge-status"]', { timeout: 60_000 })
  // 原生目录对话框无法自动化：主进程内替换（不改产品代码）
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [dir] })
  }, workDir)
  return { app, page }
}

const helpProbeCount = async (logFile: string): Promise<number> => {
  const raw = await readFile(logFile, 'utf8').catch(() => '')
  return raw.split('\n').filter((line) => line.trim().length > 0).length
}

describe('A43：unsupported 也开放重试（force 穿透 600s 缓存）', () => {
  it('两处按钮都可见；仍失败时显示「已重试」；运行中装上扩展后点重试立即生效', async () => {
    const { root, agentDir, workDir, sessionDir } = await prepareRoot(
      'pi-desktop-e2e-agent-retry-unsupported-'
    )
    const flagFile = join(root, 'help-has-agent.txt')
    const logFile = join(root, 'help-probe.log')
    await writeFile(flagFile, '0', 'utf8')
    const { app, page } = await launchApp(root, workDir, {
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      MOCK_PI_HELP_HAS_AGENT: '0',
      MOCK_PI_HELP_HAS_AGENT_FILE: flagFile,
      MOCK_PI_HELP_LOG: logFile
    })
    try {
      // ① 新建任务弹层：hint 指向扩展，且重试按钮可见
      await page.click('[data-testid="new-task-button"]')
      await page.waitForSelector('[data-testid="new-task-dialog"]', { timeout: 20_000 })
      const newTaskHint = page.locator('[data-testid="new-task-agent-hint"]')
      await expect
        .poll(async () => (await newTaskHint.textContent()) ?? '', { timeout: 30_000 })
        .toContain('pi-open-agents')
      const newTaskRetry = page.locator('[data-testid="new-task-agent-retry"]')
      expect(await newTaskRetry.count()).toBe(1)

      // ② 仍为 unsupported 时点重试 → 必须明确「已重试」（不能像没反应）
      await newTaskRetry.click()
      await expect
        .poll(async () => (await newTaskHint.textContent()) ?? '', { timeout: 30_000 })
        .toContain('已重试')

      // ③ 建任务（agent 选择器此时仍禁用，但任务照常可建）
      await page.click('[data-testid="new-task-pick-directory"]')
      await expect
        .poll(async () => page.inputValue('[data-testid="new-task-cwd"]'), { timeout: 10_000 })
        .toBe(workDir)
      await page.click('[data-testid="new-task-submit"]')
      await page.waitForSelector('[data-testid="task-item"]', { timeout: 30_000 })

      // ④ Composer 里的 AgentSwitcher：同样给重试
      await page.click('[data-testid="composer-agent"]')
      const switchHint = page.locator('[data-testid="agent-switch-hint"]')
      await expect
        .poll(async () => (await switchHint.textContent()) ?? '', { timeout: 30_000 })
        .toContain('pi-open-agents')
      const switchRetry = page.locator('[data-testid="agent-switch-retry"]')
      expect(await switchRetry.count()).toBe(1)
      await switchRetry.click()
      await expect
        .poll(async () => (await switchHint.textContent()) ?? '', { timeout: 30_000 })
        .toContain('已重试')

      // ⑤ 运行中「装上扩展」：改 mock 的 help 结论，点重试即应生效（不等 600s 缓存）
      await writeFile(flagFile, '1', 'utf8')
      await switchRetry.click()
      const select = page.locator('[data-testid="agent-switch-select"]')
      await expect.poll(async () => select.isEnabled(), { timeout: 30_000 }).toBe(true)
      expect(await page.isDisabled('[data-testid="agent-switch-apply"]')).toBe(false)

      // 重试真的重新跑了探测（初始 + 弹层重试 + 切换器两次重试 ≥ 4 次 --help）
      await expect
        .poll(async () => helpProbeCount(logFile), { timeout: 15_000 })
        .toBeGreaterThanOrEqual(4)
    } finally {
      await app.close().catch(() => {})
      await rm(root, { recursive: true, force: true }).catch(() => {})
    }
  }, 240_000)
})

describe('A43：unknown（探测超时）也有重试，成功后自愈', () => {
  it('--help 挂起 → hint 说超时且不提扩展；删掉挂起后点重试 → 选择器可用', async () => {
    const { root, agentDir, workDir, sessionDir } = await prepareRoot(
      'pi-desktop-e2e-agent-retry-timeout-'
    )
    const hangFile = join(root, 'help-hang.txt')
    const logFile = join(root, 'help-probe.log')
    await writeFile(hangFile, '1', 'utf8')
    const { app, page } = await launchApp(root, workDir, {
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      // 超时压到 1.5s：既覆盖 unknown 路径，又不让用例等 25s
      PI_DESKTOP_AGENT_PROBE_TIMEOUT_MS: '1500',
      MOCK_PI_HELP_HANG_FILE: hangFile,
      MOCK_PI_HELP_HANG_MS: '3000',
      MOCK_PI_HELP_LOG: logFile
    })
    try {
      await page.click('[data-testid="new-task-button"]')
      await page.waitForSelector('[data-testid="new-task-dialog"]', { timeout: 20_000 })
      const hint = page.locator('[data-testid="new-task-agent-hint"]')
      await expect
        .poll(async () => (await hint.textContent()) ?? '', { timeout: 40_000 })
        .toContain('检测超时')
      const hintText = (await hint.textContent()) ?? ''
      // 超时 ≠ 没装扩展：不能误导用户去装 pi-open-agents
      expect(hintText).not.toContain('pi-open-agents')
      const retry = page.locator('[data-testid="new-task-agent-retry"]')
      expect(await retry.count()).toBe(1)

      // 挂起消失后点重试：force 立即生效，选择器恢复可用
      await rm(hangFile, { force: true })
      await retry.click()
      const select = page.locator('[data-testid="new-task-agent"]')
      await expect.poll(async () => select.isEnabled(), { timeout: 40_000 }).toBe(true)
    } finally {
      await app.close().catch(() => {})
      await rm(root, { recursive: true, force: true }).catch(() => {})
    }
  }, 240_000)
})
