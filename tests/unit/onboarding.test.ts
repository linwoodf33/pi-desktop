import { describe, expect, it } from 'vitest'

import {
  deriveOnboardingState,
  nextOnboardingState,
  toOnboardingLogEvent
} from '../../src/main/services/onboarding'
import type { NodeFact, OnboardingDeps } from '../../src/main/services/onboarding'
import {
  ONBOARDING_CHECK_EVENTS,
  createNodeProbe,
  createOnboardingService
} from '../../src/main/services/onboarding'
import type { OnboardingCheckEventTag, OnboardingFacts } from '../../src/main/services/onboarding'
import type { JobChild, JobExitInfo, JobSpec } from '../../src/main/services/job-runner'
import {
  describeActiveMaintenance,
  type MaintenanceParticipant
} from '../../src/main/services/maintenance-activity'
import {
  createMaintenanceLock,
  type MaintenanceLock
} from '../../src/main/services/maintenance-lock'
import { PINNED_PI_PACKAGE } from '../../src/main/services/pi-installer'
import { ONBOARDING_STATES, onboardingEventSchema } from '../../src/shared/contracts/onboarding'
import type {
  OnboardingEvent,
  OnboardingStateFile,
  OnboardingStateName
} from '../../src/shared/contracts/onboarding'
import type { PiSelfCheckStatus } from '../../src/shared/contracts/types'

/**
 * 首次使用引导（A48 S1，只读）。
 *
 * 覆盖：U48-1（状态机穷举）/ U48-2（ready 且零 spawn）/ U48-7（超时→failed 的判定层）/
 * U48-10（日志清洗）/ 以及「state() 是现算的、不写盘、失败不吓人」这几条只读约束。
 *
 * 全部注入依赖：`locatePi` / `probeNode` / `readState` 都是假实现，零真实文件系统、
 * 零真实子进程 —— 这也是「只读」这件事在测试里的证明方式（没有任何安装依赖可注入）。
 */

/* ------------------------------------------------------------------ *
 * 状态机穷举表（U48-1）
 * ------------------------------------------------------------------ */

/** 唯一合法的 6×6 迁移；表里没有的格子 = 非法转移 = 保持原态 */
const LEGAL: Record<
  Extract<
    OnboardingStateName,
    'unknown' | 'checking' | 'ready' | 'missingPi' | 'missingNode' | 'failed'
  >,
  Partial<Record<OnboardingCheckEventTag, OnboardingStateName>>
> = {
  unknown: { 'check-start': 'checking' },
  checking: {
    'check-ok': 'ready',
    'check-missing-pi': 'missingPi',
    'check-missing-node': 'missingNode',
    'check-failed': 'failed',
    'check-unknown': 'unknown'
  },
  ready: { 'check-start': 'checking' },
  missingPi: { 'check-start': 'checking' },
  missingNode: { 'check-start': 'checking' },
  failed: { 'check-start': 'checking' }
}

const S1_STATES = Object.keys(LEGAL) as (keyof typeof LEGAL)[]

