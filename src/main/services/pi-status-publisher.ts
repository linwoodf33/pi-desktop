import type { PiSelfCheckStatus } from '../../shared/contracts/types'

import type { PiLocator } from './pi-locator'

/**
 * 自检结果发布器（A48 修正：启动自检结果必须推给 renderer）。
 *
 * 背景：主进程启动时 `void piLocator.locate(...)` 是**异步**的，而 renderer 只在挂载时
 * 调一次 `app:getBoot` 拿 `boot.piStatus` 快照。自检慢于首探时，那份快照会永久停在
 * `unknown` —— 顶栏显示 `pi unknown`，空状态还会错误地渲染「没装 pi」的引导面板。
 * 只 catch 不推送（原实现）让 renderer 只能靠用户手动点「定位 pi」自救。
 *
 * 设计：给 locator 套一层**发布装饰**，而不是在每个调用点各写一次推送 ——
 * `pi:locate` / 引导面板 `onboarding:state()` / 更新与插件安装的可用性检查 / 启动自检
 * 全部走同一个 `locate()`，于是「机器事实」只有一个真源（`piLocator.status()`），
 * 每次事实刷新都会同步到 renderer，`boot.piStatus` 不再可能是过期的快照。
 *
 * 失败语义：`locate()` 契约上不抛异常；但**万一抛了**，这里先推一条 `failed`
 * （renderer 不能停在 `unknown`），再把异常原样抛出，调用方的既有 catch 语义不变。
 */
export interface PiStatusPublisherDeps {
  locator: PiLocator
  /** 推送一条自检结果；窗口不存在 / 已销毁时由调用方静默丢弃 */
  send: (status: PiSelfCheckStatus) => void
  /** 推送本身抛错时的旁路日志（推送失败不得影响自检结论） */
  onError?: (error: unknown) => void
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createPiStatusPublisher(deps: PiStatusPublisherDeps): PiLocator {
  function publish(status: PiSelfCheckStatus): void {
    try {
      deps.send(status)
    } catch (error) {
      // renderer 还有 app:getBoot 兜底，推送失败不该把自检结果降级成异常
      deps.onError?.(error)
    }
  }

  return {
    status: () => deps.locator.status(),

    launch: () => deps.locator.launch(),

    async locate(explicitPath?: string): Promise<PiSelfCheckStatus> {
      try {
        const status = await deps.locator.locate(explicitPath)
        publish(status)
        return status
      } catch (error) {
        publish({ state: 'failed', message: `pi 自检异常：${describeError(error)}` })
        throw error
      }
    }
  }
}
