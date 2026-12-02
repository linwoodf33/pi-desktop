import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * A43：连接器（MCP 服务器）面板 E2E。
 *
 * 与 A37 插件 E2E 同一条隔离策略，理由也一样 —— 面板读写的对象是「用户自己的配置文件」，
 * 一旦落到开发机真实目录上，断言就不再描述任何事实：
 *
 * 1. `PI_CODING_AGENT_DIR` 指到本文件自己的临时目录：**全局 `mcp.json` 就在这里**，
 *    面板的读写路径天然与 `~/.pi/agent` 隔离（连备份文件也落在临时目录）。
 * 2. `MOCK_PI_AGENT_DIR` 必须与它同一个目录：mock 的 `mcp list` 分支按这个目录里的
 *    `mcp.json` 回放「连上了几个服务器」，与主进程写的是同一份文件才谈得上「探测的是刚配的东西」。
 * 3. `PI_CODING_AGENT_SESSION_DIR` / `--user-data-dir` 同样指进临时目录。
 *
 * 全程 `expect.poll`：面板的列表、警告、探测结论全是 IPC 异步读回来的派生渲染，
 * `waitForSelector` 只能等到「某一瞬间存在」，抓不到「写盘并重读后的终态」。
 *
 * 项目作用域（`.pi/mcp.json`）不在这里覆盖：它需要先建任务并给原生对话框打桩，
 * 成本远高于收益，已由 `tests/unit/mcp-config-store.test.ts`（S3/S4/S13/S20）与
 * `ipc-router` 的 project 分支覆盖。
 */
const APP_ROOT = process.cwd()
const MOCK_PI = resolve(APP_ROOT, 'tests/integration/fixtures/mock-pi.mjs')

/**
 * 读文本时必须容忍「元素还没渲染」：面板大部分区块是条件渲染的（警告区在无警告时
 * 根本不存在）。直接 `textContent()` 会抛 not-found，在 `expect.poll` 里就变成硬失败。
 */
async function textOf(target: Page, selector: string): Promise<string> {
  const locator = target.locator(selector).first()
  if ((await locator.count()) === 0) return ''
  return (await locator.textContent()) ?? ''
}

interface LaunchedApp {
  app: ElectronApplication
  page: Page
  tempRoot: string
  agentDir: string
  /** 全局 mcp.json 的落点（面板写入的唯一目标） */
  mcpFile: string
}

/** 起一个完全隔离的实例；`mcp` 为 undefined 时连 `mcp.json` 都不预置 */
async function launchApp(
  tag: string,
  options: {
    mcp?: unknown
    mode?: 'ok' | 'fail' | 'noop'
    rawMcp?: string
    /** 预置 settings.json（A43 补丁：用来构造「内置 MCP 被关 / 被扩展接管」的场景） */
    settings?: unknown
  } = {}
): Promise<LaunchedApp> {
  const tempRoot = await mkdtemp(join(tmpdir(), `pi-desktop-e2e-connectors-${tag}-`))
  const agentDir = join(tempRoot, 'agent')
  const sessionDir = join(tempRoot, 'sessions')
  const mcpFile = join(agentDir, 'mcp.json')

  await mkdir(agentDir, { recursive: true })
  await mkdir(sessionDir, { recursive: true })

  if (options.settings !== undefined) {
    await writeFile(
      join(agentDir, 'settings.json'),
      `${JSON.stringify(options.settings, null, 2)}
`,
      'utf8'
    )
  }

  if (options.rawMcp !== undefined) {
    await writeFile(mcpFile, options.rawMcp, 'utf8')
  } else if (options.mcp !== undefined) {
    await writeFile(mcpFile, `${JSON.stringify(options.mcp, null, 2)}\n`, 'utf8')
  }

  // Windows：走 `.cmd` 包装，与真实 pi.cmd 同一条 spawn 分支（§7 约束 11）
  const wrapper = join(tempRoot, 'mock-pi.cmd')
  await writeFile(wrapper, `@echo off\r\nnode "${MOCK_PI}" %*\r\n`, 'utf8')

  const app = await electron.launch({
    args: ['.', `--user-data-dir=${join(tempRoot, 'userdata')}`],
    cwd: APP_ROOT,
    env: {
      ...process.env,
      PI_DESKTOP_PI_COMMAND: wrapper,
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      // mock 的 `mcp list` 分支按这个目录里的 mcp.json 回放连接结论
      MOCK_PI_AGENT_DIR: agentDir,
      MOCK_PI_MCP_MODE: options.mode ?? 'ok'
    }
  })
  const page = await app.firstWindow()
  // 启动即有一次 pi 自检；等到徽标出现才保证 locate/launch 已就绪（探测按钮的可用性依赖它）
  await page.waitForSelector('[data-testid="bridge-status"]', { timeout: 60_000 })

  return { app, page, tempRoot, agentDir, mcpFile }
}