describe('onboarding 状态机（U48-1）', () => {
  it('6 个态 × 6 个事件：只有表里列出的边会改变状态，其余一律保持原态', () => {
    let checked = 0
    for (const state of S1_STATES) {
      for (const event of ONBOARDING_CHECK_EVENTS) {
        const row = LEGAL[state]
        const expected = row[event] ?? state
        expect(nextOnboardingState(state, event)).toBe(expected)
        checked += 1
      }
    }
    // 6 × 6 = 36：少一个组合就说明有人偷偷改了事件列表
    expect(checked).toBe(36)
  })

  it('`failed` 没有任何边直接进 installing（不做自动重装）', () => {
    expect(nextOnboardingState('failed', 'install-start')).toBe('failed')
    // 只允许「重新检测」
    expect(nextOnboardingState('failed', 'check-start')).toBe('checking')
  })

  it('S1 不会迁移到 installing / verifying / seeding（没有安装入口）', () => {
    for (const state of S1_STATES) {
      for (const event of ONBOARDING_CHECK_EVENTS) {
        expect(['installing', 'verifying', 'seeding']).not.toContain(
          nextOnboardingState(state, event)
        )
      }
    }
  })

  it('U48-7（判定层）：作业超时被归成 failed，且只能靠重新检测离开 failed', () => {
    // S2 的作业把「超时」折成 install-failed；这里锁住判定层的结果，
    // 真实进程被杀由 job-runner 的既有单测覆盖（onboarding S1 没有作业可跑）
    expect(nextOnboardingState('installing', 'install-failed')).toBe('failed')
    expect(nextOnboardingState('failed', 'install-start')).toBe('failed')
  })

  it('U48-6（判定层）：取消后按当前事实回到 missingPi / missingNode', () => {
    const withNode: OnboardingFacts = { pi: 'missing', nodeFound: true }
    const withoutNode: OnboardingFacts = { pi: 'missing', nodeFound: false }
    expect(nextOnboardingState('installing', 'install-canceled', withNode)).toBe('missingPi')
    expect(nextOnboardingState('installing', 'install-canceled', withoutNode)).toBe('missingNode')
    // 没给事实时保守留在原地（调用方随后会补一次 state()）
    expect(nextOnboardingState('installing', 'install-canceled')).toBe('installing')
  })

  it('事实 → 状态：ok/missing±node/failed/unknown', () => {
    expect(deriveOnboardingState({ pi: 'ok', nodeFound: false })).toBe('ready')
    expect(deriveOnboardingState({ pi: 'missing', nodeFound: true })).toBe('missingPi')
    expect(deriveOnboardingState({ pi: 'missing', nodeFound: false })).toBe('missingNode')
    expect(deriveOnboardingState({ pi: 'failed', nodeFound: true })).toBe('failed')
    expect(deriveOnboardingState({ pi: 'unknown', nodeFound: true })).toBe('unknown')
  })

  it('9 个状态名都在契约枚举里（避免实现与 IPC 契约漂移）', () => {
    expect([...ONBOARDING_STATES]).toHaveLength(9)
  })
})

/* ------------------------------------------------------------------ *
 * 服务组装：真实 service + 假依赖（零 I/O、零 spawn）
 * ------------------------------------------------------------------ */

interface HarnessOptions {
  /** `locatePi()` 的返回；`'throw'` 模拟自检自己抛错 */
  pi?: PiSelfCheckStatus | 'throw'
  /** node 探测结果；省略 = 没有 node */
  node?: NodeFact
  /** `<userData>/onboarding.json` 的内容 */
  stateFile?: OnboardingStateFile
}

function createHarness(options: HarnessOptions = {}) {
  /** 关键依赖的调用顺序：用来证明 state() 只做「读」 */
  const calls: string[] = []
  const events: unknown[] = []
  const writes: OnboardingStateFile[] = []

  const deps: OnboardingDeps = {
    platform: 'win32',
    env: {},
    locatePi: () => {
      calls.push('locatePi')
      if (options.pi === 'throw') return Promise.reject(new Error('locate boom'))
      return Promise.resolve(
        options.pi ?? { state: 'ok', version: '1.6.0', path: 'C:\\pi\\pi.cmd' }
      )
    },
    probeNode: () => {
      calls.push('probeNode')
      return Promise.resolve(options.node)
    },
    readState: () => {
      calls.push('readState')
      return Promise.resolve(options.stateFile)
    },
    writeState: (next) => {
      writes.push(next)
      return Promise.resolve()
    },
    emit: (event) => {
      events.push(event)
    }
  }

  return { service: createOnboardingService(deps), calls, events, writes }
}

