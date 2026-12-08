import { useEffect, useState } from 'react'

import type { OnboardingEvent, OnboardingStateView } from '../../../shared/contracts/onboarding'
import { getApi } from '../../lib/client'

/**
 * 首次使用引导面板（A48）：显示状态 + 一键安装 + 手动安装说明。
 *
 * S1 只有前半部分（只读状态 + 手动命令）；S2 加上「一键安装 pi」：
 * 主进程用 `npm i -g --ignore-scripts <pin>` 装（`onboarding:start`），
 * 过程日志走 `evt:onboarding`，与 A34 的更新日志**同一套清洗规则**（主进程剥 ANSI +
 * 脱敏），所以这里直接渲染文本，不做任何字符串处理。
 *
 * 能力边界（刻意显示得不含糊）：
 * - `missingPi` → 有 node、没 pi：给「一键安装 pi」；
 * - `missingNode` → 连 node 都没有：**没有**安装按钮（私有 Node 属 S4），只给手动引导；
 * - `failed` → 磁盘上已有一份装坏的 pi：不给安装按钮（不自动重装）。
 *
 * 命令与下载地址都由主进程给（`view.manual`）：包名与版本 pin 是「我们认定要装的东西」，
 * 一键安装用的是同一份 pin。renderer 自己拼字符串就会出现
 * 「点按钮装 1.7.0、手动命令装 latest」的分裂。
 */

/** 复制反馈保留时长（避免一直显示「已复制」） */
const COPY_FEEDBACK_MS = 1_500

/** 日志最多保留的行数（npm 输出可能上千行；与 A34 / A37 的日志抽屉同一口径） */
const MAX_LOG_LINES = 400

type CopyTarget = 'pi' | 'node' | 'manual'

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
 * 刻意**不**给「无法确认」这类状态加刺激性措辞：把话说重只会让用户去重装 pi。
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
        hint: view.canAutoInstall
          ? '点「一键安装 pi」自动安装，装完后会自动复检；也可以复制下方命令自己装。'
          : '在终端里执行下面的命令安装，装完后点「重新检测」。'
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
      return { title: '正在安装 pi…', hint: '安装过程会实时显示在下方日志里，可以随时取消。' }
    case 'verifying':
      return { title: '正在复检安装结果…', hint: '只有自检通过才会显示「已就绪」。' }
    case 'seeding':
      return { title: '正在准备内置技能', hint: '请稍候，完成后点「重新检测」。' }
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

/** 追加一行并裁剪到上限（丢头部只留尾部） */
function pushLog(prev: string[], line: string): string[] {
  const next = [...prev, line]
  return next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next
}

