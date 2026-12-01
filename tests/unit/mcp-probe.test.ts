import { describe, expect, it, vi } from 'vitest'

import { createMcpProbe, redactSecrets } from '../../src/main/services/mcp-probe'
import type { SpawnExitInfo, SpawnHandle } from '../../src/main/services/pi-update'
import { IpcFailure } from '../../src/shared/contracts/result'

/**
 * 连接器探测服务（A43）：`pi mcp list --json` 的解析 / 超时 / 脱敏。
 *
 * 全部用例注入假 `spawnPi`，**绝不真 spawn**。这里守的四条：
 * 1. **exit code 不是结论**：pi 只要有一条连不上就 exit 1，但 JSON 仍完整 —— 非 0 也是成功；
 * 2. 解析失败不是 IPC 失败：结论是「这次没读到 JSON」，把 stdout 尾部留给 UI 诊断；
 * 3. 超时也是结论（`timedOut:true` + kill 进程树），promise 必须正常返回；
 * 4. 已知密钥（env / header 的值）在 stdout / stderr / error 里一律换成 `••••`。
 */
interface FakeChildOptions {
  stdout?: string
  stderr?: string
  code?: number
  error?: Error
  /** true = 永不退出，模拟「连不上的服务器把 pi 挂住」 */
  hang?: boolean
}

interface FakeChild {
  handle: SpawnHandle
  killed: NodeJS.Signals[]
}

/**
 * 假子进程：探针在 spawn 之后才注册监听器，所以事件必须异步派发。
 *
 * `pid` 刻意留空：`killProcessTree` 只在 pid 是数字时补 `taskkill /T /F`，
 * 留空可保证单测只走到 `kill('SIGKILL')`，不会真的去杀本机某个 pid。
 */
function fakeChild(options: FakeChildOptions = {}): FakeChild {
  let emitStdout: (chunk: string) => void = () => {}
  let emitStderr: (chunk: string) => void = () => {}
  let emitError: (error: Error) => void = () => {}
  let emitExit: (info: SpawnExitInfo) => void = () => {}
  const killed: NodeJS.Signals[] = []
  let stopped = false

  const handle: SpawnHandle = {
    pid: undefined,
    onStdout: (listener) => {
      emitStdout = listener
    },
    onStderr: (listener) => {
      emitStderr = listener
    },
    onError: (listener) => {
      emitError = listener
    },
    onExit: (listener) => {
      emitExit = listener
    },
    kill: (signal) => {
      killed.push(signal)
      stopped = true
    }
  }

  setTimeout(() => {
    if (stopped || options.hang === true) return
    if (options.stdout !== undefined) emitStdout(options.stdout)
    if (options.stderr !== undefined) emitStderr(options.stderr)
    if (options.error !== undefined) {
      emitError(options.error)
      return
    }
    emitExit({ code: options.code ?? 0, signal: null })
  }, 0)

  return { handle, killed }
}

const FAKE_PI = 'C:/fake/pi.exe'