describe('onboarding.state()（只读视图）', () => {
  it('U48-2：(i) 有 node 有 pi → ready，canAutoInstall=false，且只读不写盘、不发事件', async () => {
    const harness = createHarness({
      pi: { state: 'ok', version: '1.6.0', path: 'C:\\pi\\pi.cmd' },
      node: { path: 'C:\\Program Files\\nodejs\\node.exe' }
    })

    const view = await harness.service.state()

    expect(view.state).toBe('ready')
    expect(view.pi.version).toBe('1.6.0')
    expect(view.node).toEqual({
      found: true,
      path: 'C:\\Program Files\\nodejs\\node.exe',
      source: 'path'
    })
    // S1 没有任何安装能力：能力位恒 false，UI 只能给手动说明
    expect(view.canAutoInstall).toBe(false)
    expect(view.canInstallNode).toBe(false)
    // 播种是 S3：本期是稳定的零形态，UI 不用判 undefined
    expect(view.skills).toEqual({
      seeded: 0,
      updated: 0,
      skippedByConflict: 0,
      suppressed: 0,
      conflictNames: []
    })
    // 只读的证明：只调了三个「读」依赖，没有写盘、没有事件
    expect(harness.calls).toEqual(['locatePi', 'probeNode', 'readState'])
    expect(harness.writes).toEqual([])
    expect(harness.events).toEqual([])
    // 没有作业入口 → 永远不忙（assertNoMaintenance 依赖这一点）
    expect(harness.service.isRunning()).toBe(false)
    expect(harness.service.activeJobId()).toBeUndefined()
  })

  it('手动安装说明由主进程给（包名是同一份 pin，不由 renderer 拼）', async () => {
    const { service } = createHarness({ pi: { state: 'missing' }, node: { path: 'C:\\node.exe' } })
    const view = await service.state()
    expect(view.manual.piPackage).toBe(PINNED_PI_PACKAGE)
    expect(view.manual.piCommand).toBe(`npm i -g --ignore-scripts ${PINNED_PI_PACKAGE}`)
    expect(view.manual.nodeUrl).toContain('nodejs.org')
  })

  it('(ii) 有 node 无 pi → missingPi', async () => {
    const { service } = createHarness({ pi: { state: 'missing' }, node: { path: 'C:\\node.exe' } })
    const view = await service.state()
    expect(view.state).toBe('missingPi')
    expect(view.node.found).toBe(true)
  })

  it('(iii) 无 node 无 pi → missingNode（node.found=false 且不带 path）', async () => {
    const { service } = createHarness({ pi: { state: 'missing' } })
    const view = await service.state()
    expect(view.state).toBe('missingNode')
    expect(view.node).toEqual({ found: false })
  })

  it('pi 存在但跑不起来 → failed（保留 pi 的 message 供 UI 展示）', async () => {
    const { service } = createHarness({
      pi: { state: 'failed', message: 'pi 退出码 1' },
      node: { path: 'C:\\node.exe' }
    })
    const view = await service.state()
    expect(view.state).toBe('failed')
    expect(view.pi.message).toBe('pi 退出码 1')
  })

  it('自检抛错 → unknown（探测故障不等于装坏了）', async () => {
    const { service } = createHarness({ pi: 'throw', node: { path: 'C:\\node.exe' } })
    const view = await service.state()
    expect(view.state).toBe('unknown')
    expect(view.pi.state).toBe('unknown')
    expect(view.pi.message).toContain('locate boom')
  })

  it('node 探测抛错 → 当作没有 node，不把整个视图打崩', async () => {
    const deps: OnboardingDeps = {
      platform: 'win32',
      env: {},
      locatePi: () => Promise.resolve({ state: 'missing' }),
      probeNode: () => Promise.reject(new Error('probe boom')),
      readState: () => Promise.resolve(undefined)
    }
    const view = await createOnboardingService(deps).state()
    expect(view.state).toBe('missingNode')
    expect(view.node.found).toBe(false)
  })

  it('dismissed 来自落盘的一次性事实（当前态永远现算，不落盘）', async () => {
    const dismissed = createHarness({
      pi: { state: 'missing' },
      node: { path: 'C:\\node.exe' },
      stateFile: { dismissedAt: '2026-01-01T00:00:00.000Z' }
    })
    expect((await dismissed.service.state()).dismissed).toBe(true)

    const fresh = createHarness({ pi: { state: 'missing' }, node: { path: 'C:\\node.exe' } })
    expect((await fresh.service.state()).dismissed).toBe(false)
  })

  it('落盘文件读不出来时不影响状态（损坏的 json 只是「从未记录」）', async () => {
    const deps: OnboardingDeps = {
      platform: 'win32',
      env: {},
      locatePi: () => Promise.resolve({ state: 'ok', version: '1.0.0' }),
      probeNode: () => Promise.resolve(undefined),
      readState: () => Promise.reject(new Error('EACCES'))
    }
    const view = await createOnboardingService(deps).state()
    expect(view.state).toBe('ready')
    expect(view.dismissed).toBe(false)
  })
})

