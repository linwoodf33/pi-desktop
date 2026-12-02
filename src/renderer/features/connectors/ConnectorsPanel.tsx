import { useEffect, useState } from 'react'

import {
  MCP_EXPOSURE_VALUES,
  MCP_NAME_PATTERN,
  buildMcpEntry,
  redactEntryForPreview
} from '../../../shared/contracts/mcp'
import type {
  McpCatalogView,
  McpProbeOneResult,
  McpProbeResult,
  McpServerView,
  McpTransportInput,
  McpUpsertInput
} from '../../../shared/contracts/mcp'
import { getApi } from '../../lib/client'
import { toSessionRef, type SessionRef } from '../../lib/session-ref'

/**
 * 连接器（MCP 服务器）面板（A43）。
 *
 * 「连接器」= pi 的 MCP 服务器。本面板只做**配置管理 + 一次只读探测**：
 * - 读：`<agentDir>/mcp.json`（全局）与当前工作区 `.pi/mcp.json`（项目级）合并视图；
 * - 写：目标文件只由 `scope` 决定，工作区根由主进程从会话引用推导（renderer 不传路径）；
 * - 不碰 `mcp-auth.json`：OAuth 登录/登出一律留给 pi（`/mcp` 或 `pi mcp login`）。
 *
 * 两条硬约束落在 UI 上：
 * 1. **密钥只进不出**：列表只显示键名与掩码提示；编辑既有键时刻意不回填明文，
 *    留空即「不修改」，勾选删除才写进 `remove` 补丁。
 * 2. **预览 = 落盘**：预览必须走 `buildMcpEntry`（与主进程写盘同一函数），
 *    再用 `redactEntryForPreview` 掩码，禁止 UI 自己拼 JSON —— 否则「看到的就是写进去的」不成立。
 */
export interface ConnectorsPanelProps {
  /** 当前任务工作目录（仅用于文案提示；工作区根仍由主进程推导） */
  cwd?: string
  /** 会话引用：主进程据此推导项目级 `.pi/mcp.json` 的所在工作区 */
  target?: { sessionKey?: string; sessionFile?: string }
  onClose: () => void
}

/** env / headers 的一行（`existing` = 文件里已有此键，值不回填） */
interface SecretRow {
  key: string
  value: string
  existing: boolean
  hint?: string
  remove: boolean
}

type ExposureValue = (typeof MCP_EXPOSURE_VALUES)[number]

interface FormState {
  mode: 'create' | 'update'
  original?: McpServerView
  name: string
  scope: 'global' | 'project'
  kind: 'stdio' | 'http'
  command: string
  argsText: string
  cwd: string
  url: string
  env: SecretRow[]
  headers: SecretRow[]
  timeout: string
  exposure: '' | ExposureValue
  description: string
  toolExposureText: string
}

const EMPTY_FORM: FormState = {
  mode: 'create',
  name: '',
  scope: 'global',
  kind: 'stdio',
  command: '',
  argsText: '',
  cwd: '',
  url: '',
  env: [],
  headers: [],
  timeout: '',
  exposure: '',
  description: '',
  toolExposureText: ''
}

/** 视图里的 scope 是 user/project，写入侧是 global/project：只在边界转换一次 */
function writeScopeOf(scope: McpServerView['scope']): 'global' | 'project' {
  return scope === 'user' ? 'global' : 'project'
}

/**
 * 会话引用（`{}` 也合法：主进程只读全局）。
 *
 * 收两个原语而不是 `target` 对象：父组件每次渲染都新建对象，effect 依赖对象身份会反复重读。
 * 收敛成互斥引用交给 `toSessionRef`：`mcp:*` 的 schema 只允许带一个，同时带两个会被判
 * 「入参校验失败」（活任务在 `session:state` 回填后会同时有 sessionKey 与 filePath）。
 */
function refOf(sessionKey?: string, sessionFile?: string): SessionRef {
  return toSessionRef({ sessionKey, sessionFile })
}

/** 从视图回填表单：既有密钥只给键名 + 掩码提示，值是空串（留空 = 不修改） */
function formFromServer(server: McpServerView): FormState {
  const transport = server.transport
  const stdio = transport?.kind === 'stdio' ? transport : undefined
  const http = transport?.kind === 'http' ? transport : undefined
  const secretRows = (keys: { key: string; hint: string }[] | undefined): SecretRow[] =>
    (keys ?? []).map((item) => ({
      key: item.key,
      value: '',
      existing: true,
      hint: item.hint,
      remove: false
    }))

  return {
    mode: 'update',
    original: server,
    name: server.name,
    scope: writeScopeOf(server.scope),
    // 覆盖条目（只有 enabled/exposure）没有传输字段：默认按 http 打开，
    // 若用户真的填了 url 就会独立成一条完整的 http 服务器。
    kind: stdio === undefined ? 'http' : 'stdio',
    command: stdio?.command ?? '',
    argsText: (stdio?.args ?? []).join('\n'),
    cwd: '',
    url: http?.url ?? '',
    env: secretRows(stdio?.envKeys),
    headers: secretRows(http?.headerKeys),
    timeout: server.timeout === undefined ? '' : String(server.timeout),
    exposure: server.exposure ?? '',
    description: server.description ?? '',
    toolExposureText:
      server.toolExposure === undefined ? '' : JSON.stringify(server.toolExposure, null, 2)
  }
}

