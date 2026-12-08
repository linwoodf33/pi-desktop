/**
 * 维护作业锁（A48 S1）：三种「会替换 / 新增可执行文件或全局技能目录」的作业的**唯一互斥真源**。
 *
 * 为什么需要一个独立模块，而不是让三个服务互相问 `isRunning()`：
 * - `pi update` 替换的是磁盘上的 pi 本体；
 * - `pi install <pkg>` 往 pi 的受管目录写第三方包（可能改写同名目录）；
 * - A48 的引导安装（`npm i -g` / 私有 Node）连 node 都会换掉。
 *
 * 三者两两相交，两两写 `a.isRunning() || b.isRunning()` 会变成 3 个服务 × 2 处判断，
 * 漏一处就是「更新时能装插件」或者「装插件时点了引导安装」。锁只有一份状态，
 * 谁想动这条链就先 `tryAcquire`。
 *
 * 语义刻意与 A34 的 `busy` 对齐：
 * - **不排队**：排队只会让用户点两下就装两遍，第二次点击应该立刻得到「忙」；
 * - **进程内**：主进程已有 `requestSingleInstanceLock`（`index.ts` 末尾），进程内即全局；
 * - **只有 jobId 的持有者能释放**：迟到的 `release` 不能把别人的锁放掉。
 *
 * 本模块零依赖、零 I/O、不认识任何业务概念（不知道 pi 是什么），因此可以单测遍历
 * 所有 (持有者, 竞争者) 组合。
 */

export type MaintenanceKind = 'pi-update' | 'pkg-install' | 'onboarding'

export interface MaintenanceHolder {
  kind: MaintenanceKind
  jobId: string
}

export interface MaintenanceLock {
  /**
   * 尝试独占。
   *
   * - 空闲 → 拿到，返回 `true`；
   * - 已被**同一个 jobId** 持有 → 幂等，返回 `true`（避免重入自锁）；
   * - 已被其它 jobId（无论 kind）持有 → `false`，调用方应立刻返回「忙」。
   */
  tryAcquire(kind: MaintenanceKind, jobId: string): boolean
  /** 释放；只对当前持有者的 jobId 生效（迟到的释放是 no-op） */
  release(jobId: string): void
  /** 当前持有者（副本；调用方拿不到内部状态） */
  holder(): MaintenanceHolder | undefined
  isBusy(): boolean
}

export function createMaintenanceLock(): MaintenanceLock {
  let current: MaintenanceHolder | undefined

  return {
    tryAcquire(kind, jobId) {
      if (current === undefined) {
        current = { kind, jobId }
        return true
      }
      // 同一个作业重复获取视为成功：服务内部「先占位、后拿锁」的写法不该自杀
      return current.jobId === jobId
    },
    release(jobId) {
      if (current !== undefined && current.jobId === jobId) current = undefined
    },
    holder() {
      return current === undefined ? undefined : { kind: current.kind, jobId: current.jobId }
    },
    isBusy() {
      return current !== undefined
    }
  }
}
