import { useEffect, useState } from 'react'

import type { OnboardingStateView } from '../../../shared/contracts/onboarding'
import { getApi } from '../../lib/client'

/**
 * 首次使用引导面板（A48 **S1 只读版**）：显示状态 + 手动安装说明。
 *
 * 本期**没有「安装」按钮**，也不会有 —— 主进程没有装任何东西的能力（`canAutoInstall`
 * 恒为 false）：不下载、不跑 `npm i -g`、不装 node。这里能做的只有两件事：
 * 1. 把机器事实说清楚（pi 是否就绪 / 有没有 node / 自检为什么失败）；
 * 2. 给出**可复制**的手动安装命令与官方下载页，让用户自己在终端里装。
 *
 * 为什么命令与下载地址都由主进程给（`view.manual`）：包名与版本 pin 是「我们认定要装的
 * 东西」，S2 的一键安装会用同一份 pin。renderer 自己拼字符串就会出现「点按钮装 1.2.3、
 * 手动命令装 latest」的分裂。
 */

/** 复制反馈保留时长（避免一直显示「已复制」） */
const COPY_FEEDBACK_MS = 1_500

type CopyTarget = 'pi' | 'node'

export interface OnboardingPanelProps {
  /** 外部（如 pi 定位成功）想让面板重新拉一次状态时递增即可 */
  refreshToken?: number
}

interface ViewState {
  view?: OnboardingStateView
  error?: string
  loading: boolean
}

/**
 * 把状态折成一句人话 + 一句下一步。
 *
 * 刻意**不**给「无法确认」这类状态加刺激性措辞：S1 没有任何自动修复能力，
 * 把话说重只会让用户去重装 pi。
 */
function describe(view: OnboardingStateView): { title: string; hint: string } {
  switch (view.state) {
    case 'ready':
      return {
        title: `pi 已就绪${view.pi.version === undefined ? '' : ` · v${view.pi.version}`}`,
        hint: '可以直接新建任务了。'
      }
    case 'missingPi':
      return {
        title: '没有找到 pi',
        hint: '在终端里执行下面的命令安装，装完后点「重新检测」。'
      }
    case 'missingNode':
      return {
        title: '没有找到 Node.js（也就没有 npm）',
        hint: '先安装 Node.js，再安装 pi；两步都装完后点「重新检测」。'
      }
    case 'failed':
      return {
        title: 'pi 自检失败',
        hint: view.pi.message ?? 'pi 存在但无法执行，请检查安装是否完整。'
      }
    case 'installing':
    case 'verifying':
    case 'seeding':
      // S1 不会出现这些态（没有安装入口）；真出现说明主进程版本与 renderer 不一致
      return { title: '正在进行维护作业', hint: '请稍候，完成后点「重新检测」。' }
    case 'checking':
      return { title: '正在检测…', hint: '' }
    default:
      return {
        title: '无法确认 pi 的状态',
        hint: '点「重新检测」再试一次。'
      }
  }
}

/**
 * 拉一次只读状态（不碰 React state）。
 *
 * 放在模块级而不是组件内，是为了让 effect 能在 `.then` 里 setState：
 * 在 effect 的同步段里 setState 会触发级联渲染（react-hooks/set-state-in-effect）。
 */
async function fetchOnboardingView(): Promise<ViewState> {
  const api = getApi()
  if (api === undefined) {
    return { loading: false, error: 'window.pi 不存在：preload 未加载' }
  }
  const result = await api.onboarding.state()
  if (!result.ok) {
    // 只读通道失败就是失败：不伪造一份「看起来正常」的视图
    return { loading: false, error: `${result.error.code}：${result.error.message}` }
  }
  return { loading: false, view: result.data }
}

export function OnboardingPanel({ refreshToken }: OnboardingPanelProps): React.JSX.Element {
  const [state, setState] = useState<ViewState>({ loading: true })
  const [copied, setCopied] = useState<CopyTarget | undefined>(undefined)

  useEffect(() => {
    // 卸载后不得 setState（主进程响应回来时组件可能已经没了）
    let cancelled = false
    void fetchOnboardingView().then((next) => {
      if (!cancelled) setState(next)
    })
    return () => {
      cancelled = true
    }
  }, [refreshToken])

  /** 按钮用：先把 loading 打上，再拉（保留上一次的视图，避免内容闪空） */
  const refresh = (): void => {
    setState((prev) => {
      const next: ViewState = { loading: true }
      if (prev.view !== undefined) next.view = prev.view
      return next
    })
    void fetchOnboardingView().then(setState)
  }

  // 复制反馈：只驱动按钮文案，不影响任何状态
  useEffect(() => {
    if (copied === undefined) return undefined
    const timer = setTimeout(() => {
      setCopied(undefined)
    }, COPY_FEEDBACK_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [copied])

  const copy = async (target: CopyTarget, text: string): Promise<void> => {
    const api = getApi()
    if (api === undefined) return
    const result = await api.app.copyText({ text })
    if (result.ok) setCopied(target)
  }

  const view = state.view
  const detail = view === undefined ? undefined : describe(view)

  return (
    <section className="onboarding-panel" data-testid="onboarding-panel">
      <header className="onboarding-panel__head">
        <span className="onboarding-panel__title">运行环境检查</span>
        <button
          type="button"
          className="btn btn--ghost"
          data-testid="onboarding-refresh"
          disabled={state.loading}
          onClick={refresh}
        >
          {state.loading ? '检测中…' : '重新检测'}
        </button>
      </header>

      {state.error === undefined ? null : (
        <p className="onboarding-panel__error" data-testid="onboarding-error">
          {state.error}
        </p>
      )}

      {view === undefined || detail === undefined ? null : (
        <>
          <p className="onboarding-panel__state" data-testid="onboarding-state">
            <span className={`badge ${view.state === 'ready' ? 'badge--ok' : 'badge--warn'}`}>
              {view.state}
            </span>
            <span>{detail.title}</span>
          </p>
          {detail.hint.length === 0 ? null : <p className="empty__hint">{detail.hint}</p>}
        </>
      )}

      {view !== undefined && view.state === 'missingNode' ? (
        <div className="onboarding-panel__cmd">
          <code>{view.manual.nodeUrl}</code>
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => {
              void copy('node', view.manual.nodeUrl)
            }}
          >
            {copied === 'node' ? '已复制' : '复制下载页'}
          </button>
        </div>
      ) : null}

      {view !== undefined && (view.state === 'missingNode' || view.state === 'missingPi') ? (
        <>
          <div className="onboarding-panel__cmd">
            <code>{view.manual.piCommand}</code>
            <button
              type="button"
              className="btn btn--ghost"
              data-testid="onboarding-copy-pi"
              onClick={() => {
                void copy('pi', view.manual.piCommand)
              }}
            >
              {copied === 'pi' ? '已复制' : '复制命令'}
            </button>
          </div>
          <p className="empty__hint">
            本版本还不会自动安装（后续版本提供一键安装）。安装说明见 {view.manual.docsUrl}。
          </p>
        </>
      ) : null}
    </section>
  )
}
