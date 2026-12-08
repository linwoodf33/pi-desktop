import { useEffect, useState } from 'react'

import type {
  AppConfigView,
  PermissionStatus,
  PiSelfCheckStatus,
  PiSelfCheckStep
} from '../../../shared/contracts/types'
import { locatePi, saveSettings } from '../../lib/actions'
import { describeSeedReport } from '../../lib/seed-report'
import { APPROVAL_TOOL_CHOICES } from '../../lib/approval'
import { getApi } from '../../lib/client'
import { THEMES } from '../../../shared/contracts/theme'
import {
  APPROVAL_ALERT_MODE_LABELS,
  APPROVAL_ALERT_MODES
} from '../../../shared/contracts/approval-alert'
import { CHAT_FONT_SIZES } from '../../../shared/contracts/chat-font'
import type { SeedPlanView } from '../../../shared/contracts/seed'
import { selectChatFontLevel, useAppStore } from '../../stores/appStore'

/**
 * Settings（§5.5 features/settings，M4 完整版）：
 * 并行活跃会话上限、空闲回收阈值、pi 可执行路径 + 三步自检可视化、会话目录覆盖、主题。
 *
 * 约束：
 * - 全部字段只写 ConfigStore（`config:update`），不落任何密钥（§7 约束 9/12）；
 * - pi 路径的「保存」与「自检」分开：自检只是探测，不隐式改配置；
 * - 会话目录留空 = 使用 pi 默认（`--session-dir` 不下发）。
 */
export interface SettingsPanelProps {
  config: AppConfigView
  /** pi 自检状态（启动时的 `app:getBoot` 结果；本地面板可重新自检刷新） */
  piStatus: PiSelfCheckStatus | undefined
}

/**
 * 审批扩展的安装状态（M5，`permission:status`）。
 *
 * 只读探测：装没装、装的是哪个版本、是否落后于仓库内的源。
 * 未安装时给出可复制的安装命令——不自动安装（安装是显式动作，避免静默改动用户扩展目录）。
 */
export function PermissionStatusView({ status }: { status: PermissionStatus | undefined }) {
  if (status === undefined) return null
  return (
    <div className="perm-status" data-testid="permission-status">
      <span
        className={status.installed ? 'badge badge--ok' : 'badge badge--error'}
        data-testid="permission-status-state"
      >
        {status.installed
          ? `审批扩展已安装 v${status.installedVersion ?? '?'}${status.upToDate ? '' : '（落后，建议重装）'}`
          : '审批扩展未安装'}
      </span>
      {status.installed ? (
        <code className="settings__note">{status.extensionDir}</code>
      ) : (
        <span className="settings__note">
          未安装时 pi 不会在执行高风险工具前询问。安装：<code>npm run install:permission</code>
        </span>
      )}
      <span className="settings__note">
        客户端协议 v{status.protocolVersion}；协议不兼容时所有审批请求会被自动拒绝
      </span>
    </div>
  )
}

const STEP_LABEL: Record<PiSelfCheckStep['state'], string> = {
  ok: '通过',
  failed: '失败',
  skipped: '跳过'
}

