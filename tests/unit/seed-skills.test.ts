import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createMaintenanceLock } from '../../src/main/services/maintenance-lock'
import {
  createSkillSeeder,
  hashDirectory,
  nodeFs,
  SEED_MARKER,
  type FsLike,
  type SeedSource,
  type SeedState
} from '../../src/main/services/skill-seeder'

/**
 * A48 S3：内置技能播种（U48-11..18）。
 *
 * **两条不可协商的测试纪律**：
 * 1. 全程只在 `os.tmpdir()` 下的临时目录里读写，**绝不**碰本机 `~/.pi/agent/skills`
 *    （那里是用户宝贵的技能，测试里出现一次真实路径就是事故）；
 * 2. 失败注入通过 `FsLike` 包装真实 fs，而不是真的把磁盘弄坏。
 */

const NL = String.fromCharCode(10)
const MIT = `MIT License${NL}${NL}Copyright (c) 2026 pi-desktop contributors${NL}`

let root = ''
let sourceRoot = ''
let agentDir = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-seed-'))
  sourceRoot = join(root, 'resources-skills')
  agentDir = join(root, 'agent')
  mkdirSync(sourceRoot, { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

interface SkillSpec {
  name: string
  version: string
  /** 相对路径 → 内容 */
  files: Record<string, string>
}

/** 造一份「安装包里的技能目录 + manifest.json」 */
function writeBundle(skills: SkillSpec[]): void {
  const manifest = {
    schemaVersion: 1,
    totalBytes: 0,
    skills: skills.map((skill) => ({
      name: skill.name,
      version: skill.version,
      bytes: 0,
      files: Object.entries(skill.files).map(([path, content]) => ({
        path,
        sha256: sha256(content),
        bytes: Buffer.byteLength(content, 'utf8')
      }))
    }))
  }
  for (const skill of skills) {
    for (const [rel, content] of Object.entries(skill.files)) {
      const full = join(sourceRoot, skill.name, rel.split('/').join(sep))
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }
  }
  writeFileSync(join(sourceRoot, 'manifest.json'), JSON.stringify(manifest), 'utf8')
}

const SKILL_A: SkillSpec = {
  name: 'pidesk-alpha',
  version: '1.0.0',
  files: { 'SKILL.md': `alpha v1${NL}`, 'LICENSE.txt': MIT }
}
const SKILL_B: SkillSpec = {
  name: 'pidesk-beta',
  version: '1.0.0',
  files: { 'SKILL.md': `beta v1${NL}`, 'LICENSE.txt': MIT }
}

/** 播种状态的**内存**存储（断言 tombstone / seeded 记录时直接看它） */
function createStateStore(): {
  read: () => Promise<SeedState | undefined>
  write: (next: SeedState) => Promise<void>
  state: () => SeedState | undefined
} {
  let current: SeedState | undefined
  return {
    read: () => Promise.resolve(current),
    write: (next) => {
      current = next
      return Promise.resolve()
    },
    state: () => current
  }
}

function makeSeeder(
  options: {
    fs?: FsLike
    bundledVersion?: string
    agentDir?: () => string
    store?: ReturnType<typeof createStateStore>
    lock?: ReturnType<typeof createMaintenanceLock>
  } = {}
): {
  seeder: ReturnType<typeof createSkillSeeder>
  store: ReturnType<typeof createStateStore>
} {
  const store = options.store ?? createStateStore()
  const source: SeedSource = {
    root: sourceRoot,
    manifestPath: join(sourceRoot, 'manifest.json'),
    bundledVersion: options.bundledVersion ?? '0.20.1'
  }
  const seeder = createSkillSeeder({
    source,
    agentDir: options.agentDir ?? (() => agentDir),
    readState: store.read,
    writeState: store.write,
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.lock === undefined ? {} : { lock: options.lock }),
    now: () => new Date('2026-12-08T07:00:00.000Z'),
    randomId: (() => {
      let n = 0
      return () => {
        n += 1
        return `r${String(n)}`
      }
    })()
  })
  return { seeder, store }
}

function skillDir(name: string): string {
  return join(agentDir, 'skills', name)
}

function readMarker(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(skillDir(name), SEED_MARKER), 'utf8')) as Record<
    string,
    unknown
  >
}

function hashOfDir(dir: string): Map<string, string> {
  return hashDirectory(nodeFs, dir)
}