describe('默认 node 探测（createNodeProbe）', () => {
  it('只查文件、不 spawn：命中即返回 path，未命中返回 undefined', async () => {
    const probe = createNodeProbe({
      platform: 'win32',
      env: { PATH: 'C:\\tools' },
      fileExists: (path) => path === 'C:\\tools\\node.exe',
      listDir: () => []
    })
    expect(await probe()).toEqual({ path: 'C:\\tools\\node.exe', source: 'path' })

    const missing = createNodeProbe({
      platform: 'win32',
      env: { PATH: 'C:\\tools' },
      fileExists: () => false,
      listDir: () => []
    })
    expect(await missing()).toBeUndefined()
  })
})

describe('日志清洗（U48-10）', () => {
  it('推送前已 stripAnsi + 脱敏 + 截断，且形态通过契约校验', () => {
    const ansi = '\u001b[32madded 1 package\u001b[39m'
    expect(toOnboardingLogEvent('job-1', ansi)).toEqual({
      jobId: 'job-1',
      phase: 'log',
      line: 'added 1 package'
    })

    const secret = 'npm notice token=abcdef123456'
    const event = toOnboardingLogEvent('job-1', secret)
    expect(event).toEqual({ jobId: 'job-1', phase: 'log', line: '[redacted]' })

    // 超长行截断（IPC 里塞超长行没有意义）
    const long = toOnboardingLogEvent('job-1', 'x'.repeat(5_000))
    if (long.phase !== 'log') throw new Error('应是 log 事件')
    expect(long.line.length).toBeLessThanOrEqual(2_001)

    // 事件形态必须能被 IPC 契约校验（含 progress / started 等其它相位）
    expect(onboardingEventSchema.safeParse(event).success).toBe(true)
    expect(
      onboardingEventSchema.safeParse({
        jobId: 'job-1',
        phase: 'progress',
        step: 'pi',
        receivedBytes: 10,
        totalBytes: 100
      }).success
    ).toBe(true)
    expect(onboardingEventSchema.safeParse({ jobId: 'job-1', phase: 'nope' }).success).toBe(false)
  })
})

/* ------------------------------------------------------------------ *
 * S2 安装链路（U48-3 / U48-5 / U48-6 / U48-8）
 * ------------------------------------------------------------------ */

/** ESC / 换行都用码点构造：测试源码里不写反斜杠转义，避免被工具链二次转义 */
const ESC = String.fromCharCode(27)
const NL = String.fromCharCode(10)

interface FakeChild extends JobChild {
  stdout(text: string): void
  exit(code: number | null): void
  readonly signals: string[]
}

function createFakeChild(): FakeChild {
  const out: ((chunk: string) => void)[] = []
  const exits: ((info: JobExitInfo) => void)[] = []
  const signals: string[] = []
  let done = false
  return {
    pid: 4321,
    signals,
    onStdout: (listener) => {
      out.push(listener)
    },
    onStderr: () => {},
    onError: () => {},
    onExit: (listener) => {
      exits.push(listener)
    },
    kill: (signal) => {
      signals.push(signal)
    },
    stdout: (text) => {
      for (const listener of out) listener(text)
    },
    exit: (code) => {
      if (done) return
      done = true
      for (const listener of exits) listener({ code, signal: null })
    }
  }
}

