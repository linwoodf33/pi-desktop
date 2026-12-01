import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  MAX_BACKUPS,
  createMcpConfigStore,
  type McpConfigStore
} from '../../src/main/services/mcp-config-store'
import {
  buildMcpEntry,
  mcpUpsertInputSchema,
  redactEntryForPreview,
  type McpUpsertInput
} from '../../src/shared/contracts/mcp'
import { IpcFailure } from '../../src/shared/contracts/result'

/**
 * 连接器（MCP）配置服务（A43）。
 *
 * 这里守的五条硬约束：
 * 1. **两份文件合并视图**：同名时项目级优先；项目级只写 enabled 的「覆盖条目」是合法条目，
 *    绝不能挂 invalidReason；
 * 2. **密钥只进不出**：env / header 的值只以掩码出现在视图里，序列化后也搜不到明文；
 * 3. **坏 JSON 拒改**：目标文件解析失败直接 VALIDATION，文件字节一个都不能变；
 * 4. **写入可回退**：备份 `.bak-<yyyymmddHHMMSS>`，超过 MAX_BACKUPS 份裁剪，内容无变化不写盘；
 * 5. **绝不碰 mcp-auth.json**，也绝不替用户造工作区之外的目录。
 *
 * 全部读写都落在 `mkdtemp` 的临时目录（显式传 `agentDir`），不碰真实 `~/.pi`。
 */
let dir: string
let agentDir: string
let workspace: string
let globalPath: string
let projectPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pi-mcp-store-'))
  agentDir = join(dir, 'agent')
  workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  globalPath = join(agentDir, 'mcp.json')
  projectPath = join(workspace, '.pi', 'mcp.json')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function store(): McpConfigStore {
  return createMcpConfigStore({ agentDir })
}

