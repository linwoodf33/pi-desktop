import { describe, expect, it, vi } from 'vitest'

import { createSeedWiring } from '../../src/main/services/skill-seed-wiring'
import type { SeedReport, SeedRunOptions } from '../../src/main/services/skill-seeder'

/**
 * A48 S3 返工阻塞-1 的**回归锁**：`reseed` 必须走 `restoreAll()`，绝不能复用 `run()`。
 *
 * 这条断言看起来很小，但它锁住的正是上一版的缺陷：index.ts 把 `seedSkills: runSeed`
 * 同时当成「装机后播一次」和「设置页恢复」，而 `run()` 尊重 tombstone → 恢复永远播不回来。
 */

function emptyReport(): SeedReport {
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
    agentDir: '/tmp/agent'
  }
}

interface FakeSeeder {
  run: (opts?: SeedRunOptions) => Promise<SeedReport>
  restoreAll: () => Promise<SeedReport>
}

function fakeSeeder(): FakeSeeder {
  return {
    run: vi.fn((_opts?: SeedRunOptions) => Promise.resolve(emptyReport())),
    restoreAll: vi.fn(() => Promise.resolve(emptyReport()))
  }
}

describe('A48 S3 返工：播种接线的两条路径不能混用', () => {
  it('seedSkills 调 run()（尊重 tombstone，不带 force）', async () => {
    const seeder = fakeSeeder()
    const wiring = createSeedWiring(seeder)
    await wiring.seedSkills()
    expect(seeder.run).toHaveBeenCalledTimes(1)
    // 装机路径不允许带任何「忽略 tombstone」的选项
    expect(seeder.run).toHaveBeenCalledWith()
    expect(seeder.restoreAll).not.toHaveBeenCalled()
  })

  it('restoreSkills 调 restoreAll()，绝不走 run()', async () => {
    const seeder = fakeSeeder()
    const wiring = createSeedWiring(seeder)
    await wiring.restoreSkills()
    expect(seeder.restoreAll).toHaveBeenCalledTimes(1)
    expect(seeder.run).not.toHaveBeenCalled()
  })

  it('onReport 收到两份路径的结果（设置页「最近一次」不丢）', async () => {
    const seeder = fakeSeeder()
    const reports: SeedReport[] = []
    const wiring = createSeedWiring(seeder, (report) => reports.push(report))
    await wiring.seedSkills()
    await wiring.restoreSkills()
    expect(reports).toHaveLength(2)
  })
})