/** 让出若干微任务：start() 在 spawn 之前有几段即时 resolve 的 await */
async function flush(times = 20): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve()
  }
}

interface InstallHarnessOptions {
  /** `locatePi()` 的结果序列（用尽后一直重复最后一个） */
  locate?: PiSelfCheckStatus[]
  /** node 探测结果；`null` = 没有 node */
  node?: NodeFact | null
  /** npm 定位结果；`null` = 找不到 npm */
  npm?: string | null
  /** `npm config get prefix` 的结果 */
  prefix?: string
  lock?: MaintenanceLock
  stateFile?: OnboardingStateFile
}

function createInstallHarness(options: InstallHarnessOptions = {}) {
  const specs: JobSpec[] = []
  const children: FakeChild[] = []
  const killed: number[] = []
  const events: OnboardingEvent[] = []
  const writes: OnboardingStateFile[] = []
  const locateSeq: PiSelfCheckStatus[] = options.locate ?? [{ state: 'missing' }]
  let locateCalls = 0

  const deps: OnboardingDeps = {
    platform: 'linux',
    env: {},
    locatePi: () => {
      const status = locateSeq[Math.min(locateCalls, locateSeq.length - 1)] ?? { state: 'missing' }
      locateCalls += 1
      return Promise.resolve(status)
    },
    probeNode: () =>
      Promise.resolve(
        options.node === null
          ? undefined
          : (options.node ?? { path: '/usr/local/bin/node', source: 'path' })
      ),
    resolveNpm: () =>
      Promise.resolve(options.npm === null ? undefined : (options.npm ?? '/usr/local/bin/npm')),
    readNpmPrefix: () => Promise.resolve(options.prefix),
    readState: () => Promise.resolve(options.stateFile),
    writeState: (next) => {
      writes.push(next)
      return Promise.resolve()
    },
    emit: (event) => {
      events.push(event)
    },
    ...(options.lock === undefined ? {} : { lock: options.lock }),
    // 只替换子进程：argv 构造 / 作业框架 / 状态机全部走真实现
    spawnImpl: (spec) => {
      specs.push(spec)
      const child = createFakeChild()
      children.push(child)
      return child
    },
    killTree: (pid) => {
      killed.push(pid)
    }
  }

  return { service: createOnboardingService(deps), specs, children, killed, events, writes }
}

