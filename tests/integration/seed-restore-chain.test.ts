import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createRouter, type RouterDeps } from '../../src/main/ipc/handlers'
import { createAgentCatalog } from '../../src/main/services/agent-catalog'
import { createArtifactsService } from '../../src/main/services/artifacts'
import { createAuditLog } from '../../src/main/services/audit-log'
import { createConfigStore } from '../../src/main/services/config-store'
import { createFsBridge } from '../../src/main/services/fs-bridge'
import { createMaintenanceLock } from '../../src/main/services/maintenance-lock'
import { createModelConfigStore } from '../../src/main/services/model-config-store'
import { createOnboardingService } from '../../src/main/services/onboarding'
import { createPiLocator } from '../../src/main/services/pi-locator'
import { createSessionHistory } from '../../src/main/services/session-history'
import { createSessionIndex } from '../../src/main/services/session-index'
import type { SessionService } from '../../src/main/services/session-service'
import { createSkillCatalog } from '../../src/main/services/skill-catalog'
import { createSeedWiring } from '../../src/main/services/skill-seed-wiring'
import {
  createSkillSeeder,
  SEED_MARKER,
  type SeedState
} from '../../src/main/services/skill-seeder'
import { createWorkspaceResolver } from '../../src/main/services/workspace-resolver'
import type { SeedPlanView, SeedReportView } from '../../src/shared/contracts/seed'
import type { SkillCatalogView } from '../../src/shared/contracts/skills'
import { IPC_INVOKE_CHANNELS } from '../../src/shared/ipc-channels'

/**
 * I48-7/8/9：A48 S3 返工 —— 设置页「恢复内置技能」的**完整链路**（IPC → onboarding → seeder）。
 *
 * 真实要素：真实 `resources/skills`（含 manifest.json）、真实文件系统、真实 `IpcRouter`、
 * 真实 onboarding 服务、真实 seeder（状态写到临时目录里的真 JSON 文件）。
 * 唯一不真实的是 agentDir：永远是 `os.tmpdir()` 下的临时目录 ——
 * **绝不**碰本机 `~/.pi/agent/skills`。
 */

const SEED_ROOT = join(__dirname, '..', '..', 'resources', 'skills')

let tempDir = ''
let bundledNames: string[] = []

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'pi-seed-restore-'))
  const manifest = JSON.parse(readFileSync(join(SEED_ROOT, 'manifest.json'), 'utf8')) as {
    skills: { name: string }[]
  }
  bundledNames = manifest.skills.map((skill) => skill.name)
})

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function stubSessionService(): SessionService {
  const unexpected = (): Promise<never> => Promise.reject(new Error('该会话方法不应被调用'))
  return {
    create: unexpected,
    resume: unexpected,
    fork: unexpected,
    prompt: unexpected,
    abort: unexpected,
    dispose: unexpected,
    state: unexpected,
    stats: unexpected,
    forkPoints: unexpected,
    listModels: unexpected,
    setModel: unexpected,
    setName: unexpected,
    switchAgent: unexpected,
    compact: unexpected,
    respondExtUi: unexpected,
    keys: () => [],
    workspaceOf: () => undefined,
    sessionFileOf: () => undefined,
    workspaces: () => [],
    disposeAll: () => Promise.resolve()
  }
}

interface Chain {
  router: ReturnType<typeof createRouter>
  agentDir: string
  /** 模拟「下一次启动」：index.ts 的 runSeed() 走的就是这一个调用 */
  startupSeed: () => Promise<SeedReportView>
  lock: ReturnType<typeof createMaintenanceLock>
  state: () => SeedState | undefined
}

