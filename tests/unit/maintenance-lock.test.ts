import { describe, expect, it } from 'vitest'

import { createMaintenanceLock } from '../../src/main/services/maintenance-lock'
import type { MaintenanceKind } from '../../src/main/services/maintenance-lock'
import { createPiPackageInstaller } from '../../src/main/services/pi-package-installer'
import { createPiUpdateService } from '../../src/main/services/pi-update'

/**
 * 维护锁（A48，U48-20）。
 *
 * 锁是「三方互斥」的唯一真源，所以这里穷举 (持有者 kind, 竞争者 kind) 的全部 9 种组合，
 * 而不是只测一条路径：漏掉任意一对的结果就是「更新时能装插件」。
 */

const KINDS: readonly MaintenanceKind[] = ['pi-update', 'pkg-install', 'onboarding']

describe('maintenance-lock（U48-20）', () => {
  it('空闲时可获取，holder 与 isBusy 如实反映持有者', () => {
    const lock = createMaintenanceLock()
    expect(lock.isBusy()).toBe(false)
    expect(lock.holder()).toBeUndefined()

    expect(lock.tryAcquire('pi-update', 'job-1')).toBe(true)
    expect(lock.isBusy()).toBe(true)
    expect(lock.holder()).toEqual({ kind: 'pi-update', jobId: 'job-1' })
  })

  it('任意 kind 持有 → 其它 kind（含同类不同 jobId）一律拿不到', () => {
    for (const holderKind of KINDS) {
      for (const competitorKind of KINDS) {
        const lock = createMaintenanceLock()
        expect(lock.tryAcquire(holderKind, 'job-holder')).toBe(true)
        expect(lock.tryAcquire(competitorKind, 'job-other')).toBe(false)
        // 失败不能改变持有者（半途换人比拒绝更糟）
        expect(lock.holder()).toEqual({ kind: holderKind, jobId: 'job-holder' })
      }
    }
  })

  it('release 之后任何 kind 都能获取（不排队，谁先来谁拿）', () => {
    for (const holderKind of KINDS) {
      for (const nextKind of KINDS) {
        const lock = createMaintenanceLock()
        lock.tryAcquire(holderKind, 'job-holder')
        lock.release('job-holder')
        expect(lock.isBusy()).toBe(false)
        expect(lock.tryAcquire(nextKind, 'job-next')).toBe(true)
        expect(lock.holder()).toEqual({ kind: nextKind, jobId: 'job-next' })
      }
    }
  })

  it('同一个 jobId 重复获取是幂等的（服务内部先占位、后拿锁不该自杀）', () => {
    const lock = createMaintenanceLock()
    expect(lock.tryAcquire('onboarding', 'job-1')).toBe(true)
    expect(lock.tryAcquire('onboarding', 'job-1')).toBe(true)
    expect(lock.holder()).toEqual({ kind: 'onboarding', jobId: 'job-1' })
  })

  it('非持有者的 release 是 no-op（迟到的释放不能把别人的锁放掉）', () => {
    const lock = createMaintenanceLock()
    lock.tryAcquire('pkg-install', 'job-a')
    lock.release('job-b')
    expect(lock.isBusy()).toBe(true)
    expect(lock.holder()?.jobId).toBe('job-a')

    // 重复释放同一个人也安全（幂等）
    lock.release('job-a')
    lock.release('job-a')
    expect(lock.isBusy()).toBe(false)
  })

  it('holder() 返回副本：调用方改不动内部状态', () => {
    const lock = createMaintenanceLock()
    lock.tryAcquire('pi-update', 'job-1')
    const holder = lock.holder()
    if (holder === undefined) throw new Error('应持有锁')
    holder.jobId = 'tampered'
    holder.kind = 'onboarding'
    expect(lock.holder()).toEqual({ kind: 'pi-update', jobId: 'job-1' })
  })
})