describe('onboarding.start({kind:"pi"})（U48-3 / U48-5 / U48-6 / U48-8）', () => {
  it('U48-3：(ii) 有 node 无 pi → 只起一个 npm 作业，argv 是数组且带 pin，装完复检为 ready', async () => {
    const harness = createInstallHarness({
      locate: [{ state: 'missing' }, { state: 'ok', version: '1.7.0', path: '/usr/local/bin/pi' }]
    })

    const running = harness.service.start({ kind: 'pi' })
    await flush()

    expect(harness.specs).toHaveLength(1)
    const spec = harness.specs[0]
    if (spec === undefined) throw new Error('应已 spawn')
    expect(spec.command).toBe('/usr/local/bin/npm')
    expect(spec.args).toEqual(['i', '-g', '--ignore-scripts', PINNED_PI_PACKAGE])
    // 数组形态 + 没有 commandLine：零 shell 解析面（真正的回归锁在 pi-install-argv）
    expect(spec.commandLine).toBeUndefined()

    // 进程输出带 ANSI + token：事件里必须是清洗后的文本
    harness.children[0]?.stdout(`${ESC}[32madded 1 package${ESC}[0m${NL}token=abcdef123456${NL}`)
    harness.children[0]?.exit(0)

    const result = await running
    expect(result.accepted).toBe(true)
    expect(result.state).toBe('ready')
    // 装成功才记 installedByUs（一次性事实，不是当前态）
    expect(harness.writes).toEqual([{ installedByUs: true }])

    const logs = harness.events.flatMap((event) => (event.phase === 'log' ? [event.line] : []))
    expect(logs).toContain('added 1 package')
    expect(logs).toContain('[redacted]')
    expect(JSON.stringify(harness.events)).not.toContain(ESC)

    // 作业结束后不再忙（会话创建的门禁依赖这一点）
    expect(harness.service.isRunning()).toBe(false)
  })

  it('U48-5：并发两次 start() → 第二次 busy，spawn 计数仍为 1', async () => {
    const harness = createInstallHarness()
    const first = harness.service.start({ kind: 'pi' })
    const second = await harness.service.start({ kind: 'pi' })

    expect(second.accepted).toBe(false)
    expect(second.reason).toBe('busy')

    // 让第一个作业真正 spawn（gate 里有几段 await），再确认全流程只有一个作业
    await flush()
    expect(harness.specs).toHaveLength(1)
    harness.children[0]?.exit(1)
    await first
    expect(harness.specs).toHaveLength(1)
  })

  it('共享维护锁被别的作业占着 → busy，且文案说明在等什么', async () => {
    const lock = createMaintenanceLock()
    lock.tryAcquire('pi-update', 'other-job')
    const harness = createInstallHarness({ lock })

    const result = await harness.service.start({ kind: 'pi' })

    expect(result.accepted).toBe(false)
    expect(result.reason).toBe('busy')
    expect(result.message).toContain('更新')
    expect(harness.specs).toEqual([])
    // 没拿到锁就不能留下「忙」的残留状态
    expect(harness.service.isRunning()).toBe(false)
    expect(lock.holder()?.jobId).toBe('other-job')
  })

  it('U48-6：取消 → 进程收到 SIGTERM、状态回 missingPi、文案含「可能不完整」，且能立刻重跑', async () => {
    const harness = createInstallHarness()
    const running = harness.service.start({ kind: 'pi' })
    await flush()

    harness.service.cancel()
    expect(harness.children[0]?.signals).toContain('SIGTERM')
    // 作业框架在取消后仍以 close 事件收尾（真实进程会在这里退出）
    harness.children[0]?.exit(null)

    const result = await running
    expect(result.accepted).toBe(true)
    expect(result.state).toBe('missingPi')
    expect(result.message).toContain('可能不完整')

    const view = await harness.service.state()
    expect(view.state).toBe('missingPi')
    expect(view.canAutoInstall).toBe(true)
    expect(harness.service.isRunning()).toBe(false)

    // 取消后再点必须能正常重跑（不是「锁没放掉」）
    const again = harness.service.start({ kind: 'pi' })
    await flush()
    expect(harness.specs).toHaveLength(2)
    harness.children[1]?.exit(1)
    await again
  })

  it('U48-8：npm 非零退出 → failed + 手动兜底命令 + 清洗后的日志尾部，且不写盘', async () => {
    const harness = createInstallHarness()
    const running = harness.service.start({ kind: 'pi' })
    await flush()

    harness.children[0]?.stdout(
      `${ESC}[31mnpm ERR! network timeout${ESC}[0m${NL}token=secret-value${NL}`
    )
    harness.children[0]?.exit(1)

    const result = await running
    expect(result.accepted).toBe(true)
    expect(result.state).toBe('failed')
    expect(result.message).toContain('退出码 1')
    expect(result.manualCommand).toBe(`npm i -g --ignore-scripts ${PINNED_PI_PACKAGE}`)
    expect(result.logTail).toContain('npm ERR! network timeout')
    expect(result.logTail).not.toContain('secret-value')
    expect(result.logTail).not.toContain(ESC)
    // 失败的安装不得被记成「我们装的」
    expect(harness.writes).toEqual([])

    const failed = harness.events.filter((event) => event.phase === 'failed')
    expect(failed).toHaveLength(1)
    expect(harness.service.isRunning()).toBe(false)
  })

  it('装完仍找不到 pi → failed（路径/权限问题），不自动重试', async () => {
    const harness = createInstallHarness({
      locate: [{ state: 'missing' }],
      prefix: '/opt/npm-global'
    })
    const running = harness.service.start({ kind: 'pi' })
    await flush()
    harness.children[0]?.exit(0)

    const result = await running
    expect(result.state).toBe('failed')
    expect(result.message).toContain('仍找不到 pi')
    expect(result.manualCommand).toBeDefined()
    // 只起了一次安装作业；没有「再装一遍」
    expect(harness.specs).toHaveLength(1)
  })

  it('无 node → 拒绝安装（S4 的范围），零 spawn', async () => {
    const harness = createInstallHarness({ node: null })
    const result = await harness.service.start({ kind: 'pi' })
    expect(result.accepted).toBe(false)
    expect(result.reason).toBe('no-node')
    expect(result.state).toBe('missingNode')
    expect(harness.specs).toEqual([])
  })

  it('npm 找不到 → failed 并给出手动命令，零 spawn', async () => {
    const harness = createInstallHarness({ npm: null })
    const result = await harness.service.start({ kind: 'pi' })
    expect(result.accepted).toBe(true)
    expect(result.state).toBe('failed')
    expect(result.message).toContain('找不到 npm')
    expect(harness.specs).toEqual([])
  })
})

