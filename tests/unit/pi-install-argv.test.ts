import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

import { createOnboardingService } from '../../src/main/services/onboarding'
import { PINNED_PI_PACKAGE, PINNED_PI_VERSION } from '../../src/main/services/pi-installer'

/**
 * **防注入回归锁**（A48 S2，U48-3 的硬断言）。
 *
 * 为什么单独一个文件并 `vi.mock('node:child_process')`：要断言的正是
 * 「**最终传给 `spawn` 的是什么**」—— 命令、argv 数组、`shell` 选项。
 * 只断言 `JobSpec.args` 是不够的：`shell: true` + 拼串同样能把测试骗过去，
 * 而那正是这条锁要防的东西。
 *
 * 本文件不会启动任何真实进程：`spawn` 被整体替换成一个立刻 `close(0)` 的假句柄。
 */

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }))

vi.mock('node:child_process', () => ({ spawn: spawnMock }))

class FakeStream extends EventEmitter {
  setEncoding(): void {}
}

class FakeProcess extends EventEmitter {
  readonly pid = 4321
  readonly stdout = new FakeStream()
  readonly stderr = new FakeStream()
  kill(): boolean {
    return true
  }
}

describe('npm 安装的 spawn 参数（防注入回归锁）', () => {
  it('command = npm，argv 逐项等于 [i, -g, --ignore-scripts, <pin>]，shell === false', async () => {
    spawnMock.mockImplementation(() => {
      const child = new FakeProcess()
      // 立刻成功退出：作业框架只需要 close 事件
      queueMicrotask(() => {
        child.emit('close', 0, null)
      })
      return child
    })

    let locateCalls = 0
    const service = createOnboardingService({
      platform: 'linux',
      env: {},
      locatePi: () => {
        locateCalls += 1
        // 装之前找不到，装完之后（假 spawn 成功）复检通过
        return Promise.resolve(
          locateCalls === 1 ? { state: 'missing' } : { state: 'ok', version: '1.7.0' }
        )
      },
      probeNode: () => Promise.resolve({ path: '/usr/local/bin/node' }),
      // 只替换「npm 在哪」这一层：argv 与 spawn 全部走真实实现
      resolveNpm: () => Promise.resolve('/usr/local/bin/npm'),
      readState: () => Promise.resolve(undefined),
      emit: () => {}
    })

    const result = await service.start({ kind: 'pi' })
    expect(result.accepted).toBe(true)
    expect(result.state).toBe('ready')

    expect(spawnMock).toHaveBeenCalledTimes(1)
    const call = spawnMock.mock.calls[0] as [string, string[], Record<string, unknown>]
    expect(call[0]).toBe('/usr/local/bin/npm')
    // 数组形态 + 逐项内容：版本是 pin，绝不是 latest
    expect(call[1]).toEqual([
      'i',
      '-g',
      '--ignore-scripts',
      `@earendil-works/pi-coding-agent@${PINNED_PI_VERSION}`
    ])
    expect(call[1]).toEqual(['i', '-g', '--ignore-scripts', PINNED_PI_PACKAGE])
    // 零 shell 解析面
    expect(call[2]['shell']).toBe(false)
    expect(call[2]['windowsHide']).toBe(true)
  })
})