describe('probe：解析 `pi mcp list --json`', () => {
  it('P1 正常 JSON → 解析出 servers / toolCount / exitCode', async () => {
    const child = fakeChild({
      stdout: JSON.stringify({
        servers: [
          { name: 'alpha', scope: 'user', state: 'ready', tools: [{ name: 'a' }, { name: 'b' }] },
          // toolCount 不是 pi 的字段：只认 tools 数组，其它键一律忽略
          { name: 'beta', scope: 'project', state: 'error', toolCount: 3, error: '连接超时' }
        ],
        errors: ['beta：连接超时']
      }),
      code: 0
    })
    const probe = createMcpProbe({ piPath: FAKE_PI, spawnPi: () => child.handle })

    const result = await probe.probe()

    expect(result.exitCode).toBe(0)
    expect(result.timedOut).toBe(false)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(result.servers).toEqual([
      { name: 'alpha', scope: 'user', state: 'ready', toolCount: 2 },
      { name: 'beta', scope: 'project', state: 'error', toolCount: 0, error: '连接超时' }
    ])
    expect(result.errors).toEqual(['beta：连接超时'])
    expect(result.outputTail).toBeUndefined()
  })

  it('P2 exitCode=1 但 JSON 可解析 → 仍算成功，带回 servers 与 errors', async () => {
    const child = fakeChild({
      code: 1,
      stdout: JSON.stringify({
        servers: [{ name: 'alpha', scope: 'user', state: 'ready', tools: [] }],
        errors: ['gamma：无法连接（ECONNREFUSED）']
      })
    })
    const probe = createMcpProbe({ piPath: FAKE_PI, spawnPi: () => child.handle })

    const result = await probe.probe()

    // 把非 0 当失败，会让「4 个里连上 3 个」这种正常结论整体消失
    expect(result.exitCode).toBe(1)
    expect(result.timedOut).toBe(false)
    expect(result.servers).toEqual([{ name: 'alpha', scope: 'user', state: 'ready', toolCount: 0 }])
    expect(result.errors).toEqual(['gamma：无法连接（ECONNREFUSED）'])
  })

  it('P3 非 JSON 输出 → servers:[] + outputTail 有内容（不抛错）', async () => {
    const child = fakeChild({ code: 1, stdout: 'Warning: config is broken\nnot json at all\n' })
    const probe = createMcpProbe({ piPath: FAKE_PI, spawnPi: () => child.handle })

    const result = await probe.probe()

    expect(result.servers).toEqual([])
    expect(result.exitCode).toBe(1)
    expect(result.outputTail).toContain('not json at all')
  })

  it('P4 超时 → timedOut:true、kill 被调用、promise 正常返回（不悬挂）', async () => {
    const child = fakeChild({ hang: true })
    const probe = createMcpProbe({ piPath: FAKE_PI, spawnPi: () => child.handle, timeoutMs: 10 })

    const result = await probe.probe()

    // 超时是一次成功的探测结论（timedOut:true），不是 IPC 失败
    expect(result.timedOut).toBe(true)
    expect(child.killed).toEqual(['SIGKILL'])
    expect(result.servers).toEqual([])
    expect(result.outputTail).toBeUndefined()
  })
})

describe('脱敏：已知密钥只进不出', () => {
  it('P5 stdout / stderr / JSON error 里的密钥都换成 ••••', async () => {
    const secret = 'sk-live-abcdef123456'

    const plain = fakeChild({
      code: 1,
      stdout: `boom token=${secret}\n`,
      stderr: `auth failed: ${secret}\n`
    })
    const plainResult = await createMcpProbe({
      piPath: FAKE_PI,
      spawnPi: () => plain.handle,
      secrets: [secret]
    }).probe()

    expect(JSON.stringify(plainResult)).not.toContain(secret)
    expect(plainResult.outputTail).toContain('••••')
    expect(plainResult.errors[0]).toContain('••••')

    // JSON 里的 error 是「整段回显配置」的重灾区
    const json = fakeChild({
      code: 1,
      stdout: JSON.stringify({
        servers: [{ name: 'alpha', state: 'error', error: `401 for ${secret}` }]
      })
    })
    const jsonResult = await createMcpProbe({
      piPath: FAKE_PI,
      spawnPi: () => json.handle,
      secrets: [secret]
    }).probe()

    expect(jsonResult.servers[0]?.error).not.toContain(secret)
    expect(jsonResult.servers[0]?.error).toContain('••••')
  })

  it('P5b redactSecrets：长串优先、短串不动、先剥 ANSI 再替换', () => {
    expect(redactSecrets('a abcdef123456 b', ['abcdef123456'])).toBe('a •••• b')
    // 太短的「密钥」不遮，否则正常文本也被打成马赛克
    expect(redactSecrets('a abc b', ['abc'])).toBe('a abc b')
    // 长的先替换：短串是长串子串时，先换短的会把长串切碎
    expect(redactSecrets('token=abcdef123456', ['abcdef', 'abcdef123456'])).toBe('token=••••')
    // 颜色码会把密钥从中间劈开，所以必须先剥 ANSI
    expect(redactSecrets('\u001b[31mabcdef123456\u001b[0m done', ['abcdef123456'])).toBe(
      '•••• done'
    )
  })
})

describe('定位：拿不到 pi 就明确失败', () => {
  it('P6 launchPi 返回 undefined 且没有 piPath → IpcFailure(PI_NOT_FOUND)，且不 spawn', async () => {
    const spawnPi = vi.fn(() => fakeChild().handle)
    const probe = createMcpProbe({ launchPi: () => undefined, spawnPi })

    const failure: unknown = await probe.probe().then(
      () => undefined,
      (error: unknown) => error
    )

    expect(failure).toBeInstanceOf(IpcFailure)
    expect((failure as IpcFailure).code).toBe('PI_NOT_FOUND')
    expect(spawnPi).not.toHaveBeenCalled()
  })
})
