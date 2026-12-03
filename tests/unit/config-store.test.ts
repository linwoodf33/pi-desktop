import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  CONFIG_VERSION,
  createConfigStore,
  defaultConfigView,
  migrateConfig,
  persistedConfigSchema
} from '../../src/main/services/config-store'

/**
 * ConfigStore（§5.2）：持久化 + schema 校验 + 迁移（§9.1 U14 的密钥字段拒绝）。
 */
let dir: string
let filePath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pi-config-'))
  filePath = join(dir, 'config.json')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('默认值与启动', () => {
  it('没有配置文件时用默认值（并行 3 / 回收 30 分钟），且不创建文件', async () => {
    const store = createConfigStore({ filePath })
    expect(store.getConfigView()).toMatchObject({
      piCommand: 'pi',
      maxActiveSessions: 3,
      idleRecycleMinutes: 30,
      theme: 'system',
      chatFontSize: 'medium',
      approvalAlert: 'focus'
    })
    expect(store.getConfigView().sessionDir).toBeUndefined()
    await expect(readFile(filePath, 'utf8')).rejects.toThrow()
  })

  it('auto 环境变量 PI_DESKTOP_PI_COMMAND 仍作为默认 pi 命令（E2E 依赖）', () => {
    const store = createConfigStore({ filePath, env: { PI_DESKTOP_PI_COMMAND: 'C:/mock/pi.cmd' } })
    expect(store.getConfigView().piCommand).toBe('C:/mock/pi.cmd')
  })
})

describe('持久化与迁移', () => {
  it('update 落盘为带版本号的结构，重启后可读回', async () => {
    const store = createConfigStore({ filePath })
    const view = await store.update({ maxActiveSessions: 5, idleRecycleMinutes: 15, theme: 'nord' })
    expect(view.maxActiveSessions).toBe(5)

    const raw = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>
    expect(raw['version']).toBe(CONFIG_VERSION)
    expect(raw['config']).toMatchObject({ maxActiveSessions: 5, idleRecycleMinutes: 15 })

    const reopened = createConfigStore({ filePath })
    expect(reopened.getConfigView().maxActiveSessions).toBe(5)
    expect(reopened.getConfigView().theme).toBe('nord')
  })

  it('会话目录覆盖：空字符串表示恢复 pi 默认（落盘后字段消失）', async () => {
    const store = createConfigStore({ filePath })
    await store.update({ sessionDir: 'D:/pi-sessions' })
    expect(store.getConfigView().sessionDir).toBe('D:/pi-sessions')

    await store.update({ sessionDir: '   ' })
    expect(store.getConfigView().sessionDir).toBeUndefined()
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as { config: Record<string, unknown> }
    expect('sessionDir' in raw.config).toBe(false)
  })

  it('旧版裸配置对象（无 version 包裹）自动迁移到当前版本', () => {
    const migrated = migrateConfig(
      { piCommand: 'C:/old/pi.cmd', maxActiveSessions: 2 },
      {
        piCommand: 'pi',
        workspaceRoots: [],
        maxActiveSessions: 3,
        idleRecycleMinutes: 30,
        theme: 'system',
        chatFontSize: 'medium',
        approvalAlert: 'focus',
        permission: { enabled: true, tools: ['bash'], timeoutMs: 120_000, noUi: 'deny' }
      }
    )
    expect(migrated.config.piCommand).toBe('C:/old/pi.cmd')
    expect(migrated.config.maxActiveSessions).toBe(2)
    expect(migrated.config.idleRecycleMinutes).toBe(30)
    expect(migrated.warnings).toEqual([])
  })

  it('未知字段被丢弃并给出警告（不向前兼容地扩散未知道内容）', () => {
    const migrated = migrateConfig(
      { theme: 'dark', futureField: 'x' },
      {
        piCommand: 'pi',
        workspaceRoots: [],
        maxActiveSessions: 3,
        idleRecycleMinutes: 30,
        theme: 'system' as const,
        chatFontSize: 'medium',
        approvalAlert: 'focus',
        permission: { enabled: true, tools: ['bash'], timeoutMs: 120_000, noUi: 'deny' }
      }
    )
    expect(migrated.config.theme).toBe('pi-dark')
    expect(migrated.warnings.join()).toContain('忽略未知配置字段')
  })

  it('单个字段非法时逐字段回退，不废掉整份配置', () => {
    const migrated = migrateConfig(
      { maxActiveSessions: 'many', theme: 'dark' },
      {
        piCommand: 'pi',
        workspaceRoots: [],
        maxActiveSessions: 3,
        idleRecycleMinutes: 30,
        theme: 'system' as const,
        chatFontSize: 'medium',
        approvalAlert: 'focus',
        permission: { enabled: true, tools: ['bash'], timeoutMs: 120_000, noUi: 'deny' }
      }
    )
    expect(migrated.config.maxActiveSessions).toBe(3)
    expect(migrated.config.theme).toBe('pi-dark')
    expect(migrated.warnings.join()).toContain('maxActiveSessions')
  })

  it('配置文件不是合法 JSON 时回退默认值并给出警告（不覆盖原文件）', async () => {
    await writeFile(filePath, '{ not json', 'utf8')
    const store = createConfigStore({ filePath })
    expect(store.getConfigView().maxActiveSessions).toBe(3)
    expect(store.lastLoadWarning()).toContain('不是合法 JSON')
    expect(await readFile(filePath, 'utf8')).toBe('{ not json')
  })
})