describe('onboarding.dismiss()', () => {
  it('只记 dismissedAt，不影响 state() 的机器事实', async () => {
    const harness = createInstallHarness({
      stateFile: { installedByUs: true },
      locate: [{ state: 'missing' }]
    })

    const before = await harness.service.state()
    expect(before.dismissed).toBe(false)
    expect(before.canAutoInstall).toBe(true)

    await harness.service.dismiss()

    expect(harness.writes).toHaveLength(1)
    const written = harness.writes[0]
    if (written === undefined) throw new Error('应写入一次')
    expect(written.installedByUs).toBe(true)
    expect(typeof written.dismissedAt).toBe('string')
    // 落盘里没有任何「当前态」字段
    expect(Object.keys(written).sort()).toEqual(['dismissedAt', 'installedByUs'])
  })

  it('没有 writeState 时明确报错（不静默假装成功）', async () => {
    const service = createOnboardingService({
      platform: 'linux',
      env: {},
      locatePi: () => Promise.resolve({ state: 'missing' }),
      probeNode: () => Promise.resolve(undefined),
      readState: () => Promise.resolve(undefined)
    })
    await expect(service.dismiss()).rejects.toThrow('未接线')
  })
})

describe('before-quit 的维护链判定（I48-5 的判定层）', () => {
  it('三种作业各自拦住退出，并给出对应文案', () => {
    const canceled: string[] = []
    const onboarding = describeActiveMaintenance([
      { kind: 'onboarding', isRunning: () => true, cancel: () => canceled.push('onboarding') }
    ])
    expect(onboarding?.title).toBe('pi 正在安装')
    onboarding?.cancel()
    expect(canceled).toEqual(['onboarding'])

    const update = describeActiveMaintenance([
      { kind: 'pi-update', isRunning: () => true, cancel: () => {} }
    ])
    expect(update?.message).toContain('更新')

    const pkg = describeActiveMaintenance([
      { kind: 'pkg-install', isRunning: () => true, cancel: () => {} }
    ])
    expect(pkg?.title).toContain('插件')
  })

  it('优先级按传入顺序（更新 → 插件 → 引导），全空闲时返回 null', () => {
    const picked = describeActiveMaintenance([
      { kind: 'pi-update', isRunning: () => true, cancel: () => {} },
      { kind: 'pkg-install', isRunning: () => true, cancel: () => {} }
    ])
    expect(picked?.kind).toBe('pi-update')

    expect(
      describeActiveMaintenance([
        { kind: 'pi-update', isRunning: () => false, cancel: () => {} },
        { kind: 'onboarding', isRunning: () => false, cancel: () => {} }
      ])
    ).toBeNull()
  })

  it('isRunning() 抛错时不拦退出（与 A34 同口径）', () => {
    const participants: MaintenanceParticipant[] = [
      {
        kind: 'onboarding',
        isRunning: () => {
          throw new Error('boom')
        },
        cancel: () => {}
      }
    ]
    expect(describeActiveMaintenance(participants)).toBeNull()
  })
})
