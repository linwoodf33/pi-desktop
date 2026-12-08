import { describe, expect, it } from 'vitest'

import { describeSeedReport } from '../../src/renderer/lib/seed-report'
import type { SeedReportView } from '../../src/shared/contracts/seed'

/**
 * A48 S3 返工项 3/4：设置页的恢复结果文案。
 *
 * 锁住两条承诺：①「忙」不能显示成「已恢复 0 个」；② 跳过/失败都必须如实出现。
 */

function report(overrides: Partial<SeedReportView> = {}): SeedReportView {
  return {
    ok: true,
    status: 'applied',
    seeded: [],
    upgraded: [],
    skippedUserModified: [],
    skippedUserOwned: [],
    suppressed: [],
    unchanged: [],
    failed: [],
    recovered: [],
    agentDir: '/tmp/agent',
    ...overrides
  }
}

describe('设置页「恢复内置技能」的文案', () => {
  it('status:busy → 说「没有恢复」，绝不出现「已恢复」', () => {
    const text = describeSeedReport(
      report({ status: 'busy', message: '有其它维护作业（pi-update）在执行' })
    )
    expect(text).toContain('没有恢复')
    expect(text).not.toContain('已恢复')
    expect(text).toContain('pi-update')
  })

  it('成功但无变化 → 明说「没有需要恢复的内置技能」，而不是只报 0 个', () => {
    const text = describeSeedReport(report())
    expect(text).toContain('已恢复 0 个')
    expect(text).toContain('没有需要恢复的内置技能')
  })

  it('恢复 + 跳过 + 失败 同时存在时，三个数字都要出现', () => {
    const text = describeSeedReport(
      report({
        seeded: ['a'],
        upgraded: ['b'],
        skippedUserModified: ['c'],
        failed: [{ name: 'd', reason: '磁盘忙' }]
      })
    )
    expect(text).toContain('已恢复 2 个')
    expect(text).toContain('跳过 1 个')
    expect(text).toContain('失败 1 个')
    expect(text).toContain('磁盘忙')
  })

  it('崩溃窗口挽回了备份也要说出来', () => {
    const text = describeSeedReport(report({ recovered: ['a'] }))
    expect(text).toContain('已从备份恢复')
  })

  it('status:error → 明确说失败，不带「已恢复」', () => {
    const text = describeSeedReport(
      report({ ok: false, status: 'error', message: 'manifest 缺失' })
    )
    expect(text).toContain('恢复失败')
    expect(text).toContain('manifest 缺失')
  })
})