describe('维护锁在三个服务里的接线（A48 S1）', () => {
  const SPEC = {
    command: 'C:\\fake\\pi.exe',
    prefixArgs: [] as string[],
    displayPath: 'C:\\fake\\pi.exe',
    launchKind: 'direct' as const
  }

  it('pi update：锁被别的作业占着 → busy，且零 spawn', async () => {
    const lock = createMaintenanceLock()
    expect(lock.tryAcquire('pkg-install', 'pkg-1')).toBe(true)

    const spawned: unknown[] = []
    const service = createPiUpdateService({
      locatePi: () => Promise.resolve({ command: SPEC.command, version: '1.0.0' }),
      launchPi: () => Promise.resolve(SPEC),
      activeSessionKeys: () => [],
      disposeAllSessions: () => Promise.resolve(),
      emit: () => undefined,
      spawnPi: (_spec, argv) => {
        spawned.push(argv)
        throw new Error('锁被占时不该 spawn')
      },
      lock
    })

    const outcome = await service.apply({})
    expect(outcome.accepted).toBe(false)
    if (outcome.accepted) return
    expect(outcome.reason).toBe('busy')
    expect(spawned).toEqual([])
    // 失败不能把别人的锁放掉
    expect(lock.holder()).toEqual({ kind: 'pkg-install', jobId: 'pkg-1' })
  })

  it('pi update：拿不到锁之后 isRunning 必须回到 false（否则会把整机永久锁死）', async () => {
    const lock = createMaintenanceLock()
    lock.tryAcquire('onboarding', 'ob-1')
    const service = createPiUpdateService({
      locatePi: () => Promise.resolve(undefined),
      launchPi: () => Promise.resolve(SPEC),
      activeSessionKeys: () => [],
      disposeAllSessions: () => Promise.resolve(),
      emit: () => undefined,
      lock
    })
    await service.apply({})
    expect(service.isRunning()).toBe(false)
  })

  it('pi install：锁被更新占着 → reason 仍是 updating（A37 的 UI 文案不变）', async () => {
    const lock = createMaintenanceLock()
    lock.tryAcquire('pi-update', 'update-1')

    const service = createPiPackageInstaller({
      locatePi: () => Promise.resolve({ command: SPEC.command, version: '1.0.0' }),
      launchPi: () => Promise.resolve(SPEC),
      agentDir: () => 'C:\\agent',
      emit: () => undefined,
      lock
    })

    const outcome = await service.install('npm:some-pkg')
    expect(outcome.accepted).toBe(false)
    if (outcome.accepted) return
    expect(outcome.reason).toBe('updating')
    expect(service.isRunning()).toBe(false)
    expect(lock.holder()).toEqual({ kind: 'pi-update', jobId: 'update-1' })
  })

  it('pi install：锁被引导安装占着 → reason busy', async () => {
    const lock = createMaintenanceLock()
    lock.tryAcquire('onboarding', 'ob-1')

    const service = createPiPackageInstaller({
      locatePi: () => Promise.resolve({ command: SPEC.command, version: '1.0.0' }),
      launchPi: () => Promise.resolve(SPEC),
      agentDir: () => 'C:\\agent',
      emit: () => undefined,
      lock
    })

    const outcome = await service.install('npm:some-pkg')
    expect(outcome.accepted).toBe(false)
    if (outcome.accepted) return
    expect(outcome.reason).toBe('busy')
  })

  it('pi update 正常跑完会释放锁（下一个作业能拿到）', async () => {
    const lock = createMaintenanceLock()
    const service = createPiUpdateService({
      // 定位不到 pi → 在拿锁之后立刻以 not-located 结束，正好用来断言「结束即释放」
      locatePi: () => Promise.resolve(undefined),
      launchPi: () => Promise.resolve(undefined),
      activeSessionKeys: () => [],
      disposeAllSessions: () => Promise.resolve(),
      emit: () => undefined,
      lock
    })

    const outcome = await service.apply({})
    expect(outcome.accepted).toBe(false)
    expect(lock.isBusy()).toBe(false)
    expect(lock.tryAcquire('onboarding', 'ob-2')).toBe(true)
  })
})