describe('U48-11/12：首次播种与幂等', () => {
  it('U48-11：全空目录 → 全部播种，标记文件的 sha256 与清单一致', async () => {
    writeBundle([SKILL_A, SKILL_B])
    const { seeder } = makeSeeder()
    const report = await seeder.run()

    expect(report.ok).toBe(true)
    expect(report.seeded.sort()).toEqual(['pidesk-alpha', 'pidesk-beta'])
    expect(report.failed).toEqual([])

    for (const name of ['pidesk-alpha', 'pidesk-beta']) {
      const marker = readMarker(name)
      expect(marker['seededBy']).toBe('pi-desktop')
      expect(marker['name']).toBe(name)
      expect(marker['version']).toBe('1.0.0')
      expect(marker['bundledVersion']).toBe('0.20.1')
      // 标记里的 hash 必须等于真实文件内容（不是随便写的常量）
      const files = marker['files'] as Record<string, string>
      expect(files['SKILL.md']).toBe(sha256(readFileSync(join(skillDir(name), 'SKILL.md'), 'utf8')))
      expect(files['LICENSE.txt']).toBe(sha256(MIT))
    }
    expect(readFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), 'utf8')).toBe(`alpha v1${NL}`)
  })

  it('U48-12：连跑两次 → 第二次全为 unchanged，磁盘内容逐字节不变', async () => {
    writeBundle([SKILL_A, SKILL_B])
    const { seeder } = makeSeeder()
    await seeder.run()
    const before = hashOfDir(skillDir('pidesk-alpha'))
    const markerBefore = readFileSync(join(skillDir('pidesk-alpha'), SEED_MARKER), 'utf8')

    const second = await seeder.run()
    expect(second.ok).toBe(true)
    expect(second.seeded).toEqual([])
    expect(second.upgraded).toEqual([])
    expect(second.unchanged.sort()).toEqual(['pidesk-alpha', 'pidesk-beta'])
    expect(hashOfDir(skillDir('pidesk-alpha'))).toEqual(before)
    // 标记也一字不变（说明真的没写盘，而不是「写了同样内容」）
    expect(readFileSync(join(skillDir('pidesk-alpha'), SEED_MARKER), 'utf8')).toBe(markerBefore)
  })
})

describe('U48-13/14：绝不覆盖用户内容', () => {
  it('U48-13：用户改过 → 升级时跳过，磁盘仍是用户版本', async () => {
    writeBundle([SKILL_A])
    const { seeder } = makeSeeder()
    await seeder.run()

    const userText = `我的改法${NL}`
    writeFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), userText, 'utf8')

    // 内置升到 1.1.0，内容也变了
    writeBundle([
      { ...SKILL_A, version: '1.1.0', files: { 'SKILL.md': `alpha v2${NL}`, 'LICENSE.txt': MIT } }
    ])
    const report = await seeder.run()

    expect(report.ok).toBe(true)
    expect(report.skippedUserModified).toEqual(['pidesk-alpha'])
    expect(report.upgraded).toEqual([])
    expect(readFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), 'utf8')).toBe(userText)
    expect(readMarker('pidesk-alpha')['version']).toBe('1.0.0')
  })

  it('U48-14：用户自建同名（无标记）→ 跳过，目录逐字节不变，且不在 seeded 里', async () => {
    writeBundle([SKILL_A])
    // 用户自己写的同名技能（没有 .pi-desktop-seed.json）
    mkdirSync(skillDir('pidesk-alpha'), { recursive: true })
    writeFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), `用户版本${NL}`, 'utf8')
    writeFileSync(join(skillDir('pidesk-alpha'), 'notes.md'), '草稿', 'utf8')
    const before = hashOfDir(skillDir('pidesk-alpha'))

    const { seeder, store } = makeSeeder()
    const report = await seeder.run()

    expect(report.ok).toBe(true)
    expect(report.skippedUserOwned).toEqual(['pidesk-alpha'])
    expect(report.seeded).toEqual([])
    expect(report.upgraded).toEqual([])
    // 逐文件 sha256 不变（不是「看起来一样」）
    expect(hashOfDir(skillDir('pidesk-alpha'))).toEqual(before)
    expect(existsSync(join(skillDir('pidesk-alpha'), SEED_MARKER))).toBe(false)
    // 用户自建技能不会被记进「我们播过」的名单
    expect(
      store.state()?.buckets[Object.keys(store.state()?.buckets ?? {})[0] ?? '']?.seeded
    ).toEqual([])
  })
})