export function ConnectorsPanel({ cwd, target, onClose }: ConnectorsPanelProps): React.JSX.Element {
  const [view, setView] = useState<McpCatalogView | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [form, setForm] = useState<FormState | undefined>(undefined)
  const [formError, setFormError] = useState<string | undefined>(undefined)
  /** 行内二次确认（key = `scope:name`），删除是不可逆动作，不做默认焦点 */
  const [confirming, setConfirming] = useState<string | undefined>(undefined)
  const [probe, setProbe] = useState<McpProbeResult | undefined>(undefined)
  const [probeError, setProbeError] = useState<string | undefined>(undefined)
  /** 单台探测：按 `scope:name` 存结果，避免"点一台刷新全部" */
  const [oneResults, setOneResults] = useState<Record<string, McpProbeOneResult | undefined>>({})
  const [probingOne, setProbingOne] = useState<string | undefined>(undefined)
  /** 写盘后自增触发重读（effect 只依赖外部事实，不依赖函数身份） */
  const [reloadToken, setReloadToken] = useState(0)

  // effect 只依赖「会话引用的两个原语 + 重读计数」：target 对象每次渲染都是新的，
  // 直接依赖它会让面板在父组件任意重渲染时反复重读磁盘。
  const targetSessionKey = target?.sessionKey
  const targetSessionFile = target?.sessionFile

  // 不在 effect 体内同步 setState（会级联渲染）→ 放进异步流程
  useEffect(() => {
    const run = async (): Promise<void> => {
      const api = getApi()
      if (api === undefined) {
        setError('IPC 不可用（preload 未注入）')
        return
      }
      const result = await api.mcp.list(refOf(targetSessionKey, targetSessionFile))
      if (result.ok) {
        setView(result.data)
        setError(undefined)
      } else {
        setError(result.error.message)
      }
    }
    void run()
    // 只在会话引用变化或写盘后重读：开关面板由父组件挂载/卸载控制
  }, [targetSessionKey, targetSessionFile, reloadToken])

  /** 写盘成功后的统一收尾：重读合并视图（列表/警告/备份路径都以磁盘为准） */
  const reload = (): void => {
    setReloadToken((token) => token + 1)
  }

  const projectAvailable = target !== undefined

  const submit = async (): Promise<void> => {
    const api = getApi()
    if (api === undefined) return

    const built = buildInput(form, target)
    if ('problem' in built) {
      setFormError(built.problem)
      return
    }
    setBusy(true)
    setFormError(undefined)
    const result = await api.mcp.upsert(built.input)
    setBusy(false)
    if (!result.ok) {
      setFormError(result.error.message)
      return
    }
    setForm(undefined)
    setNotice(
      result.data.changed
        ? `已写入 ${result.data.path}；在会话里执行 /reload 或新建任务后才生效。`
        : '配置没有变化，未写盘。'
    )
    reload()
  }

  const toggle = async (server: McpServerView, enabled: boolean): Promise<void> => {
    const api = getApi()
    if (api === undefined) return
    setBusy(true)
    const result = await api.mcp.setEnabled({
      ...refOf(target?.sessionKey, target?.sessionFile),
      name: server.name,
      scope: writeScopeOf(server.scope),
      enabled
    })
    setBusy(false)
    if (!result.ok) {
      setError(result.error.message)
      return
    }
    setNotice(
      result.data.changed
        ? `${server.name} 已${enabled ? '启用' : '停用'}；在会话里执行 /reload 或新建任务后才生效。`
        : '配置没有变化，未写盘。'
    )
    reload()
  }

  const removeServer = async (server: McpServerView): Promise<void> => {
    const api = getApi()
    if (api === undefined) return
    setConfirming(undefined)
    setBusy(true)
    const result = await api.mcp.remove({
      ...refOf(target?.sessionKey, target?.sessionFile),
      name: server.name,
      scope: writeScopeOf(server.scope)
    })
    setBusy(false)
    if (!result.ok) {
      setError(result.error.message)
      return
    }
    setNotice(
      result.data.changed
        ? `已从 ${result.data.path} 移除 ${server.name}${result.data.backupPath === undefined ? '' : '（已留备份）'}`
        : '条目不存在，未写盘。'
    )
    reload()
  }

  const runProbe = async (): Promise<void> => {
    const api = getApi()
    if (api === undefined) return
    setBusy(true)
    setProbeError(undefined)
    setProbe(undefined)
    const result = await api.mcp.probe(refOf(target?.sessionKey, target?.sessionFile))
    setBusy(false)
    if (result.ok) setProbe(result.data)
    else setProbeError(result.error.message)
  }

  /**
   * 只测一台。
   *
   * 走 `mcp:probeOne`：主进程直接和该服务器握手，不会拉起其它服务器（`pi mcp list` 做不到这点）。
   */
  const probeOne = async (server: McpServerView): Promise<void> => {
    const api = getApi()
    if (api === undefined) return
    const key = `${server.scope}:${server.name}`
    setProbingOne(key)
    setOneResults((prev) => ({ ...prev, [key]: undefined }))
    const result = await api.mcp.probeOne({
      ...refOf(target?.sessionKey, target?.sessionFile),
      name: server.name
    })
    setProbingOne(undefined)
    setOneResults((prev) => ({
      ...prev,
      [key]:
        result.ok === true
          ? result.data
          : {
              name: server.name,
              kind: server.transport?.kind === 'http' ? 'http' : 'stdio',
              state: 'failed',
              toolCount: 0,
              tools: [],
              error: result.error.message,
              elapsedMs: 0
            }
    }))
  }

  const servers = view?.servers ?? []
  const userServers = servers.filter((server) => server.scope === 'user')
  const projectServers = servers.filter((server) => server.scope === 'project')

  return (
    <div className="modal-backdrop" data-testid="connectors-panel">
      <section
        className="modal modal--wide"
        role="dialog"
        aria-modal="true"
        aria-label="连接器（MCP 服务器）"
      >
        <header className="modal__header">
          <h2>连接器（MCP 服务器）{view === undefined ? '' : `（${servers.length}）`}</h2>
          <button
            type="button"
            className="btn btn--ghost"
            data-testid="connectors-close"
            onClick={onClose}
          >
            关闭
          </button>
        </header>
        <div className="modal__body">
          <p className="settings__note">
            MCP 服务器给模型提供外部工具。这里读写 pi 的两份配置文件：
            <code>{view?.globalPath ?? '<agentDir>/mcp.json'}</code>（全局）与
            <code>
              {view?.projectPath ?? `${cwd === undefined ? '<工作区>' : cwd}/.pi/mcp.json`}
            </code>
            （项目级，仅在被信任的项目生效）。 改动<b>对已运行的会话不生效</b>：在会话里执行{' '}
            <code>/reload</code>，或新建任务。
          </p>
          {projectAvailable ? null : (
            <p className="settings__note" data-testid="connectors-no-workspace">
              没有当前任务：只能管理全局配置（项目级需要工作区）。
            </p>
          )}
          <RuntimeBanner runtime={view?.runtime} />

          {error === undefined ? null : (
            <p className="field__error" role="alert" data-testid="connectors-error">
              {error}
            </p>
          )}
          {notice === undefined ? null : (
            <p className="settings__note" data-testid="connectors-notice">
              {notice}
            </p>
          )}

          <div className="connectors__toolbar">
            <button
              type="button"
              className="btn btn--primary btn--small"
              data-testid="connectors-add"
              disabled={busy}
              onClick={() => {
                setFormError(undefined)
                setForm({ ...EMPTY_FORM, scope: projectAvailable ? 'project' : 'global' })
              }}
            >
              新增服务器
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--small"
              data-testid="connector-probe"
              disabled={busy}
              onClick={() => {
                void runProbe()
              }}
            >
              测试连接
            </button>
            <span className="connectors__hint">会启动并连接所有已启用的服务器（约 20 秒上限）</span>
          </div>

          {/*
            不断言「不能用」：`piAvailable` 是「已经定位到 pi」的快照，进程刚起来或上次定位
            失败时它是 false，但点一下探测会先自动定位（主进程按需 locate）。禁用按钮反而
            把唯一的自愈路径堵死。
          */}
          {view !== undefined && view.piAvailable === false ? (
            <p className="settings__note" data-testid="connectors-pi-missing">
              还没定位到 pi：点「测试连接」会先自动定位一次；若仍失败，请在底部「设置」里指定 pi
              可执行文件路径。
            </p>
          ) : null}

          {(view?.warnings ?? []).length === 0 &&
          view?.globalError === undefined &&
          view?.projectError === undefined ? null : (
            <ul className="connectors__warnings" data-testid="connectors-warnings">
              {(view?.warnings ?? []).map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
              {view?.globalError === undefined ? null : <li>{view.globalError}</li>}
              {view?.projectError === undefined ? null : <li>{view.projectError}</li>}
            </ul>
          )}

          {probeError === undefined ? null : (
            <p className="field__error" role="alert">
              {probeError}
            </p>
          )}
          {probe === undefined ? null : <ProbeResult result={probe} />}

          {view === undefined ? (
            <p className="settings__note">读取中…</p>
          ) : servers.length === 0 ? (
            <p className="settings__note" data-testid="connectors-empty">
              还没有配置 MCP 服务器。点「新增服务器」添加一个 stdio（本地命令）或
              http（远程地址）服务器。
            </p>
          ) : (
            <>
              <ServerGroup
                title="全局"
                testId="global"
                items={userServers}
                busy={busy}
                confirming={confirming}
                onConfirm={setConfirming}
                onToggle={toggle}
                onEdit={(server) => {
                  setFormError(undefined)
                  setForm(formFromServer(server))
                }}
                onRemove={removeServer}
                onProbeOne={probeOne}
                oneResults={oneResults}
                probingKey={probingOne}
              />
              <ServerGroup
                title="当前工作区"
                testId="project"
                items={projectServers}
                busy={busy}
                confirming={confirming}
                onConfirm={setConfirming}
                onToggle={toggle}
                onEdit={(server) => {
                  setFormError(undefined)
                  setForm(formFromServer(server))
                }}
                onRemove={removeServer}
                onProbeOne={probeOne}
                oneResults={oneResults}
                probingKey={probingOne}
              />
            </>
          )}

          {form === undefined ? null : (
            <ServerForm
              form={form}
              busy={busy}
              error={formError}
              projectAvailable={projectAvailable}
              {...(target === undefined ? {} : { target })}
              onChange={setForm}
              onCancel={() => {
                setForm(undefined)
                setFormError(undefined)
              }}
              onSubmit={() => {
                void submit()
              }}
            />
          )}
        </div>
      </section>
    </div>
  )
}

/**
 * 「当前 MCP 在会话里能不能用」的提示（A43 补丁）。
 *
 * 为什么必须有这一段：`mcp.json` 只是配置，真正加载它的是 pi 的内置 MCP。一旦它被
 * `-builtin:mcp` 关掉或被扩展（如 `pi-mcp-adapter`）接管，面板里增删改都「成功」，
 * 但会话里就是不生效 —— 用户只会以为功能坏了。这里把结论提前说清，并给出可操作的下一步。
 */
function RuntimeBanner({
  runtime
}: {
  runtime: McpCatalogView['runtime'] | undefined
}): React.JSX.Element | null {
  if (runtime === undefined || runtime.builtin === 'on') return null
  const owners = runtime.owners.length === 0 ? '（未记录来源）' : runtime.owners.join('、')
  const where = runtime.sourcePath === undefined ? 'settings.json' : runtime.sourcePath

  if (runtime.builtin === 'off') {
    return (
      <p
        className="connectors__runtime connectors__runtime--warn"
        role="status"
        data-testid="connectors-runtime-warning"
      >
        <b>内置 MCP 已关闭</b>（<code>{where}</code> 的 <code>extensions</code> 里有{' '}
        <code>{owners}</code>）：会话里不会加载这里的任何服务器，配置只对 <code>pi mcp</code>{' '}
        命令行生效。「测试连接」仍走内置实现，所以结果仅供参考。要恢复，请从该文件移除这条并重启会话。
      </p>
    )
  }

  if (runtime.builtin === 'replaced') {
    const alsoOff = runtime.owners.includes('-builtin:mcp')
    return (
      <p
        className="connectors__runtime connectors__runtime--warn"
        role="status"
        data-testid="connectors-runtime-warning"
      >
        <b>会话内的 MCP 由扩展接管</b>（<code>{where}</code> 的 <code>packages</code>：
        <code>{owners}</code>）：该扩展自己注册了 <code>/mcp</code>，pi 不再读 <code>mcp.json</code>
        。这里改的配置只在 <code>pi mcp</code> 命令行生效，会话内的服务器请用 扩展的{' '}
        <code>/mcp</code> 管理。
        {alsoOff ? ' 另外，内置 MCP 也被 -builtin:mcp 关掉了。' : ''}
      </p>
    )
  }

  return (
    <p className="connectors__runtime" role="status" data-testid="connectors-runtime-unknown">
      读不到 <code>{where}</code>，无法判断会话内 MCP 是否由内置实现提供
      {runtime.error === undefined ? '' : `（${runtime.error}）`}。若配了服务器却不见生效，请先在 pi
      侧确认 MCP 是否被扩展接管。
    </p>
  )
}

/** 一组（全局 / 项目）服务器列表；空组不渲染 */
function ServerGroup(props: {
  title: string
  testId: string
  items: McpServerView[]
  busy: boolean
  confirming: string | undefined
  onConfirm: (key: string | undefined) => void
  onToggle: (server: McpServerView, enabled: boolean) => Promise<void>
  onEdit: (server: McpServerView) => void
  onRemove: (server: McpServerView) => Promise<void>
  onProbeOne: (server: McpServerView) => Promise<void>
  oneResults: Record<string, McpProbeOneResult | undefined>
  probingKey: string | undefined
}): React.JSX.Element | null {
  const { items } = props
  if (items.length === 0) return null
  return (
    <section className="connectors__group" data-testid={`connectors-group-${props.testId}`}>
      <h3>
        {props.title}（{items.length}）
      </h3>
      <ul className="connectors__list">
        {items.map((server) => {
          const key = `${server.scope}:${server.name}`
          const pending = props.confirming === key
          return (
            <li className="connectors__item" data-testid="connector-item" key={key}>
              <div className="connectors__head">
                <strong data-testid="connector-item-name">{server.name}</strong>
                <span className="connectors__badge" data-testid="connector-source-badge">
                  {server.scope === 'user' ? '全局' : '项目'}
                </span>
                {server.overrideOnly ? <span className="connectors__badge">继承</span> : null}
                {server.overridesUser && !server.overrideOnly ? (
                  <span className="connectors__badge">覆盖</span>
                ) : null}
                {server.invalidReason === undefined ? null : (
                  <span className="connectors__badge connectors__badge--danger">无效</span>
                )}
                <label className="connectors__toggle">
                  <input
                    type="checkbox"
                    data-testid="connector-enabled"
                    checked={server.enabled}
                    disabled={props.busy || server.invalidReason !== undefined}
                    onChange={(event) => {
                      void props.onToggle(server, event.target.checked)
                    }}
                  />
                  <span>{server.enabled ? '启用' : '停用'}</span>
                </label>
              </div>
              <TransportSummary server={server} />
              {server.invalidReason === undefined ? null : (
                <p className="connectors__invalid">{server.invalidReason}</p>
              )}
              {server.hasExtraFields.length === 0 ? null : (
                <p className="connectors__meta">
                  保留未建模字段：{server.hasExtraFields.join('、')}
                </p>
              )}
              {server.timeout === undefined ? null : (
                <p className="connectors__meta">超时 {server.timeout}s</p>
              )}
              {(() => {
                const one = props.oneResults[key]
                const probing = props.probingKey === key
                return (
                  <div className="connectors__one-probe">
                    <button
                      type="button"
                      className="btn btn--ghost btn--small"
                      data-testid="connector-probe-one"
                      disabled={props.busy || probing || server.invalidReason !== undefined}
                      onClick={() => {
                        void props.onProbeOne(server)
                      }}
                    >
                      {probing ? '测试中…' : '测试这一台'}
                    </button>
                    {one === undefined ? null : (
                      <span
                        className={
                          one.state === 'connected'
                            ? 'connectors__one-probe-ok'
                            : 'connectors__one-probe-bad'
                        }
                        data-testid="connector-probe-one-result"
                      >
                        {one.state === 'connected'
                          ? `已连通（${String(one.toolCount)} 个工具，${String(Math.round(one.elapsedMs / 100) / 10)}s）`
                          : `未连通：${one.error ?? '未知原因'}`}
                      </span>
                    )}
                  </div>
                )
              })()}
              <div className="connectors__actions">
                {server.invalidReason === undefined ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    data-testid="connector-edit"
                    disabled={props.busy}
                    onClick={() => {
                      props.onEdit(server)
                    }}
                  >
                    编辑
                  </button>
                ) : null}
                {pending ? (
                  <>
                    <button
                      type="button"
                      className="btn btn--danger btn--small"
                      data-testid="connector-delete-confirm"
                      disabled={props.busy}
                      onClick={() => {
                        void props.onRemove(server)
                      }}
                    >
                      确认删除
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost btn--small"
                      onClick={() => {
                        props.onConfirm(undefined)
                      }}
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    data-testid="connector-delete"
                    disabled={props.busy}
                    onClick={() => {
                      props.onConfirm(key)
                    }}
                  >
                    删除
                  </button>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** 传输摘要：stdio 显示命令行，http 显示地址；密钥只给键名 + 掩码 */
function TransportSummary({ server }: { server: McpServerView }): React.JSX.Element | null {
  const transport = server.transport
  if (transport === undefined) return null
  if (transport.kind === 'override') {
    return (
      <p className="connectors__summary">
        继承用户级配置
        {server.inherited === undefined ? '' : `（${server.inherited.summary}）`}
        ：本项目只覆盖启用状态 / 暴露方式。
      </p>
    )
  }
  if (transport.kind === 'stdio') {
    const line = [transport.command, ...transport.args].join(' ')
    return (
      <div className="connectors__summary">
        <code>{line.length === 0 ? transport.command : line}</code>
        {transport.envKeys.length === 0 ? null : (
          <span className="connectors__meta">
            env：{transport.envKeys.map((item) => `${item.key}=${item.hint}`).join('，')}
          </span>
        )}
      </div>
    )
  }
  return (
    <div className="connectors__summary">
      <code>{transport.url}</code>
      {transport.headerKeys.length === 0 ? null : (
        <span className="connectors__meta">
          headers：{transport.headerKeys.map((item) => `${item.key}=${item.hint}`).join('，')}
        </span>
      )}
    </div>
  )
}

/** 探测结果：exitCode 不是结论，state / errors 才是 */
function ProbeResult({ result }: { result: McpProbeResult }): React.JSX.Element {
  /**
   * 「超时」不等于「没结果」。
   *
   * stdio 服务器（`uvx …` / `npx …`）是长驻进程：pi 已经打印完 JSON 仍会等子进程收尾，
   * 所以对**健康**的 stdio 服务器，`pi mcp list` 本来就不会自己退出，探针必然在 20s 处
   * 强制结束。这时如果把它写成「探测超时」当失败看，用户会以为功能坏了 —— 真正有意义的是
   * 已收到的每台服务器的 state。只有「超时且一台都没收到」才是真的没结论。
   */
  const hasConclusion = result.servers.length > 0 || result.errors.length > 0
  const headline =
    result.timedOut && hasConclusion
      ? `已拿到结论（用时 ${Math.round(result.elapsedMs / 1000)}s）：stdio 服务器不会自己退出，20s 后已强制结束`
      : result.timedOut
        ? `探测超时：${Math.round(result.elapsedMs / 1000)}s 内没有拿到任何结论（进程已强制结束）`
        : `探测完成，用时 ${Math.round(result.elapsedMs / 1000)}s`
  // 首次跑 `uvx`/`npx` 的 MCP 服务器常卡在下载依赖，这条提示能省掉一轮「是不是坏了」的怀疑
  const downloading = result.servers.some((server) => /Downloading/i.test(server.error ?? ''))

  return (
    <div className="connectors__probe" data-testid="connector-probe-result">
      <p className="settings__note">{headline}</p>
      {result.servers.length === 0 ? (
        <p className="settings__note">没有可报告的服务器。</p>
      ) : (
        <ul className="connectors__list">
          {result.servers.map((server) => (
            <li className="connectors__item" key={server.name}>
              <div className="connectors__head">
                <strong>{server.name}</strong>
                <span className="connectors__badge">{server.state}</span>
                <span className="connectors__meta">{server.toolCount} 个工具</span>
              </div>
              {server.error === undefined ? null : (
                <p className="connectors__invalid">{server.error}</p>
              )}
            </li>
          ))}
        </ul>
      )}
      {downloading ? (
        <p className="settings__note">
          有服务器正在<b>首次下载依赖</b>（上面能看到 <code>Downloading …</code>）：等它装完再点一次
          「测试连接」即可，这不是配置错误。
        </p>
      ) : null}
      {result.errors.length === 0 ? null : (
        <ul className="connectors__warnings">
          {result.errors.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}
      {result.outputTail === undefined ? null : (
        <pre className="connectors__output">{result.outputTail}</pre>
      )}
      <p className="connectors__meta">
        这是命令行层的连接结论（退出码不是判据：pi 只要有一台连不上就 exit 1，但结论仍在 JSON
        里）。会话内被扩展接管的 MCP 以 pi 的 <code>/mcp</code> 为准。
      </p>
    </div>
  )
}

/** 新增 / 编辑表单 */
function ServerForm(props: {
  form: FormState
  busy: boolean
  error: string | undefined
  projectAvailable: boolean
  target?: { sessionKey?: string; sessionFile?: string }
  onChange: (form: FormState) => void
  onCancel: () => void
  onSubmit: () => void
}): React.JSX.Element {
  const { form } = props
  const patch = (next: Partial<FormState>): void => {
    props.onChange({ ...form, ...next })
  }
  const preview = previewText(form, props.target)
  const editing = form.mode === 'update'

  return (
    <section className="connectors__form" data-testid="connector-form">
      <h3>{editing ? `编辑 ${form.name}` : '新增服务器'}</h3>
      <p className="settings__note">
        {form.original?.overrideOnly === true ? (
          <p className="settings__note">
            这是<b>继承用户级配置</b>
            的覆盖条目：只改启用状态请直接用列表里的开关；只改暴露方式当前仍需补全 command / url
            让它独立成一条（v1 限制）。
          </p>
        ) : null}
        名称一旦写入就与工具名（<code>mcp__&lt;服务器&gt;__&lt;工具&gt;</code>
        ）绑定，改名请删除后重建。 command 是<b>单个可执行文件</b>，不是 shell 命令串：
        <code>npx -y foo</code> 要拆成 command
        <code>npx</code> 与参数 <code>-y</code>、<code>foo</code>。
      </p>

      <div className="connectors__row">
        <label className="field">
          <span className="field__label">名称</span>
          <input
            className="field__input"
            data-testid="connector-form-name"
            value={form.name}
            readOnly={editing}
            placeholder="filesystem"
            onChange={(event) => {
              patch({ name: event.target.value })
            }}
          />
        </label>
        <label className="field">
          <span className="field__label">写入位置</span>
          <select
            className="field__input"
            data-testid="connector-form-scope"
            value={form.scope}
            disabled={editing}
            onChange={(event) => {
              patch({ scope: event.target.value === 'project' ? 'project' : 'global' })
            }}
          >
            <option value="global">全局（&lt;agentDir&gt;/mcp.json）</option>
            <option value="project" disabled={!props.projectAvailable}>
              项目级（当前工作区 .pi/mcp.json）
            </option>
          </select>
        </label>
        <label className="field">
          <span className="field__label">类型</span>
          <select
            className="field__input"
            data-testid="connector-form-kind"
            value={form.kind}
            onChange={(event) => {
              patch({ kind: event.target.value === 'http' ? 'http' : 'stdio' })
            }}
          >
            <option value="stdio">stdio（本地命令）</option>
            <option value="http">http（远程地址）</option>
          </select>
        </label>
      </div>

      {form.kind === 'stdio' ? (
        <>
          <label className="field">
            <span className="field__label">command</span>
            <input
              className="field__input"
              data-testid="connector-form-command"
              value={form.command}
              placeholder="npx"
              onChange={(event) => {
                patch({ command: event.target.value })
              }}
            />
          </label>
          <label className="field">
            <span className="field__label">参数（一行一个）</span>
            <textarea
              className="field__input connectors__textarea"
              data-testid="connector-form-args"
              value={form.argsText}
              rows={3}
              onChange={(event) => {
                patch({ argsText: event.target.value })
              }}
            />
          </label>
          <label className="field">
            <span className="field__label">工作目录（可空）</span>
            <input
              className="field__input"
              data-testid="connector-form-cwd"
              value={form.cwd}
              placeholder="相对路径相对会话目录；留空 = 不写该键"
              onChange={(event) => {
                patch({ cwd: event.target.value })
              }}
            />
          </label>
        </>
      ) : (
        <label className="field">
          <span className="field__label">url</span>
          <input
            className="field__input"
            data-testid="connector-form-url"
            value={form.url}
            placeholder="https://example.com/mcp"
            onChange={(event) => {
              patch({ url: event.target.value })
            }}
          />
        </label>
      )}
      {form.kind === 'http' && form.url.trim().startsWith('http://') ? (
        <p className="settings__note">http:// 为明文传输（内网常见）；跨网络请改用 https。</p>
      ) : null}

      <SecretEditor
        title="环境变量（env）"
        prefix="connector-form-env"
        rows={form.env}
        onChange={(rows) => {
          patch({ env: rows })
        }}
      />
      <SecretEditor
        title="请求头（headers）"
        prefix="connector-form-header"
        rows={form.headers}
        onChange={(rows) => {
          patch({ headers: rows })
        }}
      />

      <details className="connectors__advanced">
        <summary data-testid="connector-form-advanced">高级</summary>
        <div className="connectors__row">
          <label className="field">
            <span className="field__label">超时（秒，可空 = 跟随 pi 的 60s）</span>
            <input
              className="field__input"
              data-testid="connector-form-timeout"
              value={form.timeout}
              inputMode="numeric"
              onChange={(event) => {
                patch({ timeout: event.target.value })
              }}
            />
          </label>
          <label className="field">
            <span className="field__label">工具暴露方式</span>
            <select
              className="field__input"
              data-testid="connector-form-exposure"
              value={form.exposure}
              onChange={(event) => {
                const value = event.target.value
                const exposure = MCP_EXPOSURE_VALUES.find((item) => item === value)
                patch({ exposure: exposure ?? '' })
              }}
            >
              <option value="">默认（不写，跟随 pi）</option>
              {MCP_EXPOSURE_VALUES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="field">
          <span className="field__label">说明（description）</span>
          <input
            className="field__input"
            data-testid="connector-form-description"
            value={form.description}
            onChange={(event) => {
              patch({ description: event.target.value })
            }}
          />
        </label>
        <label className="field">
          <span className="field__label">按工具覆盖暴露方式（JSON，可空）</span>
          <textarea
            className="field__input connectors__textarea"
            data-testid="connector-form-tool-exposure"
            value={form.toolExposureText}
            rows={3}
            placeholder={'{ "search_code": "direct", "delete_*": "hidden" }'}
            onChange={(event) => {
              patch({ toolExposureText: event.target.value })
            }}
          />
        </label>
      </details>

      <div className="connectors__preview">
        <span className="field__label">将要写入的条目（密钥已掩码）</span>
        <pre data-testid="connector-form-preview">{preview.text}</pre>
        <p className="connectors__meta">
          只显示本次提交的字段；文件里已有的未建模字段（oauth / type /
          自定义键）与未改动的密钥会原样保留。
          {preview.problem === undefined ? '' : ` ${preview.problem}`}
        </p>
      </div>

      {props.error === undefined ? null : (
        <p className="field__error" role="alert" data-testid="connector-form-error">
          {props.error}
        </p>
      )}

      <div className="connectors__actions">
        <button
          type="button"
          className="btn btn--primary btn--small"
          data-testid="connector-form-save"
          disabled={props.busy}
          onClick={props.onSubmit}
        >
          保存
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--small"
          data-testid="connector-form-cancel"
          disabled={props.busy}
          onClick={props.onCancel}
        >
          取消
        </button>
      </div>
    </section>
  )
}

/** env / headers 行编辑器：既有键不回填明文（留空 = 不修改），勾选删除才写 remove 补丁 */
function SecretEditor(props: {
  title: string
  prefix: string
  rows: SecretRow[]
  onChange: (rows: SecretRow[]) => void
}): React.JSX.Element {
  const { rows } = props
  const update = (index: number, next: Partial<SecretRow>): void => {
    props.onChange(rows.map((row, position) => (position === index ? { ...row, ...next } : row)))
  }
  return (
    <div className="connectors__secrets">
      <span className="field__label">{props.title}</span>
      {rows.map((row, index) => (
        <div className="connectors__secret-row" key={`${row.key}-${String(index)}`}>
          <input
            className="field__input"
            data-testid={`${props.prefix}-key-${String(index)}`}
            value={row.key}
            readOnly={row.existing}
            placeholder={props.prefix === 'connector-form-env' ? 'GITHUB_TOKEN' : 'Authorization'}
            onChange={(event) => {
              update(index, { key: event.target.value })
            }}
          />
          <input
            className="field__input"
            data-testid={`${props.prefix}-value-${String(index)}`}
            value={row.value}
            placeholder={
              row.existing ? `已设置（${row.hint ?? '••••'}）：留空 = 不修改` : '${VAR} 或 !command'
            }
            onChange={(event) => {
              update(index, { value: event.target.value })
            }}
          />
          {row.existing ? (
            <label className="connectors__toggle">
              <input
                type="checkbox"
                checked={row.remove}
                onChange={(event) => {
                  update(index, { remove: event.target.checked })
                }}
              />
              <span>删除</span>
            </label>
          ) : (
            <button
              type="button"
              className="btn btn--ghost btn--small"
              data-testid={`${props.prefix}-remove-${String(index)}`}
              onClick={() => {
                props.onChange(rows.filter((_, position) => position !== index))
              }}
            >
              移除
            </button>
          )}
        </div>
      ))}
      <button
        type="button"
        className="btn btn--ghost btn--small"
        data-testid={`${props.prefix}-add`}
        onClick={() => {
          props.onChange([...rows, { key: '', value: '', existing: false, remove: false }])
        }}
      >
        添加一行
      </button>
    </div>
  )
}

/** 表单 → `mcp:upsert` 入参；返回 `problem` 表示本地预校验失败（错误文案） */
function buildInput(
  form: FormState | undefined,
  target?: { sessionKey?: string; sessionFile?: string }
): { input: McpUpsertInput } | { problem: string } {
  if (form === undefined) return { problem: '表单未打开' }
  const name = form.name.trim()
  if (!MCP_NAME_PATTERN.test(name)) {
    return { problem: '名称只能包含字母、数字与 - _（1-64 个字符）' }
  }

  let transport: McpTransportInput
  if (form.kind === 'stdio') {
    const command = form.command.trim()
    if (command.length === 0) return { problem: 'stdio 服务器需要 command' }
    const args = form.argsText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    const cwd = form.cwd.trim()
    transport = {
      kind: 'stdio',
      command,
      ...(args.length === 0 ? {} : { args }),
      ...(cwd.length === 0 ? {} : { cwd })
    }
  } else {
    const url = form.url.trim()
    if (url.length === 0) return { problem: 'http 服务器需要 url' }
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { problem: 'url 只支持 http(s)' }
      }
    } catch {
      return { problem: 'url 不是合法地址' }
    }
    transport = { kind: 'http', url }
  }

  const env = patchOf(form.env)
  if ('problem' in env) return env
  const headers = patchOf(form.headers)
  if ('problem' in headers) return headers

  const timeout = form.timeout.trim()
  if (timeout.length > 0) {
    const parsed = Number(timeout)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3600) {
      return { problem: '超时是整数秒，范围 1-3600' }
    }
  }

  let toolExposure: Record<string, ExposureValue> | undefined
  const rawTools = form.toolExposureText.trim()
  if (rawTools.length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawTools)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { problem: '按工具覆盖必须是 JSON 对象' }
      }
      const mapped: Record<string, ExposureValue> = {}
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        const exposure = MCP_EXPOSURE_VALUES.find((item) => item === value)
        if (exposure === undefined) {
          return { problem: `${key} 的暴露方式必须是 ${MCP_EXPOSURE_VALUES.join(' / ')}` }
        }
        mapped[key] = exposure
      }
      if (Object.keys(mapped).length > 0) toolExposure = mapped
    } catch {
      return { problem: '按工具覆盖不是合法 JSON' }
    }
  }

  const input: McpUpsertInput = {
    ...refOf(target?.sessionKey, target?.sessionFile),
    name,
    scope: form.scope,
    transport,
    ...(form.exposure === '' ? {} : { exposure: form.exposure }),
    // 空串 = 显式清除该键（buildMcpEntry 的 assignOrDelete 语义）
    description: form.description.trim(),
    ...(timeout.length === 0 ? {} : { timeout: Number(timeout) }),
    ...(toolExposure === undefined ? {} : { toolExposure }),
    ...('set' in env || 'remove' in env
      ? {
          env: {
            ...('set' in env ? { set: env.set } : {}),
            ...('remove' in env ? { remove: env.remove } : {})
          }
        }
      : {}),
    ...('set' in headers || 'remove' in headers
      ? {
          headers: {
            ...('set' in headers ? { set: headers.set } : {}),
            ...('remove' in headers ? { remove: headers.remove } : {})
          }
        }
      : {}),
    mode: form.mode
  }
  return { input }
}

/** 行 → 补丁：`set` 只收「填了值的行」，`remove` 只收「勾了删除的既有键」 */
function patchOf(
  rows: SecretRow[]
): { set?: { key: string; value: string }[]; remove?: string[] } | { problem: string } {
  const set: { key: string; value: string }[] = []
  const remove: string[] = []
  for (const row of rows) {
    const key = row.key.trim()
    if (key.length === 0) {
      if (row.value.trim().length > 0) return { problem: '有一行只填了值没有键名' }
      continue
    }
    if (row.existing && row.remove) {
      remove.push(key)
      continue
    }
    const value = row.value.trim()
    if (value.length === 0) {
      // 既有键留空 = 不修改；新行留空 = 忽略
      continue
    }
    set.push({ key, value })
  }
  return {
    ...(set.length === 0 ? {} : { set }),
    ...(remove.length === 0 ? {} : { remove })
  }
}

/** 预览：先 `buildMcpEntry` 再用 `redactEntryForPreview` 掩码（与主进程写盘同一函数） */
function previewText(
  form: FormState,
  target?: { sessionKey?: string; sessionFile?: string }
): { text: string; problem?: string } {
  const built = buildInput(form, target)
  if ('problem' in built) return { text: '（等表单填完整再预览）', problem: built.problem }
  const entry = buildMcpEntry(built.input, undefined)
  // 预览里也把 env / header 值过一遍掩码：用户输入的是明文，屏幕上不该长期留着
  const redacted = redactEntryForPreview(entry)
  return { text: JSON.stringify(redacted, null, 2) }
}
