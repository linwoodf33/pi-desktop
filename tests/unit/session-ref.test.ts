import { describe, expect, it } from 'vitest'

import { toSessionRef } from '../../src/renderer/lib/session-ref'

/**
 * 会话引用的互斥收敛（回归用例）。
 *
 * 背景：活跃任务在 `session:state` 回填后会**同时**持有 `sessionKey` 与 `filePath`，
 * 而 `pkg:list` / `mcp:list` 等通道的 schema 要求「两者只能传一个」。曾经 App 直接把
 * 两个字段摊平，用户点开「连接器」就看到「通道 mcp:list 入参校验失败」——
 * 报错与操作毫无关系，也没有任何可操作提示。这几条把这些路径钉死。
 */
describe('toSessionRef', () => {
  it('只有 sessionKey：原样带出', () => {
    expect(toSessionRef({ sessionKey: 'sess-1' })).toEqual({ sessionKey: 'sess-1' })
  })

  it('只有 sessionFile：带 file', () => {
    expect(toSessionRef({ sessionFile: 'C:/sessions/a.jsonl' })).toEqual({
      sessionFile: 'C:/sessions/a.jsonl'
    })
  })

  it('两者都有：活会话优先，只输出 sessionKey（否则撞「只能传一个」校验）', () => {
    const ref = toSessionRef({ sessionKey: 'sess-1', sessionFile: 'C:/sessions/a.jsonl' })
    expect(ref).toEqual({ sessionKey: 'sess-1' })
    expect('sessionFile' in ref).toBe(false)
  })

  it('空串与纯空白视为没有（schema 是 min(1)，传空串同样是校验失败）', () => {
    expect(toSessionRef({ sessionKey: '', sessionFile: '' })).toEqual({})
    expect(toSessionRef({ sessionKey: '   ', sessionFile: '\t' })).toEqual({})
    // 空的 sessionKey 不该把有效的 sessionFile 挤掉
    expect(toSessionRef({ sessionKey: '', sessionFile: 'C:/sessions/a.jsonl' })).toEqual({
      sessionFile: 'C:/sessions/a.jsonl'
    })
  })

  it('都没有 / 未传：返回空对象（主进程只读全局配置）', () => {
    expect(toSessionRef()).toEqual({})
    expect(toSessionRef({})).toEqual({})
  })

  it('两侧都有值且拼写正常：首尾空白会被裁掉', () => {
    expect(toSessionRef({ sessionKey: '  sess-1  ', sessionFile: ' C:/a.jsonl ' })).toEqual({
      sessionKey: 'sess-1'
    })
  })
})