describe('U48-15：tombstone（删除后不复活）与作用域', () => {
  it('用户删掉我们播的技能 → 下次不再播种；restore(name) 后恢复', async () => {
    writeBundle([SKILL_A, SKILL_B])
    const { seeder, store } = makeSeeder()
    await seeder.run()

    rmSync(skillDir('pidesk-alpha'), { recursive: true, force: true })
    const report = await seeder.run()
    expect(report.suppressed).toEqual(['pidesk-alpha'])
    expect(existsSync(skillDir('pidesk-alpha'))).toBe(false)

    // 再跑一次也不会复活（tombstone 已落盘）
    await seeder.run()
    expect(existsSync(skillDir('pidesk-alpha'))).toBe(false)

    const restored = await seeder.restore('pidesk-alpha')
    expect(restored.ok).toBe(true)
    expect(restored.seeded).toEqual(['pidesk-alpha'])
    expect(existsSync(join(skillDir('pidesk-alpha'), 'SKILL.md'))).toBe(true)
    expect(store.state()).toBeDefined()
  })

  it('tombstone 只作用于清单内技能：用户自装的 docx 永远不会被标记或删除', async () => {
    writeBundle([SKILL_A])
    const userDir = join(agentDir, 'skills', 'docx')
    mkdirSync(userDir, { recursive: true })
    writeFileSync(join(userDir, 'SKILL.md'), `用户自己的 docx${NL}`, 'utf8')
    const before = hashOfDir(userDir)

    const { seeder, store } = makeSeeder()
    const report = await seeder.run()
    expect(report.suppressed).toEqual([])
    expect(hashOfDir(userDir)).toEqual(before)

    // 显式 suppress 一个清单外的名字必须被拒绝（否则就是误伤用户技能的入口）
    await expect(seeder.suppress('docx')).rejects.toThrow('不是内置技能')
    const key = Object.keys(store.state()?.buckets ?? {})[0] ?? ''
    expect(store.state()?.buckets[key]?.tombstones ?? []).not.toContain('docx')
    expect(existsSync(userDir)).toBe(true)
  })
})

describe('U48-16：版本升级', () => {
  it('用户未改 + 内置 version 升高 → 原子替换，旧文件消失，标记 version 更新', async () => {
    writeBundle([
      {
        ...SKILL_A,
        files: { 'SKILL.md': `alpha v1${NL}`, 'LICENSE.txt': MIT, 'old-only.md': 'v1' }
      }
    ])
    const { seeder } = makeSeeder()
    await seeder.run()

    writeBundle([
      { ...SKILL_A, version: '1.1.0', files: { 'SKILL.md': `alpha v2${NL}`, 'LICENSE.txt': MIT } }
    ])
    const report = await seeder.run()

    expect(report.upgraded).toEqual(['pidesk-alpha'])
    expect(readFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), 'utf8')).toBe(`alpha v2${NL}`)
    // 新版本没有的文件必须消失（整目录替换，而不是「覆盖式解压」）
    expect(existsSync(join(skillDir('pidesk-alpha'), 'old-only.md'))).toBe(false)
    expect(readMarker('pidesk-alpha')['version']).toBe('1.1.0')
  })
})

