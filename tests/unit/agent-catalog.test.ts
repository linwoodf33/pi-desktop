import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createAgentCatalog,
  isSelectableAgent,
  parseFrontmatter
} from '../../src/main/services/agent-catalog'
import type { PiLaunchSpec } from '../../src/main/transport/types'

/**
 * Agent 目录（A18）。
 *
 * 守三件事：
 * 1. frontmatter 解析够用且不脆（name/description/mode/model，引号值去掉引号）；
 * 2. 项目级同名 agent 覆盖全局；`.chain.md` 不是 agent；
 * 3. **能力探测**：`--agent` 是 pi-open-agents 扩展注册的 flag，未装时不能传
 *    （否则 pi 直接 `Error: Unknown option` 起不来），所以探测结果决定 UI 是否显示选择器。
 */
let dir: string
let agentDir: string
let projectDir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pi-agent-catalog-'))
  agentDir = join(dir, 'agent')
  projectDir = join(dir, 'project')
  mkdirSync(join(agentDir, 'agents'), { recursive: true })
  mkdirSync(join(projectDir, '.pi', 'agents'), { recursive: true })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function writeAgent(path: string, frontmatter: string, body = '你是 agent'): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `---\n${frontmatter}\n---\n\n${body}\n`, 'utf8')
}

/** 假的能力探测：返回带/不带 `--agent` 的 help 文本 */
function fakeCapture(helpText: string): {
  runCapture: (
    spec: PiLaunchSpec,
    args: string[],
    timeoutMs: number
  ) => Promise<{ code: number; stdout: string; stderr: string }>
  calls: string[][]
} {
  const calls: string[][] = []
  return {
    calls,
    runCapture: (_spec, args) => {
      calls.push(args)
      return Promise.resolve({ code: 0, stdout: helpText, stderr: '' })
    }
  }
}

const launchSpec = { command: 'pi', prefixArgs: [] as string[] }

/** 带启动形态与展示路径的 spec：诊断字段要用到它们 */
const richSpec = {
  command: 'C:\\node\\node.exe',
  prefixArgs: [] as string[],
  displayPath: 'C:\\pi\\pi.cmd',
  launchKind: 'node-shim' as const
}

describe('parseFrontmatter', () => {
  it('解析单层 key: value', () => {
    const fields = parseFrontmatter(
      '---\nname: scout\ndescription: 快速侦察\nmode: primary\n---\nbody'
    )
    expect(fields).toEqual({ name: 'scout', description: '快速侦察', mode: 'primary' })
  })

  it('去掉成对引号', () => {
    expect(parseFrontmatter('---\nname: "quoted"\n---\n')).toEqual({ name: 'quoted' })
    expect(parseFrontmatter("---\nname: 'single'\n---\n")).toEqual({ name: 'single' })
  })

  it('没有 frontmatter / 未闭合时返回空对象（不抛错）', () => {
    expect(parseFrontmatter('只有正文')).toEqual({})
    expect(parseFrontmatter('---\nname: x\n')).toEqual({})
  })
})

describe('scan：目录发现与覆盖', () => {
  it('全局 + 项目级都能列出；项目同名覆盖全局', async () => {
    writeAgent(join(agentDir, 'agents', 'architect.md'), 'name: architect\ndescription: 全局版')
    writeAgent(join(agentDir, 'agents', 'nested', 'reviewer.md'), 'name: reviewer')
    writeAgent(
      join(projectDir, '.pi', 'agents', 'architect.md'),
      'name: architect\ndescription: 项目版'
    )

    const catalog = createAgentCatalog({
      agentDir,
      launch: () => launchSpec,
      runCapture: fakeCapture('pi --agent <value>').runCapture
    })
    const view = await catalog.list(projectDir)

    expect(view.agents.map((agent) => agent.name)).toEqual(['architect', 'reviewer'])
    const architect = view.agents.find((agent) => agent.name === 'architect')
    expect(architect?.scope).toBe('project')
    expect(architect?.description).toBe('项目版')
    // 嵌套子目录也会被发现
    expect(view.agents.find((agent) => agent.name === 'reviewer')?.scope).toBe('global')
  })

  it('未写 name 时用文件名；`.chain.md` 被跳过', async () => {
    writeFileSync(join(agentDir, 'agents', 'worker.md'), '---\ndescription: 无 name\n---\n', 'utf8')
    writeFileSync(join(agentDir, 'agents', 'flow.chain.md'), '---\nname: flow\n---\n', 'utf8')

    const catalog = createAgentCatalog({ agentDir, launch: () => undefined })
    const view = await catalog.list()
    expect(view.agents.map((agent) => agent.name)).toEqual(['worker'])
  })

  it('空目录 → 空列表（不报错）', async () => {
    const catalog = createAgentCatalog({ agentDir, launch: () => undefined })
    expect((await catalog.list()).agents).toEqual([])
  })
})

