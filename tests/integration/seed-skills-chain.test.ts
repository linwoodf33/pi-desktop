import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createSkillCatalog } from '../../src/main/services/skill-catalog'
import {
  createSkillSeeder,
  SEED_MARKER,
  type SeedState
} from '../../src/main/services/skill-seeder'

/**
 * I48-6：真实目录下的播种（A48 S3）。
 *
 * 「真实」的部分：真 `resources/skills`（含构建脚本生成的 manifest.json）、真实文件系统、
 * 真实的判定矩阵与原子 rename。**不是**真实的部分：目录是 `os.tmpdir()` 下的临时 agentDir ——
 * 绝不能用本机 `~/.pi/agent/skills`（那里是用户宝贵的技能，含 Anthropic 专有许可内容）。
 */

const NL = String.fromCharCode(10)
const SEED_ROOT = join(__dirname, '..', '..', 'resources', 'skills')

let agentDir = ''
let userSkillDir = ''

function sha256Dir(dir: string): string {
  const hash = createHash('sha256')
  const walk = (current: string, base: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full, base)
        continue
      }
      hash.update(relative(base, join(current, entry.name)).split(sep).join('/'))
      hash.update(readFileSync(full))
    }
  }
  walk(dir, dir)
  return hash.digest('hex')
}

beforeAll(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'pi-seed-chain-'))
  // 用户自建的同名技能（无我们的标记）：播种必须原样放过
  userSkillDir = join(agentDir, 'skills', 'pidesk-code-review')
  mkdirSync(userSkillDir, { recursive: true })
  writeFileSync(
    join(userSkillDir, 'SKILL.md'),
    `---${NL}name: pidesk-code-review${NL}description: 我自己的版本${NL}---${NL}${NL}用户正文${NL}`,
    'utf8'
  )
  writeFileSync(join(userSkillDir, 'mine.md'), '不可被覆盖', 'utf8')
})

afterAll(() => {
  rmSync(agentDir, { recursive: true, force: true })
})

describe('I48-6：启动播种不覆盖用户自建技能，skills:list 标注 origin', () => {
  it('真实 resources/skills 播种成功，用户自建同名被跳过且逐字节不变', async () => {
    const before = sha256Dir(userSkillDir)
    let state: SeedState | undefined
    const seeder = createSkillSeeder({
      source: {
        root: SEED_ROOT,
        manifestPath: join(SEED_ROOT, 'manifest.json'),
        bundledVersion: '0.20.1'
      },
      agentDir: () => agentDir,
      readState: () => Promise.resolve(state),
      writeState: (next) => {
        state = next
        return Promise.resolve()
      }
    })

    const report = await seeder.run()
    expect(report.ok).toBe(true)
    expect(report.failed).toEqual([])
    expect(report.skippedUserOwned).toEqual(['pidesk-code-review'])
    expect(report.seeded.length).toBeGreaterThanOrEqual(2)
    // 用户目录逐字节不变（含用户自己的 mine.md）
    expect(sha256Dir(userSkillDir)).toBe(before)
    expect(existsSync(join(userSkillDir, SEED_MARKER))).toBe(false)

    // 我们播的目录是完整技能目录：SKILL.md + LICENSE.txt + 标记（A48-5）
    for (const name of report.seeded) {
      const dir = join(agentDir, 'skills', name)
      expect(existsSync(join(dir, 'SKILL.md'))).toBe(true)
      expect(existsSync(join(dir, 'LICENSE.txt'))).toBe(true)
      expect(existsSync(join(dir, SEED_MARKER))).toBe(true)
    }
  })

  it('skills:list 把「我们播的」标 bundled、用户自建标 user（A48-5 / I48-6）', () => {
    const catalog = createSkillCatalog({ agentDir, seedRoot: SEED_ROOT })
    const view = catalog.list()
    const byName = new Map(view.skills.map((skill) => [skill.name, skill]))
    expect(byName.get('pidesk-code-review')?.origin).toBe('user')
    expect(byName.get('pidesk-meeting-notes')?.origin).toBe('bundled')
    expect(byName.get('pidesk-commit-message')?.origin).toBe('bundled')
  })

  it('重启（再跑一次）幂等：无 tmp 残留、无变化', async () => {
    const dirsBefore = readdirSync(join(agentDir, 'skills')).sort()
    let state: SeedState | undefined
    const seeder = createSkillSeeder({
      source: {
        root: SEED_ROOT,
        manifestPath: join(SEED_ROOT, 'manifest.json'),
        bundledVersion: '0.20.1'
      },
      agentDir: () => agentDir,
      readState: () => Promise.resolve(state),
      writeState: (next) => {
        state = next
        return Promise.resolve()
      }
    })
    const report = await seeder.run()
    expect(report.ok).toBe(true)
    expect(report.seeded).toEqual([])
    expect(report.upgraded).toEqual([])
    expect(readdirSync(join(agentDir, 'skills')).sort()).toEqual(dirsBefore)
    expect(dirsBefore.some((name) => name.startsWith('.pi-desktop-'))).toBe(false)
  })
})