export function OnboardingPanel({ refreshToken }: OnboardingPanelProps): React.JSX.Element {
  const [state, setState] = useState<ViewState>({ loading: true })
  const [copied, setCopied] = useState<CopyTarget | undefined>(undefined)
  /** 已发出安装请求、正在等终态（IPC 结果可能晚于事件，两边都要收敛它） */
  const [installing, setInstalling] = useState(false)
  /** 已发出取消请求、正在等终态：只驱动按钮禁用与文案 */
  const [canceling, setCanceling] = useState(false)
  /** 安装结果的人话（失败原因 / 取消提示 / 成功摘要） */
  const [notice, setNotice] = useState<string | undefined>(undefined)
  /** 失败后的手动兜底命令（由主进程给，与一键安装同一份 pin） */
  const [manualCommand, setManualCommand] = useState<string | undefined>(undefined)
  const [logLines, setLogLines] = useState<string[]>([])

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

  // 安装事件：日志流 + 终态收敛 loading + 重新拉一次真实状态。
  // 依赖数组为空 —— 处理器只用函数式 setState，不读闭包旧值（与 UpdatePanel 同构）。
  useEffect(() => {
    const api = getApi()
    if (api === undefined) return undefined

    let alive = true
    const append = (line: string): void => {
      setLogLines((prev) => pushLog(prev, line))
    }

    const off = api.events.onOnboarding((event: OnboardingEvent) => {
      if (!alive) return
      if (event.phase === 'log') {
        append(event.line)
        return
      }
      // 进度只用于 S4 的下载百分比，本期没有渲染位
      if (event.phase === 'progress') return
      // `started` / `step-done` 带一句人话摘要，直接当成一行日志
      if (event.phase === 'started' || event.phase === 'step-done') {
        append(event.message)
        return
      }
      append(event.message)
      setInstalling(false)
      setCanceling(false)
      // 终态之后必须以主进程现算的视图为准：renderer 不自己推断「装好了」
      void fetchOnboardingView().then((next) => {
        if (alive) setState(next)
      })
    })

    return () => {
      alive = false
      off()
    }
  }, [])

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

  /**
   * 一键安装：`onboarding:start({kind:'pi'})`。
   *
   * 「忙」在这里是**错误码**（`MAINTENANCE_BUSY`）：主进程那条维护链一次只跑一个作业。
   * 连点两次不会装两遍 —— 第二次立刻带着这个码回来，这里把它原样显示给用户。
   */
  const runInstall = async (): Promise<void> => {
    const api = getApi()
    if (api === undefined) {
      setNotice('IPC 不可用（preload 未注入）')
      return
    }
    setInstalling(true)
    setCanceling(false)
    setNotice(undefined)
    setManualCommand(undefined)
    setLogLines([])

    const result = await api.onboarding.start({ kind: 'pi' })
    setInstalling(false)
    setCanceling(false)

    if (!result.ok) {
      setNotice(`${result.error.code}：${result.error.message}`)
      const next = await fetchOnboardingView()
      setState(next)
      return
    }

    setNotice(result.data.message)
    if (result.data.manualCommand !== undefined) setManualCommand(result.data.manualCommand)
    if (result.data.logTail !== undefined) {
      setLogLines((prev) => pushLog(prev, result.data.logTail ?? ''))
    }
    // 终态事件通常已经触发过一次刷新；这里再拉一次是为了「事件丢失时状态也不落后」
    const next = await fetchOnboardingView()
    setState(next)
  }

  /** 取消：杀进程树由主进程负责；这里只发请求并禁用按钮，终态以事件/结果为准 */
  const cancelInstall = async (): Promise<void> => {
    const api = getApi()
    if (api === undefined) return
    setCanceling(true)
    const result = await api.onboarding.cancel()
    if (!result.ok) {
      setCanceling(false)
      setNotice(`${result.error.code}：${result.error.message}`)
    }
  }

  const view = state.view
  const detail = view === undefined ? undefined : describe(view)
  const busy = installing || view?.state === 'installing' || view?.state === 'verifying'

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

      {view === undefined ? null : (
        <div className="onboarding-panel__actions">
          {view.canAutoInstall && !busy ? (
            <button
              type="button"
              className="btn btn--primary btn--small"
              data-testid="onboarding-install"
              onClick={() => {
                void runInstall()
              }}
            >
              一键安装 pi
            </button>
          ) : null}
          {busy ? (
            <button
              type="button"
              className="btn btn--ghost btn--small"
              data-testid="onboarding-cancel"
              disabled={canceling}
              onClick={() => {
                void cancelInstall()
              }}
            >
              {canceling ? '取消中…' : '取消安装'}
            </button>
          ) : null}
        </div>
      )}

      {notice === undefined ? null : (
        <p className="onboarding-panel__notice" data-testid="onboarding-notice">
          {notice}
        </p>
      )}

      {manualCommand === undefined ? null : (
        <div className="onboarding-panel__cmd">
          <code data-testid="onboarding-manual-command">{manualCommand}</code>
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => {
              void copy('manual', manualCommand)
            }}
          >
            {copied === 'manual' ? '已复制' : '复制命令'}
          </button>
        </div>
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
            {view.state === 'missingNode'
              ? '本版本还不会自动安装 Node.js；请按上面的地址安装后，再安装 pi。'
              : `也可以在终端里手动安装。安装说明见 ${view.manual.docsUrl}`}
          </p>
        </>
      ) : null}

      {/*
        日志抽屉：**复用 A34 的 `.update__log` 样式**（等宽、保留换行、只留尾部可视区）。
        内容由主进程剥过 ANSI 并脱敏，这里不做任何字符串处理。
      */}
      {logLines.length === 0 ? null : (
        <pre className="update__log" data-testid="onboarding-log">
          {logLines.join('\n')}
        </pre>
      )}
    </section>
  )
}
