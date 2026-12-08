import type { SeedReport, SkillSeeder } from './skill-seeder'

/**
 * A48 S3：把 seeder 的两个**不同用户意图**接到 onboarding 的两个依赖上（唯一接线点）。
 *
 * 为什么单独一个模块（返工阻塞-1 的根因）：上一版 `index.ts` 只接了 `seedSkills: runSeed`，
 * 而 `reseed()` 复用它 → `run()` 尊重 tombstone → 设置页「恢复内置技能」永远救不回被删技能，
 * UI 却显示「已恢复：新增 0 个」。接线散落在 Electron 的 `index.ts` 里时，测试只能人眼复核；
 * 收敛成这个纯函数后，集成测试用的就是**生产同一份接线**。
 *
 * 两条路径的语义差别（不要合并）：
 * - `seedSkills`：装机后顺手播一次，**必须尊重** tombstone（用户删掉的不能自己回来）；
 * - `restoreSkills`：用户点「恢复内置技能」，走 `restoreAll()`（= `run({ force: true })`）；
 *   仍然**不覆盖**用户改过 / 自建的同名目录。
 */
export interface SeedWiring {
  seedSkills: () => Promise<SeedReport>
  restoreSkills: () => Promise<SeedReport>
}

export function createSeedWiring(
  seeder: Pick<SkillSeeder, 'run' | 'restoreAll'>,
  /** 观测点（`index.ts` 用它记「最近一次结果」给设置页/引导面板展示） */
  onReport?: (report: SeedReport) => void
): SeedWiring {
  const record = (report: SeedReport): SeedReport => {
    onReport?.(report)
    return report
  }
  return {
    seedSkills: async () => record(await seeder.run()),
    restoreSkills: async () => record(await seeder.restoreAll())
  }
}