/** 按 index.ts 的装配方式把 IPC / onboarding / seeder 串起来（每个用例一份独立临时目录） */
function makeChain(): Chain {
  const agentDir = mkdtempSync(join(tempDir, 'agent-'))
  const statePath = join(agentDir, 'seed-skills.json')
  const readState = (): SeedState | undefined => {
    try {
      return JSON.parse(readFileSync(statePath, 'utf8')) as SeedState
    } catch {
      return undefined
    }
  }
  const writeState = (next: SeedState): void => {
    writeFileSync(statePath, JSON.stringify(next, null, 2), 'utf8')
  }

  const lock = createMaintenanceLock()
  const skillCatalog = createSkillCatalog({ agentDir, seedRoot: SEED_ROOT })
  const seeder = createSkillSeeder({
    source: {
      root: SEED_ROOT,
      manifestPath: join(SEED_ROOT, 'manifest.json'),
      bundledVersion: '0.20.1'
    },
    agentDir: () => agentDir,
    readState: () => Promise.resolve(readState()),
    writeState: (next) => {
      writeState(next)
      return Promise.resolve()
    },
    lock
  })

  // 用**生产同一份接线**（index.ts 也走 createSeedWiring）：
  // 装机路径 seedSkills（尊重 tombstone）/ 恢复路径 restoreSkills（restoreAll = force）
  const wiring = createSeedWiring(seeder)
  const onboarding = createOnboardingService({
    platform: process.platform,
    env: process.env,
    locatePi: () => Promise.resolve({ state: 'missing', message: '测试不探测 pi' }),
    probeNode: () => Promise.resolve({ path: process.execPath, source: 'path' }),
    readState: () => Promise.resolve(undefined),
    writeState: () => Promise.resolve(),
    emit: () => {},
    lock,
    seedSkills: wiring.seedSkills,
    restoreSkills: wiring.restoreSkills
  })

  const deps: RouterDeps = {
    configStore: createConfigStore(),
    sessionIndex: createSessionIndex({ sessionDir: () => join(tempDir, 'nonexistent-sessions') }),
    piLocator: createPiLocator({ env: { PATH: '' } }),
    sessionService: stubSessionService(),
    fsBridge: createFsBridge({ showOpenDialog: () => Promise.reject(new Error('不应弹目录')) }),
    sessionHistory: createSessionHistory({
      sessionRoot: () => join(tempDir, 'nonexistent-sessions')
    }),
    modelConfigStore: createModelConfigStore({ agentDir: join(agentDir, 'nonexistent-pi-agent') }),
    agentCatalog: createAgentCatalog({}),
    skillCatalog,
    artifacts: createArtifactsService({
      resolver: createWorkspaceResolver({
        liveCwd: () => undefined,
        liveCwds: () => [],
        sessionRoot: () => join(tempDir, 'nonexistent-sessions')
      }),
      openPath: () => Promise.resolve(''),
      audit: createAuditLog({ sink: () => {} })
    }),
    sessionDelete: { remove: () => Promise.reject(new Error('不应删除')) },
    onboarding,
    skillSeeder: seeder
  }

  return {
    router: createRouter(deps),
    agentDir,
    startupSeed: () => seeder.run(),
    lock,
    state: readState
  }
}

function skillDir(agentDir: string, name: string): string {
  return join(agentDir, 'skills', name)
}

function mkdirSkill(agentDir: string, name: string, text: string): void {
  mkdirSync(skillDir(agentDir, name), { recursive: true })
  writeFileSync(join(skillDir(agentDir, name), 'SKILL.md'), text, 'utf8')
}

async function dispatchSeedReport(
  router: ReturnType<typeof createRouter>
): Promise<SeedReportView> {
  const result = await router.dispatch(IPC_INVOKE_CHANNELS.onboardingReseed, {})
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.error.message)
  return result.data as SeedReportView
}

describe('I48-7：设置页「恢复内置技能」走真实 IPC 链路（删 → reseed → 复活）', () => {
  it('删除内置技能后再点按钮，技能真的回来（不是「新增 0 个」的假成功）', async () => {
    const chain = makeChain()
    const name = bundledNames[0] as string
    const other = bundledNames[1] as string

    const first = await chain.startupSeed()
    expect(first.seeded).toContain(name)
    expect(existsSync(join(skillDir(chain.agentDir, name), SEED_MARKER))).toBe(true)

    // 用户删掉它：下一轮启动会打 tombstone（尊重删除）
    rmSync(skillDir(chain.agentDir, name), { recursive: true, force: true })
    const afterDelete = await chain.startupSeed()
    expect(afterDelete.suppressed).toContain(name)
    expect(existsSync(skillDir(chain.agentDir, name))).toBe(false)

    // 设置页点「恢复内置技能」：走 onboarding:reseed → onboarding.reseed → restoreAll
    const report = await dispatchSeedReport(chain.router)
    expect(report.status).toBe('applied')
    expect(report.seeded).toContain(name)
    expect(existsSync(join(skillDir(chain.agentDir, name), 'SKILL.md'))).toBe(true)
    expect(existsSync(join(skillDir(chain.agentDir, name), SEED_MARKER))).toBe(true)

    // 状态与计划都如实反映「已经回来了」
    const planResult = await chain.router.dispatch(IPC_INVOKE_CHANNELS.skillsSeedPlan, {})
    expect(planResult.ok).toBe(true)
    if (!planResult.ok) return
    const plan = planResult.data as SeedPlanView
    expect(plan.tombstones).not.toContain(name)
    expect(plan.items.find((item) => item.name === name)?.action).toBe('noop')

    const listResult = await chain.router.dispatch(IPC_INVOKE_CHANNELS.skillsList, {})
    expect(listResult.ok).toBe(true)
    if (!listResult.ok) return
    const list = listResult.data as SkillCatalogView
    expect(list.skills.find((skill) => skill.name === name)?.origin).toBe('bundled')
    expect(list.skills.find((skill) => skill.name === other)?.origin).toBe('bundled')
  })

  it('维护锁被别的作业占着 → status:busy（不得显示成「已恢复 0 个」），且没动磁盘', async () => {
    const chain = makeChain()
    const name = bundledNames[0] as string
    await chain.startupSeed()
    rmSync(skillDir(chain.agentDir, name), { recursive: true, force: true })
    await chain.startupSeed()

    expect(chain.lock.tryAcquire('pi-update', 'update-1')).toBe(true)
    const report = await dispatchSeedReport(chain.router)
    expect(report.status).toBe('busy')
    expect(report.seeded).toEqual([])
    expect(report.message).toContain('pi-update')
    expect(existsSync(skillDir(chain.agentDir, name))).toBe(false)
    chain.lock.release('update-1')

    // 锁释放后重试：真的恢复
    const retry = await dispatchSeedReport(chain.router)
    expect(retry.status).toBe('applied')
    expect(retry.seeded).toContain(name)
  })
})