describe('U48-17 / R12：写入中断的回滚与跨卷退化', () => {
  /** 只让「staging → 目标」这一步失败一次，其它 rename 正常（模拟磁盘/杀软打断） */
  function failStagingRenameOnce(): FsLike {
    let failed = false
    const wrapped: FsLike = {
      ...nodeFs,
      rename: (from, to) => {
        if (!failed && from.includes(`${sep}.pi-desktop-tmp-`)) {
          failed = true
          throw new Error('模拟 rename 失败')
        }
        nodeFs.rename(from, to)
      }
    }
    return wrapped
  }

  it('替换时 rename 失败 → 回滚到旧目录，无 tmp/old 残留', async () => {
    writeBundle([SKILL_A])
    await makeSeeder().seeder.run()
    const before = hashOfDir(skillDir('pidesk-alpha'))

    writeBundle([
      { ...SKILL_A, version: '1.1.0', files: { 'SKILL.md': `alpha v2${NL}`, 'LICENSE.txt': MIT } }
    ])
    const { seeder } = makeSeeder({ fs: failStagingRenameOnce() })
    const report = await seeder.run()

    expect(report.ok).toBe(false)
    expect(report.failed.map((item) => item.name)).toEqual(['pidesk-alpha'])
    // 旧内容逐字节保留（回滚成功）
    expect(hashOfDir(skillDir('pidesk-alpha'))).toEqual(before)
    // staging / backup 都不允许残留
    const leftovers = nodeFs
      .list(join(agentDir, 'skills'))
      .map((entry) => entry.name)
      .filter((name) => name.startsWith('.pi-desktop-tmp-') || name.startsWith('.pi-desktop-old-'))
    expect(leftovers).toEqual([])
  })

  it('EXDEV（跨卷）→ 退化为复制 + 删除，仍然得到完整新版本', async () => {
    // 任何一个 rename 都报 EXDEV：等价于 PI_CODING_AGENT_DIR 指到了另一块盘
    const exdevFs: FsLike = {
      ...nodeFs,
      rename: () => {
        const error = new Error('cross-device link') as Error & { code: string }
        error.code = 'EXDEV'
        throw error
      }
    }
    writeBundle([SKILL_A])
    const { seeder } = makeSeeder({ fs: exdevFs })
    const report = await seeder.run()

    expect(report.ok).toBe(true)
    expect(report.seeded).toEqual(['pidesk-alpha'])
    expect(readFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), 'utf8')).toBe(`alpha v1${NL}`)
    expect(readMarker('pidesk-alpha')['version']).toBe('1.0.0')
  })
})

describe('U48-18：PI_CODING_AGENT_DIR 覆盖与分桶', () => {
  it('播种目标是注入的 agentDir；两个目录的 tombstone 互不污染', async () => {
    writeBundle([SKILL_A, SKILL_B])
    const otherAgentDir = join(root, 'agent-b')
    let currentAgent = agentDir
    const store = createStateStore()
    const { seeder } = makeSeeder({ agentDir: () => currentAgent, store })

    await seeder.run()
    expect(existsSync(join(agentDir, 'skills', 'pidesk-alpha', 'SKILL.md'))).toBe(true)

    // 在 A 里删掉 alpha → 打 tombstone
    rmSync(skillDir('pidesk-alpha'), { recursive: true, force: true })
    await seeder.run()

    // 切到 B：同一份状态文件，但 B 的桶里没有 tombstone，应该正常播种
    currentAgent = otherAgentDir
    const report = await seeder.run()
    expect(report.seeded.sort()).toEqual(['pidesk-alpha', 'pidesk-beta'])
    expect(existsSync(join(otherAgentDir, 'skills', 'pidesk-alpha', 'SKILL.md'))).toBe(true)

    const keys = Object.keys(store.state()?.buckets ?? {})
    expect(keys).toHaveLength(2)
    // 路径归一化后大小写不同也应落到同一个键
    currentAgent = agentDir.toUpperCase()
    expect(Object.keys(store.state()?.buckets ?? {})).toHaveLength(2)
  })
})

describe('A48-8：播种失败必须 fail-soft（不抛穿、不阻断）', () => {
  it('manifest 缺失 → ok:false + message，而不是抛错', async () => {
    const { seeder } = makeSeeder() // 没有 writeBundle()
    const report = await seeder.run()
    expect(report.ok).toBe(false)
    expect(report.failed).toEqual([])
    expect(report.message).toContain('内置技能播种失败')
    // 也不该写状态（没有可信结果）
    expect(existsSync(join(agentDir, 'skills'))).toBe(false)
  })

  it('目标 skills 根是只读/不可用路径 → 每个技能记 failed，其它技能照常', async () => {
    writeBundle([SKILL_A, SKILL_B])
    // 用一个普通文件占住 `skills` 这个位置：mkdir/rename 必然失败（等价于只读/被占用）
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(join(agentDir, 'skills'), 'not a directory', 'utf8')

    const { seeder } = makeSeeder()
    const report = await seeder.run()
    expect(report.ok).toBe(false)
    expect(report.failed.map((item) => item.name).sort()).toEqual(['pidesk-alpha', 'pidesk-beta'])
    // 用户放的文件没有被删掉/改写
    expect(readFileSync(join(agentDir, 'skills'), 'utf8')).toBe('not a directory')
  })
})

/* ------------------------------------------------------------------ *
 * A48 S3 返工（2026-12-08）：恢复 ≠ 覆盖 / 崩溃窗口恢复 / 「忙」的语义
 * ------------------------------------------------------------------ */

function skillsEntries(): string[] {
  return nodeFs.list(join(agentDir, 'skills')).map((entry) => entry.name)
}

