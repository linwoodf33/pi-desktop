import { EventEmitter } from 'node:events'
import type { spawn } from 'node:child_process'

import { describe, expect, it, vi } from 'vitest'

import { defaultRunCapture } from '../../src/main/services/pi-locator'

/**
 * `defaultRunCapture` 的收尾语义（P0 修复）。
 *
 * `pi --help` 的实际成本在**加载全部扩展**（本机 11 个：常态 650ms，偶发 10.5s），
 * 所以三条路径都要有：早停、exit 优先、进程树杀。这里全部用注入的假子进程，
 * 绝不真 spawn pi（不碰真实 `~/.pi`）。
 */
class FakeStream extends EventEmitter {
  setEncoding(): void {}
}

class FakeChild extends EventEmitter {
  pid = 4242
  stdout = new FakeStream()
  stderr = new FakeStream()
  kill = vi.fn()
}

const AGENT_PATTERN = /(^|[\s,])--agent\b/
const spec = { command: 'pi', prefixArgs: [] as string[] }

function fakeSpawn(): { spawnFn: ReturnType<typeof vi.fn>; child: FakeChild } {
  const child = new FakeChild()
  const spawnFn = vi.fn(() => child)
  return { spawnFn, child }
}

describe('defaultRunCapture：早停 / exit 优先 / 进程树杀', () => {
  it('T1 help 文本已含 --agent 但子进程不退出 → 立刻 resolve 并收拾进程', async () => {
    const { spawnFn, child } = fakeSpawn()
    const started = Date.now()
    const promise = defaultRunCapture(spec, ['--help'], 10_000, {
      stopPattern: AGENT_PATTERN,
      spawn: spawnFn as unknown as typeof spawn
    })
    child.stdout.emit('data', 'Usage: pi [options]\n  --agent <value>   Default agent\n')
    const result = await promise

    expect(Date.now() - started).toBeLessThan(1_000)
    expect(result.timedOut).toBe(false)
    expect(result.stdout).toContain('--agent')
    expect(result.elapsedMs).toBeTypeOf('number')
    expect(result.bytes).toBeGreaterThan(0)
    // 早停也必须收拾进程，不能留孤儿
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('T2 只有 exit 没有 close（管道被孙进程持有）→ 宽限后用已收输出收尾', async () => {
    const { spawnFn, child } = fakeSpawn()
    const promise = defaultRunCapture(spec, ['--version'], 5_000, {
      spawn: spawnFn as unknown as typeof spawn,
      exitGraceMs: 20
    })
    child.stdout.emit('data', '1.6.1\n')
    child.emit('exit', 0)
    const result = await promise

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('1.6.1')
    expect(result.timedOut).toBe(false)
  })

  it('close 仍是兜底：exit + close 都到 → 只 resolve 一次，取 close 的退出码', async () => {
    const { spawnFn, child } = fakeSpawn()
    const promise = defaultRunCapture(spec, [], 5_000, {
      spawn: spawnFn as unknown as typeof spawn,
      exitGraceMs: 20
    })
    child.stdout.emit('data', 'ok\n')
    child.emit('exit', 0)
    child.emit('close', 0)
    const result = await promise

    expect(result.code).toBe(0)
    expect(result.timedOut).toBe(false)
  })

  it('T8 超时 → timedOut=true，SIGKILL + Windows taskkill /T /F 兜底', async () => {
    const child = new FakeChild()
    const killer = new FakeChild()
    const spawnFn = vi.fn((command: string, _args?: string[], _options?: unknown) =>
      command === 'taskkill' ? killer : child
    )
    const result = await defaultRunCapture(spec, ['--help'], 20, {
      spawn: spawnFn as unknown as typeof spawn,
      platform: 'win32'
    })

    expect(result.timedOut).toBe(true)
    expect(result.code).toBeNull()
    expect(result.elapsedMs).toBeTypeOf('number')
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    const taskkill = spawnFn.mock.calls.find((call) => call[0] === 'taskkill')
    expect(taskkill?.[1]).toEqual(['/pid', '4242', '/T', '/F'])
    // 参数数组 + shell:false：没有拼接面，也没有注入面
    expect(taskkill?.[2]).toMatchObject({ shell: false })
  })

  it('spawn error 事件 → reject（ENOENT 归调用方的 unknown 分支）', async () => {
    const { spawnFn, child } = fakeSpawn()
    const promise = defaultRunCapture(spec, ['--help'], 5_000, {
      spawn: spawnFn as unknown as typeof spawn
    })
    child.emit('error', new Error('spawn ENOENT'))
    await expect(promise).rejects.toThrow('spawn ENOENT')
  })
})
