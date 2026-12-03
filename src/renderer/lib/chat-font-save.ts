/**
 * A46：对话字号快捷档位的「合流落盘」队列。
 *
 * 为什么不是 debounce：debounce 要引入定时器状态、把落盘推迟到用户可能已经关窗口之后，
 * E2E 还得等定时器；而字号是「三选一」的离散动作，连点时只有最后一次意图有意义。
 *
 * 为什么不是排队（FIFO）：排队会把中间每次点击都写一遍盘（连点 5 次 = 5 次写盘），
 * 且旧响应后到可能把 config 写回旧值。合流只保留**最新** id：
 * - 无在途写 → 立即写；
 * - 有在途写 → 只覆盖 latest（不排队），在途写结束后若 latest 还没被消费再补一次；
 * - 失败 → 丢弃 latest、不重试（config:update 失败通常是校验/磁盘问题，重试只会刷屏 banner）。
 *
 * 因此「连点 N 次」通常最多 2 次写盘，且最后一次点击一定胜出（last-write-wins）；
 * 同一时刻只有一个在途写，也不会出现「旧响应把新值盖回去」。
 */
export interface ChatFontSaveQueue<T extends string = string> {
  /** 请求把 id 落到磁盘；同一时刻只有一个在途写，返回值在所有相关写结束后 resolve。 */
  request: (id: T) => Promise<void>
  /** 等待队列彻底空闲（在途写 + 可能的补写都结束）。 */
  idle: () => Promise<void>
}

export function createChatFontSaveQueue<T extends string>(
  write: (id: T) => Promise<boolean>
): ChatFontSaveQueue<T> {
  let inFlight: Promise<void> | undefined
  let latest: T | undefined

  const drain = async (): Promise<void> => {
    // 串行消费：每次取当前 latest；写成功后若期间又来了新值，循环会再补写一次。
    while (latest !== undefined) {
      const id = latest
      latest = undefined
      const ok = await write(id)
      if (!ok) {
        // 失败丢弃：清掉期间累积的 latest，让 idle 不悬挂、也不再重试。
        latest = undefined
        return
      }
    }
  }

  const request = (id: T): Promise<void> => {
    latest = id
    if (inFlight !== undefined) return inFlight
    const run = drain().finally(() => {
      inFlight = undefined
    })
    inFlight = run
    return run
  }

  const idle = (): Promise<void> => (inFlight === undefined ? Promise.resolve() : inFlight)

  return { request, idle }
}