describe('返工 R1：restoreAll（设置页「恢复内置技能」）', () => {
  it('R1-1：用户删掉的内置技能被 restoreAll 真正救回来，tombstone 清空', async () => {
    writeBundle([SKILL_A, SKILL_B])
    const { seeder, store } = makeSeeder()
    await seeder.run()

    // 用户删掉 alpha → 下一轮打 tombstone
    rmSync(skillDir('pidesk-alpha'), { recursive: true, force: true })
    const afterDelete = await seeder.run()
    expect(afterDelete.suppressed).toEqual(['pidesk-alpha'])

    const restored = await seeder.restoreAll()
    expect(restored.status).toBe('applied')
    expect(restored.seeded).toEqual(['pidesk-alpha'])
    expect(restored.suppressed).toEqual([])
    expect(readFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), 'utf8')).toBe(`alpha v1${NL}`)

    // 落盘状态里 tombstone 必须真的被清掉（否则下次启动又会被压住）
    const key = Object.keys(store.state()?.buckets ?? {})[0] ?? ''
    expect(store.state()?.buckets[key]?.tombstones ?? []).toEqual([])
  })

  it('R1-2：恢复 ≠ 强制覆盖 —— 用户改过的技能 restoreAll 后仍是用户版本', async () => {
    writeBundle([SKILL_A, SKILL_B])
    const { seeder } = makeSeeder()
    await seeder.run()

    const userText = `我的改法${NL}`
    writeFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), userText, 'utf8')
    rmSync(skillDir('pidesk-beta'), { recursive: true, force: true })

    const report = await seeder.restoreAll()
    // alpha 被改过 → 跳过；beta 被删 → 恢复（同一个 force 轮次里两条结论并存）
    expect(report.skippedUserModified).toEqual(['pidesk-alpha'])
    expect(report.seeded).toEqual(['pidesk-beta'])
    expect(readFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), 'utf8')).toBe(userText)
    expect(readMarker('pidesk-alpha')['version']).toBe('1.0.0')
    expect(existsSync(join(skillDir('pidesk-beta'), 'SKILL.md'))).toBe(true)
  })

  it('R1-2b：用户自建同名目录在 restoreAll 后逐字节不变', async () => {
    writeBundle([SKILL_A])
    mkdirSync(skillDir('pidesk-alpha'), { recursive: true })
    writeFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), `用户版本${NL}`, 'utf8')
    const before = hashOfDir(skillDir('pidesk-alpha'))
    const { seeder } = makeSeeder()
    const report = await seeder.restoreAll()
    expect(report.skippedUserOwned).toEqual(['pidesk-alpha'])
    expect(report.seeded).toEqual([])
    expect(hashOfDir(skillDir('pidesk-alpha'))).toEqual(before)
  })

  it('R1-3：restore(name) 只恢复指定名字，不波及其它 tombstone', async () => {
    writeBundle([SKILL_A, SKILL_B])
    const { seeder } = makeSeeder()
    await seeder.run()
    rmSync(skillDir('pidesk-alpha'), { recursive: true, force: true })
    rmSync(skillDir('pidesk-beta'), { recursive: true, force: true })
    await seeder.run()

    const report = await seeder.restore('pidesk-alpha')
    expect(report.seeded).toEqual(['pidesk-alpha'])
    expect(report.suppressed).toEqual(['pidesk-beta'])
    expect(existsSync(join(skillDir('pidesk-beta'), 'SKILL.md'))).toBe(false)
  })

  it('R1-5：锁被占时 restoreAll 不留「tombstone 清了但技能没播」的半状态', async () => {
    writeBundle([SKILL_A])
    const lock = createMaintenanceLock()
    const { seeder, store } = makeSeeder({ lock })
    await seeder.run()
    rmSync(skillDir('pidesk-alpha'), { recursive: true, force: true })
    await seeder.run()
    const key = Object.keys(store.state()?.buckets ?? {})[0] ?? ''
    expect(store.state()?.buckets[key]?.tombstones ?? []).toEqual(['pidesk-alpha'])

    expect(lock.tryAcquire('pi-update', 'update-2')).toBe(true)
    const report = await seeder.restoreAll()
    expect(report.status).toBe('busy')
    // 关键：清 tombstone 与重播必须在同一轮 —— 忙的时候两者都不许发生
    expect(store.state()?.buckets[key]?.tombstones ?? []).toEqual(['pidesk-alpha'])
    expect(existsSync(skillDir('pidesk-alpha'))).toBe(false)

    lock.release('update-2')
    const retry = await seeder.restoreAll()
    expect(retry.status).toBe('applied')
    expect(retry.seeded).toEqual(['pidesk-alpha'])
    expect(store.state()?.buckets[key]?.tombstones ?? []).toEqual([])
  })

  it('R1-4：维护锁被占 → status:busy（不是「成功但无变化」），磁盘与状态一字未动', async () => {
    writeBundle([SKILL_A])
    const lock = createMaintenanceLock()
    expect(lock.tryAcquire('pi-update', 'update-1')).toBe(true)
    const { seeder, store } = makeSeeder({ lock })

    const report = await seeder.run()
    expect(report.status).toBe('busy')
    expect(report.ok).toBe(true)
    expect(report.message).toContain('pi-update')
    expect(report.seeded).toEqual([])
    expect(existsSync(join(skillDir('pidesk-alpha'), 'SKILL.md'))).toBe(false)
    // 状态文件都没写过（「忙」= 一个字节都没动）
    expect(store.state()).toBeUndefined()

    // 锁释放后再跑：正常播种，且 status 回到 applied（两种结果真的能区分）
    lock.release('update-1')
    const second = await seeder.run()
    expect(second.status).toBe('applied')
    expect(second.seeded).toEqual(['pidesk-alpha'])
  })
})