export function SettingsPanel({ config, piStatus }: SettingsPanelProps) {
  const [piCommand, setPiCommand] = useState(config.piCommand)
  const [sessionDir, setSessionDir] = useState(config.sessionDir ?? '')
  const [maxActiveSessions, setMaxActiveSessions] = useState(String(config.maxActiveSessions))
  const [idleRecycleMinutes, setIdleRecycleMinutes] = useState(String(config.idleRecycleMinutes))
  const [theme, setTheme] = useState<AppConfigView['theme']>(config.theme)
  /**
   * A44：对话正文字号。
   *
   * **不存草稿**：预览态在 store 里（`chatFontPreview`），下拉框显示值 = 预览 ?? 已保存值。
   * 存草稿会让「切档 → 不保存 → 关闭面板」之后草稿残留，重新展开时显示与生效值和而不同
   * （面板关闭只是 display:none，组件不卸载，草稿不会自己回到已保存值）。
   */
  const chatFontSize = useAppStore(selectChatFontLevel)
  /**
   * A45：审批提醒档位。
   *
   * 与 chatFontSize 不同，这里**用普通草稿**：提醒档位没有「即时预览」，
   * 切档不产生任何可见效果，没必要维护 store 预览通道。
   */
  const [approvalAlert, setApprovalAlert] = useState<AppConfigView['approvalAlert']>(
    config.approvalAlert
  )
  const [permEnabled, setPermEnabled] = useState(config.permission.enabled)
  const [permTools, setPermTools] = useState<string[]>(config.permission.tools)
  // A35：无界面会话（子 Agent / 后台任务）的审批策略，默认 'deny'（fail-closed）
  const [permNoUi, setPermNoUi] = useState<AppConfigView['permission']['noUi']>(
    config.permission.noUi
  )
  const [permStatus, setPermStatus] = useState<PermissionStatus | undefined>(undefined)
  // A48 S3：内置技能播种计划（只读；点「恢复内置技能」后重新拉取）
  const [seedPlan, setSeedPlan] = useState<SeedPlanView | undefined>(undefined)
  const [reseeding, setReseeding] = useState(false)
  const [seedMessage, setSeedMessage] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [checking, setChecking] = useState(false)
  const [check, setCheck] = useState<PiSelfCheckStatus | undefined>(piStatus)

  // 外部配置变化（保存成功后回写）时同步草稿：
  // 用 React 推荐的「渲染期校正」而不是 effect（避免级联渲染，符合 react-hooks 规则）
  const [syncedConfig, setSyncedConfig] = useState(config)
  if (syncedConfig !== config) {
    setSyncedConfig(config)
    setPiCommand(config.piCommand)
    setSessionDir(config.sessionDir ?? '')
    setMaxActiveSessions(String(config.maxActiveSessions))
    setIdleRecycleMinutes(String(config.idleRecycleMinutes))
    setTheme(config.theme)
    setApprovalAlert(config.approvalAlert)
    setPermEnabled(config.permission.enabled)
    setPermTools(config.permission.tools)
    setPermNoUi(config.permission.noUi)
  }

  // 安装状态是只读探测：只在挂载时拉一次（失败不打扰用户，状态位留空）
  useEffect(() => {
    const api = getApi()
    if (api === undefined) return
    void api.permission.status().then((result) => {
      if (result.ok) setPermStatus(result.data)
    })
    // A48 S3：内置技能「已装 / 跳过」是只读计划，同样只在挂载时拉一次
    void api.skills.seedPlan().then((result) => {
      if (result.ok) setSeedPlan(result.data)
    })
  }, [])

  /**
   * A48 S3：恢复内置技能。
   *
   * 行为：清掉清单内技能的 tombstone → 按判定矩阵重播。**不会**覆盖用户改过的技能，
   * 也**不会**碰用户自建的同名目录 —— 那两条是 A48-6/§3.4 的硬约束。
   * 结果的文案由 `describeSeedReport` 统一生成：忙 / 失败 / 全跳过都如实说出来。
   */
  const restoreBundledSkills = async (): Promise<void> => {
    const api = getApi()
    if (api === undefined || reseeding) return
    setReseeding(true)
    setSeedMessage(undefined)
    try {
      const result = await api.onboarding.reseed()
      if (!result.ok) {
        setSeedMessage(`恢复失败（不影响使用）：${result.error.message}`)
        return
      }
      setSeedMessage(describeSeedReport(result.data))
      const plan = await api.skills.seedPlan()
      if (plan.ok) setSeedPlan(plan.data)
    } finally {
      setReseeding(false)
    }
  }

  // 扩展落后时 noUi 开关不生效（策略由扩展侧解释，旧扩展不认这个字段）
  const noUiOutdated =
    permNoUi === 'allow' && permStatus?.installed === true && permStatus.upToDate === false

  const runCheck = async (): Promise<void> => {
    setChecking(true)
    try {
      const status = await locatePi(piCommand.trim().length === 0 ? {} : { path: piCommand.trim() })
      if (status !== undefined) setCheck(status)
    } finally {
      setChecking(false)
    }
  }

  const save = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    try {
      const saved = await saveSettings({
        piCommand: piCommand.trim().length === 0 ? 'pi' : piCommand.trim(),
        // 空字符串的语义是「恢复 pi 默认会话目录」
        sessionDir: sessionDir.trim(),
        maxActiveSessions: Number.parseInt(maxActiveSessions, 10),
        idleRecycleMinutes: Number.parseInt(idleRecycleMinutes, 10),
        theme,
        chatFontSize,
        approvalAlert,
        permission: {
          enabled: permEnabled,
          tools: permTools,
          noUi: permNoUi,
          timeoutMs: config.permission.timeoutMs
        }
      })
      // A44：保存成功即落定（config 已等于草稿，视觉无跳变），预览通道交回 config
      if (saved !== undefined) useAppStore.getState().setChatFontPreview(undefined)
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="settings" aria-label="设置">
      <h3>设置</h3>
      <dl className="settings__list">
        <div className="settings__row">
          <dt>
            <label htmlFor="pi-command">pi 可执行文件</label>
          </dt>
          <dd>
            <div className="field__row">
              <input
                id="pi-command"
                className="field__input"
                data-testid="settings-pi-command"
                type="text"
                value={piCommand}
                onChange={(event) => {
                  setPiCommand(event.target.value)
                }}
              />
              <button
                type="button"
                className="btn"
                data-testid="settings-pi-check"
                disabled={checking}
                onClick={() => {
                  void runCheck()
                }}
              >
                {checking ? '自检中…' : '定位 / 自检'}
              </button>
            </div>
            <SelfCheckView status={check} />
          </dd>
        </div>

        <div className="settings__row">
          <dt>
            <label htmlFor="session-dir">会话目录</label>
          </dt>
          <dd>
            <input
              id="session-dir"
              className="field__input"
              data-testid="settings-session-dir"
              type="text"
              placeholder="留空 = pi 默认（~/.pi/agent/sessions）"
              value={sessionDir}
              onChange={(event) => {
                setSessionDir(event.target.value)
              }}
            />
            <span className="settings__note">
              对应当前 pi 进程的 `--session-dir`；留空表示使用 pi 自己的默认位置
            </span>
          </dd>
        </div>

        <div className="settings__row">
          <dt>
            <label htmlFor="max-active">并行活跃会话上限</label>
          </dt>
          <dd>
            <input
              id="max-active"
              className="field__input field__input--number"
              data-testid="settings-max-active"
              type="number"
              min={1}
              max={10}
              value={maxActiveSessions}
              onChange={(event) => {
                setMaxActiveSessions(event.target.value)
              }}
            />
            <span className="settings__note">默认 3；超限时最久未活动的空闲会话会被回收</span>
          </dd>
        </div>

        <div className="settings__row">
          <dt>
            <label htmlFor="idle-recycle">空闲回收阈值（分钟）</label>
          </dt>
          <dd>
            <input
              id="idle-recycle"
              className="field__input field__input--number"
              data-testid="settings-idle-recycle"
              type="number"
              min={1}
              max={1440}
              value={idleRecycleMinutes}
              onChange={(event) => {
                setIdleRecycleMinutes(event.target.value)
              }}
            />
            <span className="settings__note">默认 30；只回收已 settled 的会话</span>
          </dd>
        </div>

        <div className="settings__row">
          <dt>
            <label htmlFor="theme">主题</label>
          </dt>
          <dd>
            <select
              id="theme"
              className="field__input"
              data-testid="settings-theme"
              value={theme}
              onChange={(event) => {
                setTheme(event.target.value as AppConfigView['theme'])
              }}
            >
              <option value="system">跟随系统</option>
              {THEMES.map((theme) => (
                <option key={theme.id} value={theme.id}>
                  {theme.label}
                </option>
              ))}
            </select>
            <span className="settings__note">
              立即生效并持久化；默认「pi 深色」沿用 pi 的视觉（Q6），另附几个常用社区配色
            </span>
          </dd>
        </div>
        <div className="settings__row">
          <dt>
            <label htmlFor="chat-font-size">对话字体大小</label>
          </dt>
          <dd>
            <select
              id="chat-font-size"
              className="field__input"
              data-testid="settings-chat-font-size"
              value={chatFontSize}
              onChange={(event) => {
                // A44：只写预览；真正的 DOM 写入者仍是 App 里的 useAppliedChatFont
                useAppStore
                  .getState()
                  .setChatFontPreview(event.target.value as AppConfigView['chatFontSize'])
              }}
            >
              {CHAT_FONT_SIZES.map((size) => (
                <option key={size.id} value={size.id}>
                  {`${size.label} (${String(size.px)}px)`}
                </option>
              ))}
            </select>
            <span className="settings__note">
              只影响对话正文；切换即时预览，点保存后记住；也可在对话头部一键切换
            </span>
          </dd>
        </div>
        <div className="settings__row">
          <dt>
            <label htmlFor="approval-alert">审批提醒</label>
          </dt>
          <dd>
            <select
              id="approval-alert"
              className="field__input"
              data-testid="settings-approval-alert"
              value={approvalAlert}
              onChange={(event) => {
                setApprovalAlert(event.target.value as AppConfigView['approvalAlert'])
              }}
            >
              {APPROVAL_ALERT_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {APPROVAL_ALERT_MODE_LABELS[mode]}
                </option>
              ))}
            </select>
            <span className="settings__note">
              审批请求会阻塞 agent 等待你的回答，超时自动拒绝。窗口不在前台时：跳回窗口并提醒 /
              只提醒 / 不提醒。全屏且系统通知被专注助手拦截时，可能只剩任务栏闪烁。
            </span>
          </dd>
        </div>
        <div className="settings__row">
          <dt>
            <label htmlFor="permission-enabled">工具审批</label>
          </dt>
          <dd>
            <label className="field__row" htmlFor="permission-enabled">
              <input
                id="permission-enabled"
                data-testid="settings-permission-enabled"
                type="checkbox"
                checked={permEnabled}
                onChange={(event) => {
                  setPermEnabled(event.target.checked)
                }}
              />
              <span>高风险工具执行前必须人工批准（默认开启，§Q4）</span>
            </label>
            <div className="field__row" data-testid="settings-permission-tools">
              {APPROVAL_TOOL_CHOICES.map((tool) => (
                <label key={tool.value} className="field__check">
                  <input
                    type="checkbox"
                    data-testid={`settings-permission-tool-${tool.value}`}
                    checked={permTools.includes(tool.value)}
                    onChange={(event) => {
                      setPermTools((current) =>
                        event.target.checked
                          ? [...new Set([...current, tool.value])]
                          : current.filter((item) => item !== tool.value)
                      )
                    }}
                  />
                  <span>{tool.label}</span>
                </label>
              ))}
            </div>
            <label className="field__row" htmlFor="permission-no-ui-allow">
              <input
                id="permission-no-ui-allow"
                data-testid="settings-permission-no-ui-allow"
                type="checkbox"
                checked={permNoUi === 'allow'}
                onChange={(event) => {
                  setPermNoUi(event.target.checked ? 'allow' : 'deny')
                }}
              />
              <span>无界面会话自动放行（子 Agent / 后台任务）</span>
            </label>
            <p className="settings__note" data-testid="settings-permission-no-ui-note">
              {
                '开启后，由本客户端派生的子 Agent 在 bash / powershell / write / edit 前不再询问你，等同于把这些工具的权限交给模型。关闭时子 Agent 的写入会被拒绝（默认行为）。'
              }
            </p>
            {noUiOutdated ? (
              <p className="settings__note" data-testid="settings-permission-no-ui-outdated">
                扩展版本落后，该开关需重装扩展后生效
              </p>
            ) : null}
            <span className="settings__note">
              审批策略在下次启动会话时随环境下发给扩展；已运行的会话保持原策略
            </span>
            <PermissionStatusView status={permStatus} />
          </dd>
        </div>
      </dl>

      <dl className="settings__list">
        <div className="settings__row">
          <dt>内置技能</dt>
          <dd>
            <div className="field__row">
              <span className="badge" data-testid="settings-bundled-skills-summary">
                {seedPlan === undefined
                  ? '读取中…'
                  : `已装 ${String(
                      seedPlan.items.filter(
                        (item) => item.action === 'noop' || item.action === 'upgrade'
                      ).length
                    )} 个 / 跳过 ${String(
                      seedPlan.items.filter(
                        (item) => item.action === 'user-owned' || item.action === 'user-modified'
                      ).length
                    )} 个${
                      seedPlan.tombstones.length === 0
                        ? ''
                        : ` / 已删除 ${String(seedPlan.tombstones.length)} 个`
                    }`}
              </span>
              <button
                type="button"
                className="btn"
                data-testid="settings-bundled-skills-restore"
                disabled={reseeding}
                onClick={() => {
                  void restoreBundledSkills()
                }}
              >
                {reseeding ? '恢复中…' : '恢复内置技能'}
              </button>
            </div>
            <span className="settings__note">
              内置技能随安装包提供，装在 pi 的全局技能目录（`&lt;agent-dir&gt;/skills`）。
              跳过的是「你改过内容」或「你已自建同名技能」的条目，恢复不会覆盖它们；
              你删掉的内置技能不会在重启后自己回来，只能用这个按钮恢复。
            </span>
            {seedMessage === undefined ? null : (
              <span className="settings__note" data-testid="settings-bundled-skills-message">
                {seedMessage}
              </span>
            )}
          </dd>
        </div>
      </dl>

      <div className="settings__actions">
        <button
          type="button"
          className="btn btn--primary"
          data-testid="settings-save"
          disabled={saving}
          onClick={() => {
            void save()
          }}
        >
          {saving ? '保存中…' : '保存设置'}
        </button>
      </div>
    </section>
  )
}