describe('能力探测：--agent 是否可用', () => {
  it('pi --help 里有 --agent → supportsAgentFlag=true', async () => {
    writeAgent(join(agentDir, 'agents', 'scout.md'), 'name: scout')
    const capture = fakeCapture(
      'Usage: pi [options]\n  --agent <value>   Default agent to use at startup'
    )
    const catalog = createAgentCatalog({
      agentDir,
      launch: () => launchSpec,
      runCapture: capture.runCapture
    })

    const view = await catalog.list()
    expect(view.supportsAgentFlag).toBe(true)
    expect(view.probe).toBe('ok')
    expect(view.note).toBeUndefined()
    expect(capture.calls).toEqual([['--help']])
  })

  it('help 里没有 --agent → 不支持，并给出可操作说明（未装扩展）', async () => {
    const catalog = createAgentCatalog({
      agentDir,
      launch: () => launchSpec,
      runCapture: fakeCapture('Usage: pi [options]\n  --mode <mode>').runCapture
    })
    const view = await catalog.list()
    expect(view.supportsAgentFlag).toBe(false)
    // 真正读到 help 且不含 --agent 才是「未注册扩展」
    expect(view.probe).toBe('unsupported')
    expect(view.note).toContain('pi-open-agents')
  })

  it('未定位 pi（launch 返回 undefined）→ 不支持，不跑子进程', async () => {
    const capture = fakeCapture('--agent <value>')
    const catalog = createAgentCatalog({
      agentDir,
      launch: () => undefined,
      runCapture: capture.runCapture
    })
    const view = await catalog.list()
    expect(view.supportsAgentFlag).toBe(false)
    // 还没定位 pi = 「不知道」，不是「不支持」
    expect(view.probe).toBe('unknown')
    expect(view.note).toContain('尚未定位 pi')
    expect(capture.calls).toEqual([])
  })

  it('探测结果有缓存（同一 pi 命令不重复跑 --help）', async () => {
    const capture = fakeCapture('--agent <value>')
    const catalog = createAgentCatalog({
      agentDir,
      launch: () => launchSpec,
      runCapture: capture.runCapture,
      probeTtlMs: 60_000
    })
    await catalog.list()
    await catalog.list()
    await catalog.list()
    expect(capture.calls).toHaveLength(1)
  })

  it('探测抛错时降级为 unknown（不是「不支持」），并把原因带回给 UI', async () => {
    const catalog = createAgentCatalog({
      agentDir,
      launch: () => launchSpec,
      runCapture: vi.fn(() => Promise.reject(new Error('spawn ENOENT')))
    })
    const view = await catalog.list()
    expect(view.supportsAgentFlag).toBe(false)
    expect(view.probe).toBe('unknown')
    expect(view.note).toContain('spawn ENOENT')
  })

  it('T3 超时且无输出 → unknown，note 带超时毫秒 + 诊断字段', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const catalog = createAgentCatalog({
        agentDir,
        launch: () => richSpec,
        probeTimeoutMs: 25_000,
        runCapture: () =>
          Promise.resolve({
            code: null,
            stdout: '',
            stderr: '',
            timedOut: true,
            elapsedMs: 25_001,
            bytes: 0
          })
      })
      const view = await catalog.list()
      expect(view.probe).toBe('unknown')
      expect(view.supportsAgentFlag).toBe(false)
      expect(view.launchKind).toBe('node-shim')
      expect(view.elapsedMs).toBe(25_001)
      expect(view.note).toContain('25000')
      expect(view.note).toContain('launchKind=node-shim')
      expect(view.note).toContain('displayPath=C:\\pi\\pi.cmd')
      expect(view.note).toContain('elapsedMs=25001')
      expect(view.note).toContain('timedOut=true')
      // 失败文案不得误导成「没装扩展」
      expect(view.note).not.toContain('pi-open-agents')
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('自定义 runCapture 用抛错表达超时 → unknown，且带「超时」诊断（catch 兜底分支）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 生产路径靠结构化 `timedOut`（见 T3）；这里守的是注入实现抛 `Error('…超时…')`
      // 时不能被当成普通 spawn 失败，否则 UI 会丢掉「可能是启动慢」的解释。
      const catalog = createAgentCatalog({
        agentDir,
        launch: () => richSpec,
        probeTimeoutMs: 25_000,
        runCapture: () => Promise.reject(new Error('runCapture 超时 25000ms'))
      })
      const view = await catalog.list()
      expect(view.probe).toBe('unknown')
      expect(view.supportsAgentFlag).toBe(false)
      expect(view.note).toContain('超时')
      expect(view.note).toContain('runCapture 超时 25000ms')
      expect(view.note).toContain('launchKind=node-shim')
      expect(view.note).not.toContain('pi-open-agents')
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('T8 force 能穿透 unsupported 的 600s 缓存（运行中装上扩展后点「重试」即生效）', async () => {
    // 先「未装扩展」，再切到「已注册 --agent」：模拟用户在应用运行期间装了 pi-open-agents
    let helpText = 'Usage: pi [options]\n  --mode <mode>'
    const calls: string[][] = []
    const catalog = createAgentCatalog({
      agentDir,
      launch: () => launchSpec,
      runCapture: (_spec, args) => {
        calls.push(args)
        return Promise.resolve({ code: 0, stdout: helpText, stderr: '' })
      }
    })

    const first = await catalog.list()
    expect(first.probe).toBe('unsupported')
    // 默认缓存 600s：普通 list 不该重新 spawn
    helpText = 'Usage: pi [options]\n  --agent <value>'
    expect((await catalog.list()).probe).toBe('unsupported')
    expect(calls).toHaveLength(1)

    // 点「重试」→ force 清缓存并重新探测，立刻拿到 ok
    const retried = await catalog.list(undefined, { force: true })
    expect(retried.probe).toBe('ok')
    expect(retried.supportsAgentFlag).toBe(true)
    expect(calls).toHaveLength(2)
  })

  it('T1 探测时把早停 pattern 交给 runCapture（help 命中 --agent 就不等进程退出）', async () => {
    let stopPattern: RegExp | undefined
    const catalog = createAgentCatalog({
      agentDir,
      launch: () => launchSpec,
      runCapture: (_spec, _args, _timeout, options) => {
        stopPattern = options?.stopPattern
        return Promise.resolve({ code: 0, stdout: '  --agent <value>', stderr: '' })
      }
    })
    await catalog.list()
    expect(stopPattern).toBeDefined()
    expect(stopPattern?.test('  --agent <value>')).toBe(true)
    expect(stopPattern?.test('--agentless-mode')).toBe(false)
  })

  it('T5 成功结论缓存 600s（默认 probeTtlMs）', async () => {
    vi.useFakeTimers()
    try {
      const capture = fakeCapture('--agent <value>')
      const catalog = createAgentCatalog({
        agentDir,
        launch: () => launchSpec,
        runCapture: capture.runCapture
      })
      await catalog.list()
      vi.advanceTimersByTime(599_000)
      await catalog.list()
      expect(capture.calls).toHaveLength(1)
      vi.advanceTimersByTime(2_000)
      await catalog.list()
      expect(capture.calls).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('T4 失败只缓存 15s（冷却后自动重新探测）', async () => {
    vi.useFakeTimers()
    try {
      const runCapture = vi.fn(() => Promise.reject(new Error('spawn EMFILE')))
      const catalog = createAgentCatalog({ agentDir, launch: () => launchSpec, runCapture })
      expect((await catalog.list()).probe).toBe('unknown')
      await catalog.list()
      expect(runCapture).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(15_001)
      await catalog.list()
      expect(runCapture).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('T6 并发 5 次 list 只 spawn 一次（in-flight 去重）', async () => {
    let release: ((value: { code: number; stdout: string; stderr: string }) => void) | undefined
    const runCapture = vi.fn(
      () =>
        new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
          release = resolve
        })
    )
    const catalog = createAgentCatalog({ agentDir, launch: () => launchSpec, runCapture })
    const all = Promise.all([1, 2, 3, 4, 5].map(() => catalog.list()))
    await Promise.resolve()
    expect(runCapture).toHaveBeenCalledTimes(1)
    release?.({ code: 0, stdout: '  --agent <value>', stderr: '' })
    const views = await all
    expect(views.map((view) => view.probe)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok'])
    expect(runCapture).toHaveBeenCalledTimes(1)
  })

  it('T7 force 绕过缓存，但与进行中的探测合并', async () => {
    const capture = fakeCapture('--agent <value>')
    const catalog = createAgentCatalog({
      agentDir,
      launch: () => launchSpec,
      runCapture: capture.runCapture
    })
    await catalog.list()
    await catalog.list(undefined, { force: true })
    expect(capture.calls).toHaveLength(2)

    // 进行中的探测：force 也复用它，不重复 spawn
    let release: ((value: { code: number; stdout: string; stderr: string }) => void) | undefined
    const runCapture = vi.fn(
      () =>
        new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
          release = resolve
        })
    )
    const joining = createAgentCatalog({ agentDir, launch: () => launchSpec, runCapture })
    const first = joining.list(undefined, { force: true })
    const second = joining.list(undefined, { force: true })
    await Promise.resolve()
    expect(runCapture).toHaveBeenCalledTimes(1)
    release?.({ code: 0, stdout: '  --agent <value>', stderr: '' })
    await Promise.all([first, second])
  })
})

describe('has：名字校验（pi 对未知 agent 会静默忽略）', () => {
  it('只认扫描到的名字', async () => {
    writeAgent(join(agentDir, 'agents', 'scout.md'), 'name: scout')
    const catalog = createAgentCatalog({ agentDir, launch: () => undefined })
    const view = await catalog.list()
    expect(catalog.has(view, 'scout')).toBe(true)
    expect(catalog.has(view, 'nosuchagent')).toBe(false)
  })
})

describe('目录分组（A29：树状展示的依据）', () => {
  it('根目录 agent 的 group 为空；子目录 agent 的 group 是目录分段', async () => {
    writeAgent(join(agentDir, 'agents', 'root-agent.md'), 'name: root-agent')
    writeAgent(join(agentDir, 'agents', 'team', 'child-agent.md'), 'name: child-agent')
    writeAgent(join(agentDir, 'agents', 'team', 'deep', 'grand.md'), 'name: grand')

    const catalog = createAgentCatalog({ agentDir, launch: () => undefined })
    const view = await catalog.list()
    const byName = new Map(view.agents.map((item) => [item.name, item]))
    expect(byName.get('root-agent')?.group).toEqual([])
    expect(byName.get('child-agent')?.group).toEqual(['team'])
    expect(byName.get('grand')?.group).toEqual(['team', 'deep'])
  })

  it('项目级 agent 也按项目 agents 目录分段（不与全局混层级）', async () => {
    writeAgent(join(projectDir, '.pi', 'agents', 'proj.md'), 'name: proj-agent')
    writeAgent(join(projectDir, '.pi', 'agents', 'sub', 'proj-child.md'), 'name: proj-child')

    const catalog = createAgentCatalog({ agentDir, launch: () => undefined })
    const view = await catalog.list(projectDir)
    const byName = new Map(view.agents.map((item) => [item.name, item]))
    expect(byName.get('proj-agent')?.group).toEqual([])
    expect(byName.get('proj-child')?.group).toEqual(['sub'])
  })
})

describe('只显示主 agent（A30，对齐 TUI /agent）', () => {
  it('mode 缺省按 all 处理；all/primary 保留，subagent 排除', () => {
    expect(isSelectableAgent({ name: 'a', scope: 'global', file: 'a.md', group: [] })).toBe(true)
    expect(
      isSelectableAgent({ name: 'b', scope: 'global', file: 'b.md', group: [], mode: 'all' })
    ).toBe(true)
    expect(
      isSelectableAgent({ name: 'c', scope: 'global', file: 'c.md', group: [], mode: 'primary' })
    ).toBe(true)
    expect(
      isSelectableAgent({ name: 'd', scope: 'global', file: 'd.md', group: [], mode: 'subagent' })
    ).toBe(false)
  })

  it('扫描结果里不含 subagent 模式的 agent', async () => {
    writeAgent(
      join(agentDir, 'agents', 'main.md'),
      `name: main
mode: primary`
    )
    writeAgent(
      join(agentDir, 'agents', 'sub.md'),
      `name: sub
mode: subagent`
    )

    const catalog = createAgentCatalog({ agentDir, launch: () => undefined })
    const names = (await catalog.list()).agents.map((item) => item.name)
    expect(names).toEqual(['main'])
  })
})