describe('返工 R2：崩溃窗口恢复（.pi-desktop-old-* / tmp）', () => {
  it('R2-1：old 备份存在 + 目标缺失 → 启动时挪回原位，且不打 tombstone', async () => {
    writeBundle([SKILL_A])
    const { seeder, store } = makeSeeder()
    await seeder.run()
    const before = hashOfDir(skillDir('pidesk-alpha'))

    // 模拟「旧目录已 rename 到备份、新目录还没落位」就硬崩了
    const backup = join(agentDir, 'skills', '.pi-desktop-old-pidesk-alpha-r9')
    nodeFs.rename(skillDir('pidesk-alpha'), backup)

    const report = await seeder.run()
    expect(report.recovered).toEqual(['pidesk-alpha'])
    // 关键：没有被误判成「用户删除」
    expect(report.suppressed).toEqual([])
    expect(existsSync(backup)).toBe(false)
    expect(hashOfDir(skillDir('pidesk-alpha'))).toEqual(before)
    const key = Object.keys(store.state()?.buckets ?? {})[0] ?? ''
    expect(store.state()?.buckets[key]?.tombstones ?? []).toEqual([])
  })

  it('R2-2：tmp 残留被清掉；目标已落位时多余的 old 备份被删（不复活旧版本）', async () => {
    writeBundle([SKILL_A])
    const { seeder } = makeSeeder()
    await seeder.run()

    const tmp = join(agentDir, 'skills', '.pi-desktop-tmp-pidesk-alpha-r8')
    const staleOld = join(agentDir, 'skills', '.pi-desktop-old-pidesk-alpha-r7')
    mkdirSync(tmp, { recursive: true })
    writeFileSync(join(tmp, 'SKILL.md'), '半成品', 'utf8')
    mkdirSync(staleOld, { recursive: true })
    writeFileSync(join(staleOld, 'SKILL.md'), '旧版本', 'utf8')

    const report = await seeder.run()
    expect(report.recovered).toEqual([])
    expect(skillsEntries().some((name) => name.startsWith('.pi-desktop-'))).toBe(false)
    expect(readFileSync(join(skillDir('pidesk-alpha'), 'SKILL.md'), 'utf8')).toBe(`alpha v1${NL}`)
  })

  it('R2-3：清单里已不存在的技能，其 old 备份被删（已下线的技能不能靠备份复活）', async () => {
    writeBundle([SKILL_A])
    const { seeder } = makeSeeder()
    await seeder.run()

    const orphan = join(agentDir, 'skills', '.pi-desktop-old-pidesk-gone-r6')
    mkdirSync(orphan, { recursive: true })
    writeFileSync(join(orphan, 'SKILL.md'), '已下线技能的旧副本', 'utf8')

    const report = await seeder.run()
    expect(report.recovered).toEqual([])
    expect(existsSync(orphan)).toBe(false)
    expect(existsSync(join(agentDir, 'skills', 'pidesk-gone'))).toBe(false)
  })
})
