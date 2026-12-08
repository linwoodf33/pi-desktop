import type { MaintenanceKind } from './maintenance-lock'

/**
 * 「现在有维护作业在跑吗」的**纯判定**（A48 S2）。
 *
 * 为什么单独一个模块：`before-quit` 的判定逻辑写在 `index.ts` 里就只能靠 Electron
 * 跑起来才测得到，而它恰恰是最容易出错的一类代码（拦早了变成「关不掉」，
 * 拦晚了变成「装出半个东西」）。把它抽成「参与者列表 → 一条文案 + 一个 cancel」，
 * 三种作业 × 优先级就能在单测里穷举，`index.ts` 只负责接线。
 *
 * `cancel` 由调用方给：本模块不知道 `pi update` / `npm i -g` 怎么取消，
 * 那是各服务自己的事（都是幂等的 `cancel()`）。
 */
export interface MaintenanceParticipant {
  kind: MaintenanceKind
  isRunning(): boolean
  cancel(): void
}

/** `before-quit` 要弹的文案 + 取消动作 */
export interface ActiveMaintenance {
  kind: MaintenanceKind
  title: string
  message: string
  cancel: () => void
}

/**
 * 每种作业的退出提示。
 *
 * 文案沿用 A34 的句式（「X 正在执行，退出可能导致安装不完整」）：用户已经见过
 * 「更新中退出」的弹窗，换一套说法只会让人以为多了一种新状态。
 */
const COPY: Record<MaintenanceKind, { title: string; message: string }> = {
  'pi-update': {
    title: 'pi 正在更新',
    message: '更新正在执行，退出可能导致安装不完整'
  },
  'pkg-install': {
    title: '插件正在安装',
    message: '插件安装正在执行，退出可能导致安装不完整'
  },
  onboarding: {
    title: 'pi 正在安装',
    message: '安装正在执行，退出可能导致安装不完整'
  }
}

/**
 * 取「当前正在跑的维护作业」，`null` 表示可以安全退出。
 *
 * 优先级 = 传入顺序（`index.ts` 按 更新 → 插件 → 引导 传）：
 * 屏幕上最显眼的作业优先，用户看到的文案才会和他在做的事对得上。
 */
export function describeActiveMaintenance(
  participants: readonly MaintenanceParticipant[]
): ActiveMaintenance | null {
  for (const participant of participants) {
    let running: boolean
    try {
      running = participant.isRunning()
    } catch {
      // 判定本身炸了不能变成「拦不下来」的放行理由，也不能变成「永远关不掉」：
      // 当作没在跑（与 A34 的 `piUpdate !== null && isRunning()` 同口径）
      running = false
    }
    if (!running) continue
    return {
      kind: participant.kind,
      title: COPY[participant.kind].title,
      message: COPY[participant.kind].message,
      cancel: () => {
        participant.cancel()
      }
    }
  }
  return null
}