describe('I48-8：恢复 ≠ 强制覆盖（用户改过的内容在 reseed 之后仍保持原样）', () => {
  it('reseed 后用户版本原样保留，只报告「跳过」', async () => {
    const chain = makeChain()
    const name = bundledNames[0] as string
    await chain.startupSeed()

    const userText = '---\nname: ' + name + '\ndescription: 我改过的版本\n---\n\n用户正文\n'
    writeFileSync(join(skillDir(chain.agentDir, name), 'SKILL.md'), userText, 'utf8')

    const report = await dispatchSeedReport(chain.router)
    expect(report.status).toBe('applied')
    expect(report.skippedUserModified).toContain(name)
    expect(report.seeded).not.toContain(name)
    expect(readFileSync(join(skillDir(chain.agentDir, name), 'SKILL.md'), 'utf8')).toBe(userText)
  })

  it('用户自建的同名目录不会被 reseed 覆盖，也不被认成 bundled', async () => {
    const chain = makeChain()
    const name = bundledNames[0] as string
    const userText = '---\nname: ' + name + '\ndescription: 我自己写的\n---\n\n自建正文\n'
    mkdirSkill(chain.agentDir, name, userText)

    const report = await dispatchSeedReport(chain.router)
    expect(report.skippedUserOwned).toContain(name)
    expect(readFileSync(join(skillDir(chain.agentDir, name), 'SKILL.md'), 'utf8')).toBe(userText)
    expect(existsSync(join(skillDir(chain.agentDir, name), SEED_MARKER))).toBe(false)

    const listResult = await chain.router.dispatch(IPC_INVOKE_CHANNELS.skillsList, {})
    expect(listResult.ok).toBe(true)
    if (!listResult.ok) return
    const list = listResult.data as SkillCatalogView
    expect(list.skills.find((skill) => skill.name === name)?.origin).toBe('user')
  })
})

describe('I48-9：崩溃窗口恢复（真实目录 + 真实 rename）', () => {
  it('old 备份存在 + 目标缺失 → 下一次启动挪回原位，且不打 tombstone', async () => {
    const chain = makeChain()
    const name = bundledNames[0] as string
    await chain.startupSeed()
    const beforeText = readFileSync(join(skillDir(chain.agentDir, name), 'SKILL.md'), 'utf8')

    const backup = join(chain.agentDir, 'skills', '.pi-desktop-old-' + name + '-deadbeef')
    renameSync(skillDir(chain.agentDir, name), backup)

    const report = await chain.startupSeed()
    expect(report.recovered).toContain(name)
    expect(report.suppressed).not.toContain(name)
    expect(existsSync(backup)).toBe(false)
    expect(readFileSync(join(skillDir(chain.agentDir, name), 'SKILL.md'), 'utf8')).toBe(beforeText)

    const key = Object.keys(chain.state()?.buckets ?? {})[0] ?? ''
    expect(chain.state()?.buckets[key]?.tombstones ?? []).not.toContain(name)
  })

  it('catalog 不把 `.pi-desktop-*` 备份扫成技能（旧版本不会多出一个同名技能）', async () => {
    const chain = makeChain()
    const name = bundledNames[0] as string
    await chain.startupSeed()

    // 备份里放一份「旧版本」的 SKILL.md（frontmatter 里是同一个技能名）：
    // 它绝不能出现在 skills:list 里，否则同一个技能会出现两个版本
    const backup = join(chain.agentDir, 'skills', '.pi-desktop-old-' + name + '-cafe0001')
    mkdirSync(backup, { recursive: true })
    writeFileSync(
      join(backup, 'SKILL.md'),
      '---\nname: ' + name + '\ndescription: 旧版本\n---\n\n备份正文\n',
      'utf8'
    )
    expect(existsSync(join(backup, 'SKILL.md'))).toBe(true)

    const listResult = await chain.router.dispatch(IPC_INVOKE_CHANNELS.skillsList, {})
    expect(listResult.ok).toBe(true)
    if (!listResult.ok) return
    const list = listResult.data as SkillCatalogView
    expect(list.skills.filter((skill) => skill.name === name)).toHaveLength(1)
    expect(list.skills.find((skill) => skill.name === name)?.file).not.toContain('.pi-desktop-')
  })
})