describe('安全：禁止落盘任何密钥（§9.1 U14 / §7 约束 9、12）', () => {
  it('store.update 拒绝疑似密钥字段并给出字段路径', async () => {
    const store = createConfigStore({ filePath })
    await expect(
      store.update({ apiToken: 'sk-secret' } as unknown as Record<string, never>)
    ).rejects.toMatchObject({ code: 'VALIDATION', detail: 'apiToken' })
  })

  it('落盘 schema 拒绝未知字段（不会把多余内容写到磁盘）', () => {
    const result = persistedConfigSchema.safeParse({
      version: CONFIG_VERSION,
      config: {
        piCommand: 'pi',
        workspaceRoots: [],
        maxActiveSessions: 3,
        idleRecycleMinutes: 30,
        theme: 'system',
        approvalAlert: 'focus',
        password: 'hunter2'
      }
    })
    expect(result.success).toBe(false)
  })

  it('落盘文件里不出现 provider key / token 字样', async () => {
    const store = createConfigStore({ filePath })
    await store.update({ piCommand: 'C:/tools/pi.cmd' })
    const text = await readFile(filePath, 'utf8')
    expect(text.toLowerCase()).not.toMatch(/token|password|secret|apikey/)
  })
})

describe('A44：对话字体大小（chatFontSize）', () => {
  it('U5 老配置缺 chatFontSize → zod default 补 medium，且不落 warning', () => {
    const defaults = defaultConfigView({})
    const legacy: Record<string, unknown> = { ...defaults }
    delete legacy['chatFontSize']

    const migrated = migrateConfig(legacy, defaults)
    // 走完整 safeParse 成功路径（不是逐字段回退），因此没有 warning
    expect(migrated.config.chatFontSize).toBe('medium')
    expect(migrated.warnings).toEqual([])
  })

  it('U5b 更老的裸对象（只有部分字段）同样回落到 medium', () => {
    const migrated = migrateConfig({ piCommand: 'pi', maxActiveSessions: 2 }, defaultConfigView({}))
    expect(migrated.config.chatFontSize).toBe('medium')
  })

  it('U6 磁盘上的非法值回落 medium 并给出 warning', async () => {
    await writeFile(
      filePath,
      JSON.stringify({ version: CONFIG_VERSION, config: { chatFontSize: 'huge' } }),
      'utf8'
    )
    const store = createConfigStore({ filePath })
    expect(store.getConfigView().chatFontSize).toBe('medium')
    expect(store.lastLoadWarning()).toContain('chatFontSize')
  })

  it('U7 写入往返：落盘 + 重开仍为 large，且空补丁不清零', async () => {
    const store = createConfigStore({ filePath })
    expect((await store.update({ chatFontSize: 'large' })).chatFontSize).toBe('large')

    const raw = JSON.parse(await readFile(filePath, 'utf8')) as { config: { chatFontSize: string } }
    expect(raw.config.chatFontSize).toBe('large')
    expect(createConfigStore({ filePath }).getConfigView().chatFontSize).toBe('large')

    expect((await store.update({})).chatFontSize).toBe('large')
  })
})

describe('主题字段归一（升级兼容）', () => {
  it('历史值 dark / light 读盘时映射到同族主题，不重置为 system', async () => {
    await writeFile(
      filePath,
      JSON.stringify({ version: CONFIG_VERSION, config: { theme: 'dark' } }),
      'utf8'
    )
    expect(createConfigStore({ filePath }).getConfigView().theme).toBe('pi-dark')

    await writeFile(
      filePath,
      JSON.stringify({ version: CONFIG_VERSION, config: { theme: 'light' } }),
      'utf8'
    )
    expect(createConfigStore({ filePath }).getConfigView().theme).toBe('pi-light')
  })

  it('新主题 id 可持久化并读回', async () => {
    const store = createConfigStore({ filePath })
    await store.update({ theme: 'catppuccin-mocha' })
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as { config: { theme: string } }
    expect(raw.config.theme).toBe('catppuccin-mocha')
    expect(createConfigStore({ filePath }).getConfigView().theme).toBe('catppuccin-mocha')
  })

  it('非法主题值回退 system 并给出警告', async () => {
    await writeFile(
      filePath,
      JSON.stringify({ version: CONFIG_VERSION, config: { theme: 'no-such-theme' } }),
      'utf8'
    )
    expect(createConfigStore({ filePath }).getConfigView().theme).toBe('system')
  })
})

describe('A45：审批提醒档位（approvalAlert）', () => {
  it('U9a 默认值 = focus', () => {
    expect(createConfigStore({ filePath }).getConfigView().approvalAlert).toBe('focus')
  })

  it('U9b 老配置缺 approvalAlert → zod default 补 focus，且不落 warning', () => {
    const defaults = defaultConfigView({})
    const legacy: Record<string, unknown> = { ...defaults }
    delete legacy['approvalAlert']

    const migrated = migrateConfig(legacy, defaults)
    expect(migrated.config.approvalAlert).toBe('focus')
    expect(migrated.warnings).toEqual([])
  })

  it('U9c 磁盘非法值回落 focus 并给出 warning', async () => {
    await writeFile(
      filePath,
      JSON.stringify({ version: CONFIG_VERSION, config: { approvalAlert: 'loud' } }),
      'utf8'
    )
    const store = createConfigStore({ filePath })
    expect(store.getConfigView().approvalAlert).toBe('focus')
    expect(store.lastLoadWarning()).toContain('approvalAlert')
  })

  it('U9d 写入往返 + 空补丁不清零', async () => {
    const store = createConfigStore({ filePath })
    expect((await store.update({ approvalAlert: 'off' })).approvalAlert).toBe('off')

    const raw = JSON.parse(await readFile(filePath, 'utf8')) as {
      config: { approvalAlert: string }
    }
    expect(raw.config.approvalAlert).toBe('off')
    expect(createConfigStore({ filePath }).getConfigView().approvalAlert).toBe('off')

    expect((await store.update({})).approvalAlert).toBe('off')
  })
})