/** 三步自检的可视化（定位 → 版本 → RPC 连通性，§3.3 / A12） */
function SelfCheckView({ status }: { status: PiSelfCheckStatus | undefined }) {
  if (status === undefined) return null
  const steps = status.steps ?? []
  return (
    <div className="selfcheck" data-testid="self-check">
      <span
        className={
          status.state === 'ok'
            ? 'badge badge--ok'
            : status.state === 'unknown'
              ? 'badge'
              : 'badge badge--error'
        }
        data-testid="self-check-state"
      >
        {status.state === 'ok'
          ? `pi ${status.version ?? ''} 就绪`
          : status.state === 'missing'
            ? '未找到 pi'
            : status.state === 'unknown'
              ? '尚未自检'
              : '自检失败'}
      </span>
      {steps.length === 0 ? null : (
        <ol className="selfcheck__steps" data-testid="self-check-steps">
          {steps.map((step) => (
            <li key={step.id} className={`selfcheck__step selfcheck__step--${step.state}`}>
              <span className="selfcheck__label">
                {step.label}：{STEP_LABEL[step.state]}
              </span>
              {step.detail === undefined ? null : (
                <code className="selfcheck__detail">{step.detail}</code>
              )}
            </li>
          ))}
        </ol>
      )}
      {status.message === undefined ? null : <p className="settings__note">{status.message}</p>}
    </div>
  )
}