/** 读回写盘后的 mcp.json（断言唯一事实：磁盘内容，不是界面文案） */
async function readMcp(file: string): Promise<Record<string, unknown>> {
  const text = await readFile(file, 'utf8')
  return JSON.parse(text) as Record<string, unknown>
}

describe('A43 连接器面板 —— 空配置', () => {
  let launched: LaunchedApp

  beforeAll(async () => {
    launched = await launchApp('empty', { mode: 'ok' })
  }, 180_000)

  afterAll(async () => {
    await launched?.app.close().catch(() => {})
    if (launched !== undefined) {
      await rm(launched.tempRoot, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('E1 顶栏位置：连接器按钮在「技能」之后、「插件」之前', async () => {
    await expect
      .poll(async () => launched.page.locator('[data-testid="open-connectors"]').count(), {
        timeout: 30_000
      })
      .toBe(1)

    // 用 DOM 里的 data-testid 顺序直接比较索引：比「视觉上靠右」可靠，也比 class 顺序稳
    const order = await launched.page.evaluate(() => {
      const ids = Array.from(document.querySelectorAll('[data-testid]')).map(
        (element) => (element as HTMLElement).dataset.testid ?? ''
      )
      return {
        skills: ids.indexOf('open-skills'),
        connectors: ids.indexOf('open-connectors'),
        plugins: ids.indexOf('open-plugins')
      }
    })

    expect(order.skills).toBeGreaterThanOrEqual(0)
    expect(order.connectors).toBeGreaterThan(order.skills)
    expect(order.connectors).toBeLessThan(order.plugins)
  }, 60_000)

  it('E2 空态：面板打开只看不写（mcp.json 不被创建）', async () => {
    const { page, mcpFile } = launched
    await page.click('[data-testid="open-connectors"]')
    await page.waitForSelector('[data-testid="connectors-panel"]', { timeout: 20_000 })

    await expect
      .poll(() => textOf(page, '[data-testid="connectors-empty"]'), { timeout: 20_000 })
      .toContain('还没有配置')

    // 只读面板绝不能顺手建文件：那会让「用户什么都没做」也留下磁盘痕迹
    const exists = await readFile(mcpFile, 'utf8').then(
      () => true,
      () => false
    )
    expect(exists).toBe(false)
  }, 60_000)

  it('E3 新增 stdio 服务器：落盘内容精确匹配，界面显示掩码而非明文', async () => {
    const { page, mcpFile } = launched
    await page.click('[data-testid="connectors-add"]')
    await page.waitForSelector('[data-testid="connector-form"]', { timeout: 10_000 })

    await page.fill('[data-testid="connector-form-name"]', 'github-tools')
    await page.fill('[data-testid="connector-form-command"]', 'npx')
    await page.fill(
      '[data-testid="connector-form-args"]',
      '-y\n@modelcontextprotocol/server-github'
    )

    // env 一行：值用 ${VAR} 引用（引用本身不是秘密，掩码会原样显示）
    await page.click('[data-testid="connector-form-env-add"]')
    await page.fill('[data-testid="connector-form-env-key-0"]', 'GITHUB_TOKEN')
    await page.fill('[data-testid="connector-form-env-value-0"]', '${GH_TOKEN}')

    await page.click('[data-testid="connector-form-save"]')

    await expect
      .poll(async () => (await readMcp(mcpFile)).mcpServers, { timeout: 20_000 })
      .toEqual({
        'github-tools': {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: '${GH_TOKEN}' }
        }
      })

    const item = page.locator('[data-testid="connector-item"]').first()
    await expect.poll(async () => item.count(), { timeout: 20_000 }).toBe(1)
    expect(await textOf(page, '[data-testid="connector-item-name"]')).toBe('github-tools')
    // 掩码口径：`${VAR}` 原样（看得出引用的是哪个变量）
    expect(await textOf(page, '[data-testid="connector-item"]')).toContain(
      'GITHUB_TOKEN=${GH_TOKEN}'
    )
  }, 120_000)

  it('E5 启停：勾掉后写 enabled:false，再勾回来恢复', async () => {
    const { page, mcpFile } = launched
    const toggle = page.locator('[data-testid="connector-enabled"]').first()

    // 受控 checkbox：点一下不立即翻转（值来自服务端重读），所以用 click 而不是 uncheck/check
    await toggle.click()
    await expect
      .poll(async () => (await readMcp(mcpFile)).mcpServers, { timeout: 20_000 })
      .toMatchObject({ 'github-tools': { enabled: false } })

    await toggle.click()
    // 再启用时**删掉**该键而不是写 true：`enabled` 缺省即 true，留一个 true 只是噪声
    await expect
      .poll(
        async () => {
          const servers = (await readMcp(mcpFile)).mcpServers as
            Record<string, Record<string, unknown>> | undefined
          return servers?.['github-tools'] !== undefined && 'enabled' in servers['github-tools']
        },
        { timeout: 20_000 }
      )
      .toBe(false)
  }, 120_000)

  it('E7 探测：connected 结论进结果区，配置未被改动', async () => {
    const { page, mcpFile } = launched
    const before = await readFile(mcpFile, 'utf8')

    await page.click('[data-testid="connector-probe"]')
    await expect
      .poll(() => textOf(page, '[data-testid="connector-probe-result"]'), { timeout: 40_000 })
      .toContain('connected')

    expect(await textOf(page, '[data-testid="connector-probe-result"]')).toContain('github-tools')
    // 探测是只读动作：不能因为「点了一下」就改了文件
    expect(await readFile(mcpFile, 'utf8')).toBe(before)
  }, 120_000)

  it('E6 删除：行内二次确认后条目消失，mcpServers 变成空对象', async () => {
    const { page, mcpFile } = launched
    await page.click('[data-testid="connector-delete"]')
    await expect
      .poll(async () => page.locator('[data-testid="connector-delete-confirm"]').count(), {
        timeout: 10_000
      })
      .toBe(1)

    await page.click('[data-testid="connector-delete-confirm"]')
    await expect
      .poll(async () => (await readMcp(mcpFile)).mcpServers, { timeout: 20_000 })
      .toEqual({})
    await expect
      .poll(async () => page.locator('[data-testid="connectors-empty"]').count(), {
        timeout: 20_000
      })
      .toBe(1)
  }, 120_000)
})

describe('A43 连接器面板 —— 预置条目 + 探测失败', () => {
  let launched: LaunchedApp

  /** 手写条目里带 `oauth` / 自定义键：编辑后必须原样保留（未建模字段不能被我方吞掉） */
  const SEEDED = {
    $schema: 'https://example.com/mcp.schema.json',
    mcpServers: {
      docs: {
        url: 'https://example.com/mcp',
        timeout: 30,
        exposure: 'direct',
        oauth: { clientName: 'Claude Code' },
        customFlag: true
      }
    }
  }

  beforeAll(async () => {
    launched = await launchApp('seeded', { mcp: SEEDED, mode: 'fail' })
  }, 180_000)

  afterAll(async () => {
    await launched?.app.close().catch(() => {})
    if (launched !== undefined) {
      await rm(launched.tempRoot, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('E4 编辑：改 timeout/description，未建模字段（含顶层 $schema）原样保留', async () => {
    const { page, mcpFile } = launched
    await page.click('[data-testid="open-connectors"]')
    await page.waitForSelector('[data-testid="connectors-panel"]', { timeout: 20_000 })

    await expect
      .poll(async () => page.locator('[data-testid="connector-item"]').count(), {
        timeout: 20_000
      })
      .toBe(1)

    await page.click('[data-testid="connector-edit"]')
    await page.waitForSelector('[data-testid="connector-form"]', { timeout: 10_000 })
    // 超时/暴露方式收在「高级」折叠里：不展开就没有可见的输入框可填
    await page.click('[data-testid="connector-form-advanced"]')
    await page.fill('[data-testid="connector-form-timeout"]', '45')
    await page.fill('[data-testid="connector-form-description"]', '产品文档搜索')
    await page.click('[data-testid="connector-form-save"]')

    await expect
      .poll(async () => (await readMcp(mcpFile)).mcpServers, { timeout: 20_000 })
      .toEqual({
        docs: {
          url: 'https://example.com/mcp',
          timeout: 45,
          exposure: 'direct',
          description: '产品文档搜索',
          oauth: { clientName: 'Claude Code' },
          customFlag: true
        }
      })
    // `toEqual` 会把 undefined 键当成「不存在」，上面那条已覆盖；这里再钉顶层未知键
    expect((await readMcp(mcpFile))['$schema']).toBe(SEEDED['$schema'])
  }, 120_000)

  it('E7b 探测失败：exit 1 + JSON 仍给出结论，界面不崩、配置不改', async () => {
    const { page, mcpFile } = launched
    const before = await readFile(mcpFile, 'utf8')

    await page.click('[data-testid="connector-probe"]')
    await expect
      .poll(() => textOf(page, '[data-testid="connector-probe-result"]'), { timeout: 40_000 })
      .toContain('failed')

    // 面板仍在（没有因为「探测结论为坏」被异常打断）
    expect(await page.locator('[data-testid="connectors-panel"]').count()).toBe(1)
    expect(await readFile(mcpFile, 'utf8')).toBe(before)
    // 脱敏：mock 在 stderr 里放了一个像密钥的串，探测输出不得原样带回
    expect(await textOf(page, '[data-testid="connector-probe-result"]')).not.toContain(
      'super-secret-token'
    )
  }, 120_000)
})

describe('A43 连接器面板 —— 坏 JSON 降级', () => {
  let launched: LaunchedApp

  beforeAll(async () => {
    launched = await launchApp('broken', { rawMcp: '{ "mcpServers": { broken' })
  }, 180_000)

  afterAll(async () => {
    await launched?.app.close().catch(() => {})
    if (launched !== undefined) {
      await rm(launched.tempRoot, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('E8 坏 JSON：面板给出警告而不是崩溃，保存被拒且文件字节不变', async () => {
    const { page, mcpFile } = launched
    const before = await readFile(mcpFile, 'utf8')

    await page.click('[data-testid="open-connectors"]')
    await page.waitForSelector('[data-testid="connectors-panel"]', { timeout: 20_000 })

    // 坏文件按「空清单 + 警告」降级：列表可见、警告可见，都不是异常页
    await expect
      .poll(() => textOf(page, '[data-testid="connectors-warnings"]'), { timeout: 20_000 })
      .toContain('JSON')

    await page.click('[data-testid="connectors-add"]')
    await page.fill('[data-testid="connector-form-name"]', 'anything')
    await page.fill('[data-testid="connector-form-command"]', 'echo')
    await page.click('[data-testid="connector-form-save"]')

    await expect
      .poll(() => textOf(page, '[data-testid="connector-form-error"]'), { timeout: 20_000 })
      .toContain('JSON')

    // 拒改的判据是「文件一个字节都没动」：覆盖一个坏文件比报错更糟
    expect(await readFile(mcpFile, 'utf8')).toBe(before)
  }, 120_000)
})

describe('A43 连接器面板 —— 会话内 MCP 不可用提示', () => {
  let launched: LaunchedApp

  beforeAll(async () => {
    launched = await launchApp('runtime-off', { settings: { extensions: ['-builtin:mcp'] } })
  }, 180_000)

  afterAll(async () => {
    await launched?.app.close().catch(() => {})
    if (launched !== undefined) {
      await rm(launched.tempRoot, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('E9 内置 MCP 被关时，列表上方给出「会话内不生效」+ 可操作提示', async () => {
    const { page } = launched
    await page.click('[data-testid="open-connectors"]')
    await page.waitForSelector('[data-testid="connectors-panel"]', { timeout: 20_000 })

    const warning = page.locator('[data-testid="connectors-runtime-warning"]')
    await expect.poll(async () => warning.count(), { timeout: 20_000 }).toBe(1)
    const text = (await warning.textContent()) ?? ''
    // 结论、来源、可操作下一步三者都要在，否则用户只知道坏了不知道该干什么
    expect(text).toContain('内置 MCP 已关闭')
    expect(text).toContain('-builtin:mcp')
    expect(text).toContain('pi mcp')
  }, 120_000)
})

describe('A43 连接器面板 —— 会话内 MCP 被扩展接管', () => {
  let launched: LaunchedApp

  beforeAll(async () => {
    // 用户机器的真实形态：装了注册 `/mcp` 的适配器（此时 mcp.json 同样不生效）
    launched = await launchApp('runtime-replaced', {
      settings: { packages: ['npm:pi-mcp-adapter'] }
    })
  }, 180_000)

  afterAll(async () => {
    await launched?.app.close().catch(() => {})
    if (launched !== undefined) {
      await rm(launched.tempRoot, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('E10 被扩展接管时，提示指向扩展的 /mcp 而不是让人去删配置', async () => {
    const { page } = launched
    await page.click('[data-testid="open-connectors"]')
    await page.waitForSelector('[data-testid="connectors-panel"]', { timeout: 20_000 })

    const warning = page.locator('[data-testid="connectors-runtime-warning"]')
    await expect.poll(async () => warning.count(), { timeout: 20_000 }).toBe(1)
    const text = (await warning.textContent()) ?? ''
    expect(text).toContain('由扩展接管')
    expect(text).toContain('pi-mcp-adapter')
    expect(text).toContain('/mcp')
  }, 120_000)
})

describe('A43 连接器面板 —— 只测这一台', () => {
  let launched: LaunchedApp

  beforeAll(async () => {
    // 一台真的能握手的 stdio 服务器（最小 MCP 夹具）+ 一台连不上的邻居：
    // 单台测试的判据就是「邻居坏着也不影响这一台的结论」。
    launched = await launchApp('probe-one', {
      mcp: {
        mcpServers: {
          mock: {
            command: process.execPath,
            args: [resolve(APP_ROOT, 'tests/integration/fixtures/mock-mcp-server.mjs')]
          },
          neighbour: { url: 'http://127.0.0.1:9/mcp' }
        }
      }
    })
  }, 180_000)

  afterAll(async () => {
    await launched?.app.close().catch(() => {})
    if (launched !== undefined) {
      await rm(launched.tempRoot, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('E11 条目上「测试这一台」：只连它，邻居坏着也照样 connected', async () => {
    const { page } = launched
    await page.click('[data-testid="open-connectors"]')
    await page.waitForSelector('[data-testid="connectors-panel"]', { timeout: 20_000 })

    await expect
      .poll(async () => page.locator('[data-testid="connector-item"]').count(), {
        timeout: 20_000
      })
      .toBe(2)

    const item = page.locator('[data-testid="connector-item"]').filter({ hasText: 'mock' }).first()
    await item.locator('[data-testid="connector-probe-one"]').click()

    await expect
      .poll(
        async () =>
          (await item
            .locator('[data-testid="connector-probe-one-result"]')
            .textContent()
            .catch(() => '')) ?? '',
        {
          timeout: 40_000
        }
      )
      .toContain('已连通')
    expect(
      await item.locator('[data-testid="connector-probe-one-result"]').textContent()
    ).toContain('2 个工具')
  }, 120_000)
})
