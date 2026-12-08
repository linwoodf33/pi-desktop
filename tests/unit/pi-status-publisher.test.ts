import { describe, expect, it, vi } from 'vitest'

import { createPiStatusPublisher } from '../../src/main/services/pi-status-publisher'
import type { PiLocator } from '../../src/main/services/pi-locator'
import type { PiSelfCheckStatus } from '../../src/shared/contracts/types'

/**
 * A48 修正：自检结果发布会。
 *
 * 为什么单独钉死这一层：启动自检 `void piLocator.locate(...)` 以前是「只 catch 不推送」，
 * renderer 只能靠 `app:getBoot` 的快照，慢自检时永久停在 `pi unknown`，空状态还会错误地
 * 渲染「没装 pi」的引导面板。发布会是这次修复的唯一推送点，必须证明：
 * 成功推、失败也推（不能静默）、locator 抛异常时先推 failed 再原样抛出。
 */

function fakeLocator(overrides: Partial<PiLocator> = {}): PiLocator {
  return {
    status: () => ({ state: 'unknown' }),
    launch: () => undefined,
    locate: (): Promise<PiSelfCheckStatus> => Promise.resolve({ state: 'ok', version: '1.7.0' }),
    ...overrides
  }
}

describe('createPiStatusPublisher（A48 竞态修正）', () => {
  it('locate 成功 → 推送一次，且返回值原样透出', async () => {
    const send = vi.fn()
    const locator = createPiStatusPublisher({ locator: fakeLocator(), send })

    const status = await locator.locate('pi')

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({ state: 'ok', version: '1.7.0' })
    expect(status).toEqual({ state: 'ok', version: '1.7.0' })
  })

  it('自检结论是 missing / failed（正常返回而非抛错）→ 同样推送，不静默', async () => {
    for (const failure of [
      { state: 'missing', message: 'PATH 中找不到 pi' },
      { state: 'failed', message: 'pi --mode rpc 自检失败' }
    ] as const) {
      const send = vi.fn()
      const locator = createPiStatusPublisher({
        locator: fakeLocator({ locate: () => Promise.resolve(failure) }),
        send
      })

      await locator.locate()

      expect(send).toHaveBeenCalledTimes(1)
      expect(send).toHaveBeenCalledWith(failure)
    }
  })

  it('locator 抛异常 → 先推 failed（renderer 不能停在 unknown），再把异常原样抛出', async () => {
    const send = vi.fn()
    const boom = new Error('locate 崩了')
    const locator = createPiStatusPublisher({
      locator: fakeLocator({
        locate: () => Promise.reject(boom)
      }),
      send
    })

    await expect(locator.locate()).rejects.toBe(boom)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({ state: 'failed', message: 'pi 自检异常：locate 崩了' })
  })

  it('推送本身抛错不影响自检结果（window 已销毁等），只走 onError', async () => {
    const onError = vi.fn()
    const locator = createPiStatusPublisher({
      locator: fakeLocator(),
      send: () => {
        throw new Error('Object has been destroyed')
      },
      onError
    })

    await expect(locator.locate()).resolves.toEqual({ state: 'ok', version: '1.7.0' })
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('status() / launch() 直接委托给原 locator（真源不变）', () => {
    const status = { state: 'ok' as const, version: '1.7.0', path: 'C:/bin/pi.cmd' }
    const launch = { command: 'pi', args: [] }
    const inner = fakeLocator({
      status: () => status,
      launch: () => launch
    })
    const locator = createPiStatusPublisher({ locator: inner, send: vi.fn() })

    expect(locator.status()).toBe(status)
    expect(locator.launch()).toBe(launch)
  })
})