function writeGlobal(value: unknown): void {
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(globalPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function writeProject(value: unknown): void {
  mkdirSync(join(workspace, '.pi'), { recursive: true })
  writeFileSync(projectPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

function serversAt(path: string): Record<string, Record<string, unknown>> {
  const raw = readJson(path)['mcpServers']
  return (raw ?? {}) as Record<string, Record<string, unknown>>
}

/** `mcp.json.bak-<ts>` 名单（按名字升序 = 按时间升序） */
/** 取某个具名条目：缺失时直接判失败，后续断言不必到处判空 */
function entryAt(path: string, name: string): Record<string, unknown> {
  const entry = serversAt(path)[name]
  expect(entry, `条目 ${name} 应存在`).toBeDefined()
  return entry ?? {}
}

function backups(path: string): string[] {
  const parent = dirname(path)
  const prefix = `${basename(path)}.bak-`
  if (!existsSync(parent)) return []
  return readdirSync(parent)
    .filter((name) => name.startsWith(prefix))
    .sort()
}

function expectFailure(fn: () => unknown, code: string, message?: RegExp): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught, '预期抛出 IpcFailure，但没有抛').toBeInstanceOf(IpcFailure)
  const failure = caught as IpcFailure
  expect(failure.code).toBe(code)
  if (message !== undefined) expect(failure.message).toMatch(message)
}

/** 基础 stdio 入参（各用例只覆盖自己关心的字段） */
const baseStdio = (): McpUpsertInput => ({
  name: 'alpha',
  scope: 'global',
  transport: { kind: 'stdio', command: 'npx', args: ['-y', 'mcp-server'] },
  mode: 'create'
})

describe('read：两份文件合并成只读视图', () => {
  it('S1 两份文件都不存在 → 空清单、*Exists:false，且不抛、不建文件', () => {
    const view = store().read(workspace)

    expect(view.servers).toEqual([])
    expect(view.globalExists).toBe(false)
    expect(view.projectExists).toBe(false)
    expect(view.globalError).toBeUndefined()
    expect(view.projectError).toBeUndefined()
    expect(view.globalPath).toBe(globalPath)
    expect(view.projectRoot).toBe(workspace)
    expect(view.projectPath).toBe(projectPath)
    expect(view.warnings).toEqual([])
    // 只读视图不得顺手创建目录或文件
    expect(existsSync(agentDir)).toBe(false)
    expect(existsSync(join(workspace, '.pi'))).toBe(false)
  })

  it('S2 只有用户级两条 → scope:user 且按名字排序', () => {
    writeGlobal({ mcpServers: { zeta: { command: 'uvx' }, alpha: { command: 'npx' } } })

    const view = store().read()

    expect(view.servers.map((s) => s.name)).toEqual(['alpha', 'zeta'])
    expect(view.servers.every((s) => s.scope === 'user')).toBe(true)
    expect(view.servers.every((s) => s.overridesUser === false)).toBe(true)
    expect(view.servers.every((s) => s.overrideOnly === false)).toBe(true)
    expect(view.servers[0]?.transport).toMatchObject({ kind: 'stdio', command: 'npx' })
    expect(view.servers[0]?.enabled).toBe(true)
  })

  it('S3 同名且项目级声明 command → scope:project、overridesUser、带 inherited 摘要', () => {
    writeGlobal({ mcpServers: { acme: { command: 'npx', args: ['-y', 'acme-user'] } } })
    writeProject({ mcpServers: { acme: { command: 'uvx', args: ['acme@1'] } } })

    const view = store().read(workspace)
    const server = view.servers[0]

    expect(view.servers).toHaveLength(1)
    expect(server?.scope).toBe('project')
    expect(server?.overridesUser).toBe(true)
    expect(server?.overrideOnly).toBe(false)
    expect(server?.sourcePath).toBe(projectPath)
    expect(server?.transport).toMatchObject({ kind: 'stdio', command: 'uvx', args: ['acme@1'] })
    // 「你覆盖了什么」：只给可辨认摘要，不带完整参数
    expect(server?.inherited).toEqual({ kind: 'stdio', summary: 'stdio：npx（2 个参数）' })
  })

  it('S4 项目级只有 {enabled:false} → overrideOnly，且绝不出现在 warnings / invalidReason 里', () => {
    writeGlobal({ mcpServers: { acme: { command: 'npx', timeout: 30 } } })
    writeProject({ mcpServers: { acme: { enabled: false } } })

    const view = store().read(workspace)
    const server = view.servers[0]

    expect(server?.overrideOnly).toBe(true)
    expect(server?.overridesUser).toBe(true)
    expect(server?.enabled).toBe(false)
    expect(server?.transport).toEqual({ kind: 'override' })
    expect(server?.invalidReason).toBeUndefined()
    // 生效字段 = {...用户级, ...项目级}：覆盖条目继承用户级的 timeout
    expect(server?.timeout).toBe(30)
    expect(view.warnings.filter((w) => w.includes('acme'))).toEqual([])
  })

  it('S5 条目缺 command+url 且不是覆盖形态 → 有 invalidReason，但仍在列表里，其它条目不受影响', () => {
    writeGlobal({
      mcpServers: { broken: { enabled: true }, ok: { command: 'npx', args: ['-y', 'x'] } }
    })

    const view = store().read()
    const broken = view.servers.find((s) => s.name === 'broken')
    const ok = view.servers.find((s) => s.name === 'ok')

    expect(view.servers.map((s) => s.name)).toEqual(['broken', 'ok'])
    expect(broken?.invalidReason).toContain('command 或 url')
    expect(broken?.transport).toBeUndefined()
    expect(ok?.invalidReason).toBeUndefined()
    expect(ok?.transport).toMatchObject({ kind: 'stdio', command: 'npx' })
  })

  it('S6 用户级坏 JSON → globalError + 只剩项目级条目；写用户级被拒且字节不变', () => {
    mkdirSync(agentDir, { recursive: true })
    const broken = '{ "mcpServers": { "x": '
    writeFileSync(globalPath, broken, 'utf8')
    writeProject({ mcpServers: { proj: { command: 'npx' } } })

    const view = store().read(workspace)
    expect(view.globalExists).toBe(true)
    expect(view.globalError).toContain('不是合法 JSON')
    expect(view.servers.map((s) => s.name)).toEqual(['proj'])
    expect(view.warnings.some((w) => w.includes('不是合法 JSON'))).toBe(true)

    expectFailure(
      () => store().upsert({ ...baseStdio(), name: 'new' }),
      'VALIDATION',
      /不是合法 JSON/
    )
    // 静默重写成空文件才是真正的数据损失：字节必须一模一样
    expect(readFileSync(globalPath, 'utf8')).toBe(broken)
    expect(readdirSync(agentDir)).toEqual(['mcp.json'])
  })
})

describe('upsert：合并 + 原子写入 + 备份', () => {
  it('S7 未建模字段原样保留：顶层 $schema、条目内 oauth / type / 自定义键', () => {
    writeGlobal({
      $schema: 'https://pi.dev/schemas/mcp.schema.json',
      mcpServers: {
        acme: {
          url: 'https://mcp.acme.test/mcp',
          type: 'streamable-http',
          oauth: { clientId: 'abc', scopes: ['mcp'] },
          'x-custom': { keep: true },
          headers: { Authorization: 'Bearer long-token-value-123' }
        }
      }
    })

    const result = store().upsert({
      ...baseStdio(),
      name: 'acme',
      mode: 'update',
      transport: { kind: 'http', url: 'https://mcp.acme.test/v2' }
    })

    expect(result.changed).toBe(true)
    const config = readJson(globalPath)
    expect(config['$schema']).toBe('https://pi.dev/schemas/mcp.schema.json')
    const entry = entryAt(globalPath, 'acme')
    expect(entry['url']).toBe('https://mcp.acme.test/v2')
    expect(entry['type']).toBe('streamable-http')
    expect(entry['oauth']).toEqual({ clientId: 'abc', scopes: ['mcp'] })
    expect(entry['x-custom']).toEqual({ keep: true })
    expect(entry['headers']).toEqual({ Authorization: 'Bearer long-token-value-123' })
  })

  it('S8a 改动前先留备份 .bak-<ts>，内容就是改动前的字节', () => {
    store().upsert({ ...baseStdio(), name: 'svc' })
    const before = readFileSync(globalPath, 'utf8')

    const result = store().upsert({
      ...baseStdio(),
      name: 'svc',
      mode: 'update',
      transport: { kind: 'stdio', command: 'uvx' }
    })

    expect(result.changed).toBe(true)
    expect(result.backupPath).toBeDefined()
    const list = backups(globalPath)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatch(/^mcp\.json\.bak-\d{8}-\d{6}$/)
    expect(readFileSync(join(agentDir, list[0] as string), 'utf8')).toBe(before)
  })

  it(`S8b 备份超过 MAX_BACKUPS（${MAX_BACKUPS}）份时按时间戳裁掉最旧的`, () => {
    store().upsert({ ...baseStdio(), name: 'svc' })
    // 预置 4 份「旧」备份：时间戳只到秒，靠真实连改会落在同一秒而互相覆盖，
    // 所以这里直接铺时间戳来验证裁剪顺序（服务注释已声明同秒覆盖是可接受的）。
    const stamps = ['20250101-000000', '20250101-000001', '20250101-000002', '20250101-000003']
    for (const stamp of stamps) writeFileSync(`${globalPath}.bak-${stamp}`, '{}\n', 'utf8')
    expect(backups(globalPath)).toHaveLength(4)

    store().upsert({
      ...baseStdio(),
      name: 'svc',
      mode: 'update',
      transport: { kind: 'stdio', command: 'uvx' }
    })

    const list = backups(globalPath)
    expect(list).toHaveLength(MAX_BACKUPS)
    // 留下的是最新的三份：最旧的两份被裁掉，本次新产生的备份也在
    expect(list).toContain('mcp.json.bak-20250101-000002')
    expect(list).toContain('mcp.json.bak-20250101-000003')
    expect(list.some((name) => name.endsWith('20250101-000000'))).toBe(false)
    expect(list.some((name) => name.endsWith('20250101-000001'))).toBe(false)
  })

  it('S9 内容无变化 → changed:false、不写盘、不新备份', () => {
    const first = store().upsert({ ...baseStdio(), name: 'svc', enabled: false })
    expect(first.changed).toBe(true)
    const text = readFileSync(globalPath, 'utf8')
    const before = backups(globalPath)

    const second = store().upsert({ ...baseStdio(), name: 'svc', mode: 'update', enabled: false })

    expect(second.changed).toBe(false)
    expect(second.backupPath).toBeUndefined()
    expect(readFileSync(globalPath, 'utf8')).toBe(text)
    expect(backups(globalPath)).toEqual(before)
  })

  it('S10a stdio → http：清掉 stdio 专属字段与旧 type，url / headers 出现', () => {
    writeGlobal({
      mcpServers: {
        svc: {
          command: 'npx',
          args: ['-y', 'x'],
          env: { TOKEN: 'old-token-value-1' },
          cwd: '/tmp/work',
          type: 'stdio'
        }
      }
    })

    store().upsert({
      ...baseStdio(),
      name: 'svc',
      mode: 'update',
      transport: { kind: 'http', url: 'https://mcp.test/mcp' },
      headers: { set: [{ key: 'Authorization', value: 'Bearer abcdefghijk' }] }
    })

    const entry = entryAt(globalPath, 'svc')
    expect(Object.keys(entry).sort()).toEqual(['headers', 'url'])
    expect(entry['url']).toBe('https://mcp.test/mcp')
    expect(entry['headers']).toEqual({ Authorization: 'Bearer abcdefghijk' })
  })

  it('S10b http → stdio：清掉 url / headers / type 与残留 oauth', () => {
    writeGlobal({
      mcpServers: {
        svc: {
          url: 'https://mcp.test/mcp',
          headers: { Authorization: 'Bearer abcdefghijk' },
          type: 'streamable-http',
          oauth: { clientId: 'abc' }
        }
      }
    })

    store().upsert({
      ...baseStdio(),
      name: 'svc',
      mode: 'update',
      transport: { kind: 'stdio', command: 'npx', args: ['-y', 'x'] }
    })

    const entry = entryAt(globalPath, 'svc')
    // 切到 stdio 时 oauth 是残留（OAuth 只属于 http），必须删掉
    expect(Object.keys(entry).sort()).toEqual(['args', 'command'])
    expect(entry['command']).toBe('npx')
    expect(entry['args']).toEqual(['-y', 'x'])
  })

  it('S11 env 补丁：set 写入 / remove 删除 / 未提及的键保留，视图里没有明文', () => {
    writeGlobal({
      mcpServers: {
        svc: { command: 'npx', env: { KEEP: 'keep-value-1234', DROP: 'drop-value-5678' } }
      }
    })

    store().upsert({
      ...baseStdio(),
      name: 'svc',
      mode: 'update',
      env: { set: [{ key: 'NEW', value: 'new-secret-9999' }], remove: ['DROP'] }
    })

    expect(serversAt(globalPath)['svc']?.['env']).toEqual({
      KEEP: 'keep-value-1234',
      NEW: 'new-secret-9999'
    })

    const view = store().read()
    expect(JSON.stringify(view)).not.toContain('keep-value-1234')
    expect(JSON.stringify(view)).not.toContain('new-secret-9999')
    expect(view.servers[0]?.transport).toMatchObject({
      envKeys: [
        { key: 'KEEP', hint: 'kee…1234' },
        { key: 'NEW', hint: 'new…9999' }
      ]
    })
  })

  it('S12 headers 掩码四形态：短串全遮 / 长串前3…后4 / ${VAR} 原样 / !command', () => {
    writeGlobal({
      mcpServers: {
        svc: {
          url: 'https://mcp.test/mcp',
          headers: {
            SHORT: 'short',
            LONG: 'abcdefghijkl',
            REF: '${MCP_TOKEN}',
            CMD: '!op read mcp/token'
          }
        }
      }
    })

    const transport = store().read().servers[0]?.transport
    const headerKeys = transport?.kind === 'http' ? transport.headerKeys : []

    expect(transport?.kind).toBe('http')
    expect(headerKeys).toEqual([
      { key: 'CMD', hint: '!<command>' },
      { key: 'LONG', hint: 'abc…ijkl' },
      { key: 'REF', hint: '${MCP_TOKEN}' },
      { key: 'SHORT', hint: '••••' }
    ])
  })

  it('S13 项目作用域启停用户级条目：false 写 {enabled:false} 覆盖，true 再删掉它', () => {
    writeGlobal({ mcpServers: { svc: { command: 'npx' } } })

    const off = store().setEnabled({ name: 'svc', scope: 'project', enabled: false }, workspace)
    expect(off.changed).toBe(true)
    expect(serversAt(projectPath)).toEqual({ svc: { enabled: false } })
    expect(store().read(workspace).servers[0]).toMatchObject({
      scope: 'project',
      overrideOnly: true,
      enabled: false
    })

    const on = store().setEnabled({ name: 'svc', scope: 'project', enabled: true }, workspace)
    expect(on.changed).toBe(true)
    // 删除用删条目表达；文件顶层与 mcpServers 结构保留
    expect(readJson(projectPath)['mcpServers']).toEqual({})
    expect(store().read(workspace).servers[0]).toMatchObject({ scope: 'user', enabled: true })
  })

  it('S14 覆盖条目归一：只剩等价 enabled:true 时整条删除，同文件其它条目与顶层键不动', () => {
    writeGlobal({ mcpServers: { svc: { command: 'npx' }, other: { command: 'uvx' } } })
    writeProject({
      $schema: 'https://pi.dev/schemas/mcp.schema.json',
      mcpServers: { svc: { enabled: true }, other: { enabled: false } }
    })

    const result = store().setEnabled({ name: 'svc', scope: 'project', enabled: true }, workspace)

    expect(result.changed).toBe(true)
    expect(readJson(projectPath)['$schema']).toBe('https://pi.dev/schemas/mcp.schema.json')
    expect(serversAt(projectPath)).toEqual({ other: { enabled: false } })
  })

  it('S15 remove 幂等：不存在 → changed:false（不建文件）；存在 → 只删该条目', () => {
    const missing = store().remove({ name: 'nope', scope: 'global' })
    expect(missing.changed).toBe(false)
    expect(existsSync(globalPath)).toBe(false)

    writeGlobal({ $schema: 's', mcpServers: { a: { command: 'npx' }, b: { command: 'uvx' } } })
    const b = serversAt(globalPath)['b']

    const removed = store().remove({ name: 'a', scope: 'global' })
    expect(removed.changed).toBe(true)
    expect(removed.backupPath).toBeDefined()
    expect(readJson(globalPath)['$schema']).toBe('s')
    expect(serversAt(globalPath)).toEqual({ b })

    expect(store().remove({ name: 'a', scope: 'global' }).changed).toBe(false)
    expect(serversAt(globalPath)).toEqual({ b })
  })

  it('S16 名字只差 -/_ ：read 给出提示；写入不阻塞（仅逐字同名 create 被拒）', () => {
    writeGlobal({
      mcpServers: { 'my-server': { command: 'npx' }, my_server: { command: 'uvx' } }
    })

    const view = store().read()
    const warning = view.warnings.find((w) => w.includes('名称只差'))
    expect(warning).toBeDefined()
    expect(warning).toContain('my-server')
    expect(warning).toContain('my_server')

    // 逐字同名 create 才是 VALIDATION
    expectFailure(
      () => store().upsert({ ...baseStdio(), name: 'my-server' }),
      'VALIDATION',
      /已存在同名服务/
    )
    // 仅 -/_ 不同：实现按注释「不阻塞，只警告」，写入照常成功
    const nearDuplicate = store().upsert({ ...baseStdio(), name: 'their_server' })
    expect(nearDuplicate.changed).toBe(true)
    expect(
      store()
        .read()
        .warnings.some((w) => w.includes('名称只差'))
    ).toBe(true)
  })
})

describe('字段语义与纯函数一致性', () => {
  it('S17 exposure 读侧归一：codemode-deferred → codemode 并给出提示', () => {
    writeGlobal({ mcpServers: { svc: { command: 'npx', exposure: 'codemode-deferred' } } })

    const view = store().read()
    expect(view.servers[0]?.exposure).toBe('codemode')
    expect(view.warnings.some((w) => w.includes('codemode-deferred'))).toBe(true)
  })

  it('S18 timeout 单位是秒：写 60 落盘就是 60；0 / 3601 由契约 schema 拒绝', () => {
    store().upsert({ ...baseStdio(), name: 'svc', timeout: 60 })

    expect(serversAt(globalPath)['svc']?.['timeout']).toBe(60)
    expect(store().read().servers[0]?.timeout).toBe(60)

    const payload = { ...baseStdio(), timeout: 60 }
    expect(mcpUpsertInputSchema.safeParse(payload).success).toBe(true)
    expect(mcpUpsertInputSchema.safeParse({ ...payload, timeout: 3600 }).success).toBe(true)
    expect(mcpUpsertInputSchema.safeParse({ ...payload, timeout: 0 }).success).toBe(false)
    expect(mcpUpsertInputSchema.safeParse({ ...payload, timeout: 3601 }).success).toBe(false)
    // 毫秒量级的值（60000）也是越界，不会被当成 60s
    expect(mcpUpsertInputSchema.safeParse({ ...payload, timeout: 60_000 }).success).toBe(false)
  })

  it('S19 buildMcpEntry 是唯一合并点：产出与落盘条目一致，掩码预览不含明文', () => {
    const input: McpUpsertInput = {
      ...baseStdio(),
      name: 'svc',
      env: { set: [{ key: 'TOKEN', value: 'plain-secret-abcdef' }] }
    }
    const built = buildMcpEntry(input)

    store().upsert(input)

    expect(serversAt(globalPath)['svc']).toEqual(built)

    const preview = redactEntryForPreview(built)
    expect(preview['command']).toBe('npx')
    expect(preview['env']).toEqual({ TOKEN: 'pla…cdef' })
    expect(JSON.stringify(preview)).not.toContain('plain-secret-abcdef')
  })

  it('S20 写项目级只创建 <root>/.pi；root 之外不多造目录，mcp-auth.json 始终不存在', () => {
    const result = store().upsert({ ...baseStdio(), name: 'svc', scope: 'project' }, workspace)

    expect(result.path).toBe(projectPath)
    expect(readdirSync(workspace)).toEqual(['.pi'])
    expect(readdirSync(join(workspace, '.pi'))).toEqual(['mcp.json'])
    // 临时根下只有 workspace：agentDir 没有被顺手创建
    expect(readdirSync(dir)).toEqual(['workspace'])
    expect(existsSync(agentDir)).toBe(false)
    // OAuth 令牌存储绝不碰
    expect(existsSync(join(agentDir, 'mcp-auth.json'))).toBe(false)
    expect(existsSync(join(workspace, '.pi', 'mcp-auth.json'))).toBe(false)
  })
})

/**
 * A43 补丁：会话内 MCP 由谁提供（`view.runtime`）。
 *
 * 这段判定直接决定用户会不会被「配了但不生效」坑到，所以四种结论都钉死：
 * 没有 settings.json / 正常配置 → on；`-builtin:mcp` → off（权威信号）；
 * 装了注册 `/mcp` 的适配器 → replaced（按名字认的启发式）；坏 JSON → unknown。
 */
describe('A43 运行时可用性：会话内 MCP 由谁提供', () => {
  function writeSettings(value: unknown): void {
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(join(agentDir, 'settings.json'), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  }

  it('S21 没有 settings.json：视为内置 MCP 在用', () => {
    const view = store().read()
    expect(view.runtime).toEqual({ builtin: 'on', owners: [] })
  })

  it('S21b piAvailable 可以是函数：每次 read 都重新问（定位是异步的）', () => {
    let available = false
    const live = createMcpConfigStore({
      agentDir,
      piAvailable: () => available
    })
    expect(live.read().piAvailable).toBe(false)
    // 定位成功后（用户的 pi 只是启动时还没解析出来）下一次读就该变成 true
    available = true
    expect(live.read().piAvailable).toBe(true)
  })

  it('S22 settings.json 里没有相关键：仍是 on', () => {
    writeSettings({ defaultModel: 'x', packages: ['npm:pi-web-access'] })
    expect(store().read().runtime).toEqual({ builtin: 'on', owners: [] })
  })

  it('S23 关了内置 MCP 又装了适配器：报 replaced（会话里真正提供 MCP 的是扩展）', () => {
    writeSettings({ extensions: ['-builtin:mcp'], packages: ['npm:pi-mcp-adapter'] })
    const runtime = store().read().runtime
    // 这时只报 off 会误导用户去删 -builtin:mcp（删了也还是被接管），
    // 所以 replaced 优先，owners 同时带上关闭条目
    expect(runtime.builtin).toBe('replaced')
    expect(runtime.owners).toContain('npm:pi-mcp-adapter')
    expect(runtime.owners).toContain('-builtin:mcp')
  })

  it('S23b 只关了内置、没装适配器：判定为关闭并回传该条目', () => {
    writeSettings({ extensions: ['-builtin:mcp'] })
    const runtime = store().read().runtime
    expect(runtime.builtin).toBe('off')
    expect(runtime.owners).toEqual(['-builtin:mcp'])
  })

  it('S24 packages 含 mcp-adapter：判定为被扩展接管', () => {
    writeSettings({ packages: ['npm:pi-web-access', 'npm:pi-mcp-adapter'] })
    const runtime = store().read().runtime
    expect(runtime.builtin).toBe('replaced')
    expect(runtime.owners).toEqual(['npm:pi-mcp-adapter'])
  })

  it('S25 settings.json 是坏 JSON / 顶层不是对象：unknown + 可读 error，且不影响其它字段', () => {
    writeGlobal({ mcpServers: { svc: { command: 'npx' } } })
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(join(agentDir, 'settings.json'), '{ "packages": [', 'utf8')

    const broken = store().read()
    expect(broken.runtime.builtin).toBe('unknown')
    expect(broken.runtime.error).toMatch(/JSON/)
    // 读不到 settings 不该拖累 mcp.json 的合并视图
    expect(broken.servers.map((server) => server.name)).toEqual(['svc'])

    writeFileSync(join(agentDir, 'settings.json'), '[]', 'utf8')
    const notObject = store().read()
    expect(notObject.runtime.builtin).toBe('unknown')
    expect(notObject.runtime.error).toMatch(/顶层/)
  })

  it('S26 extensions/packages 里的非字符串条目被忽略，不炸', () => {
    writeSettings({ extensions: [null, 42, '-builtin:mcp'], packages: [null] })
    const runtime = store().read().runtime
    expect(runtime.builtin).toBe('off')
    expect(runtime.owners).toEqual(['-builtin:mcp'])
    // 回传「去改哪个文件」：用户级 settings.json
    expect(runtime.sourcePath).toBe(join(agentDir, 'settings.json'))
  })

  function writeProjectSettings(value: unknown): void {
    mkdirSync(join(workspace, '.pi'), { recursive: true })
    writeFileSync(
      join(workspace, '.pi', 'settings.json'),
      `${JSON.stringify(value, null, 2)}
`,
      'utf8'
    )
  }

  it('S27 项目级 settings 关闭内置 MCP：判定 off，来源是项目级文件', () => {
    writeProjectSettings({ extensions: ['-builtin:mcp'] })
    const runtime = store().read(workspace).runtime
    expect(runtime.builtin).toBe('off')
    expect(runtime.owners).toEqual(['-builtin:mcp'])
    expect(runtime.sourcePath).toBe(join(workspace, '.pi', 'settings.json'))
  })

  it('S28 用户级关闭、项目级 +builtin:mcp：项目覆盖用户 → on', () => {
    writeSettings({ extensions: ['-builtin:mcp'] })
    writeProjectSettings({ extensions: ['+builtin:mcp'] })
    const runtime = store().read(workspace).runtime
    expect(runtime.builtin).toBe('on')
    expect(runtime.owners).toEqual([])
  })

  it('S29 用户级关闭、但项目里装了适配器：仍是 replaced（packages 是并集）', () => {
    writeSettings({ extensions: ['-builtin:mcp'] })
    writeProjectSettings({ packages: ['npm:pi-mcp-adapter'] })
    const runtime = store().read(workspace).runtime
    // 项目级没对 builtin 表态 → 用户的 off 生效，但扩展接管优先呈现（会话里真正发生的事）
    expect(runtime.builtin).toBe('replaced')
    expect(runtime.owners).toContain('npm:pi-mcp-adapter')
  })

  it('S30 项目级 settings 坏 JSON：unknown + 指明是哪个文件', () => {
    mkdirSync(join(workspace, '.pi'), { recursive: true })
    writeFileSync(join(workspace, '.pi', 'settings.json'), '{ "extensions": [', 'utf8')
    const runtime = store().read(workspace).runtime
    expect(runtime.builtin).toBe('unknown')
    expect(runtime.sourcePath).toBe(join(workspace, '.pi', 'settings.json'))
    expect(runtime.error).toMatch(/JSON/)
  })

  it('S31 没有 projectRoot 时不读项目级（只看用户级）', () => {
    writeProjectSettings({ extensions: ['-builtin:mcp'] })
    writeSettings({ packages: [] })
    expect(store().read().runtime.builtin).toBe('on')
    // 传了 workspace 才看得到项目级表态
    expect(store().read(workspace).runtime.builtin).toBe('off')
  })
})
