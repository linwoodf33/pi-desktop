import { describe, expect, it } from 'vitest'

import { createChatFontSaveQueue } from '../../src/renderer/lib/chat-font-save'

/**
 * A46：合流落盘队列（U5–U6）。
 *
 * 只测纯 TS 语义：写入序列、失败丢弃、idle 不悬挂。真实落盘由
 * `tests/unit/renderer-actions.test.ts`（U7–U10）与 E2E 覆盖。
 */
describe('U5 合流：在途写时只记最新', () => {
  it('small → medium → large：写入序列 [small, large]，每个 request 都 resolve', async () => {
    const writes: string[] = []
    const pending: Array<(ok: boolean) => void> = []
    const queue = createChatFontSaveQueue<string>((id) => {
      writes.push(id)
      return new Promise<boolean>((resolve) => {
        pending.push(resolve)
      })
    })

    const first = queue.request('small')
    const second = queue.request('medium')
    const third = queue.request('large')

    // 首个写已发出；后两次只更新 latest，不排队
    expect(writes).toEqual(['small'])

    pending[0]?.(true)
    // 让在途写的续体跑完，补写才会发出
    await Promise.resolve()
    await Promise.resolve()
    expect(writes).toEqual(['small', 'large'])

    pending[1]?.(true)
    await Promise.all([first, second, third])
    expect(writes).toEqual(['small', 'large'])
  })
})

describe('U6 失败丢弃队列', () => {
  it('首次写失败且期间有 latest → 不再写，idle 立即 resolve', async () => {
    const writes: string[] = []
    const pending: Array<(ok: boolean) => void> = []
    const queue = createChatFontSaveQueue<string>((id) => {
      writes.push(id)
      return new Promise<boolean>((resolve) => {
        pending.push(resolve)
      })
    })

    const first = queue.request('small')
    const second = queue.request('medium')
    expect(writes).toEqual(['small'])

    pending[0]?.(false)
    await Promise.all([first, second])
    await expect(queue.idle()).resolves.toBeUndefined()
    expect(writes).toEqual(['small'])
  })

  it('空闲时 idle() 立即 resolve', async () => {
    const queue = createChatFontSaveQueue<string>(() => Promise.resolve(true))
    await expect(queue.idle()).resolves.toBeUndefined()
  })
})
