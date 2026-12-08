import { contextBridge, ipcRenderer } from 'electron'

import {
  IPC_EVENT_CHANNELS,
  IPC_INVOKE_CHANNELS,
  type EventChannel,
  type InvokeChannel
} from '../shared/ipc-channels'
import type { PiApi, Unsubscribe } from '../shared/contracts/api'

/**
 * preload：通过 contextBridge 暴露 `window.pi`（架构文档 §4.1、§5.4）。
 *
 * 安全约束：
 * - **只**暴露 §5.4 白名单方法，每个方法绑定固定通道；
 * - 不暴露 ipcRenderer / ipcRenderer.invoke 本身，也不接受 channel 字符串参数，
 *   因此 renderer 无法构造任意通道调用（§9.4 S2）；
 * - 本文件不 import zod（preload 运行在沙箱里，不应拉业务依赖）。
 */
function invoke<TOut>(channel: InvokeChannel, payload: unknown): Promise<TOut> {
  return ipcRenderer.invoke(channel, payload) as Promise<TOut>
}

function on<T>(channel: EventChannel, cb: (payload: T) => void): Unsubscribe {
  const listener = (_event: unknown, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: PiApi = {
  app: {
    getBoot: () => invoke(IPC_INVOKE_CHANNELS.appGetBoot, {}),
    diagnostics: () => invoke(IPC_INVOKE_CHANNELS.appDiagnostics, {}),
    copyText: (input) => invoke(IPC_INVOKE_CHANNELS.appCopyText, input)
  },
  pi: {
    locate: (input) => invoke(IPC_INVOKE_CHANNELS.piLocate, input ?? {}),
    updateCheck: () => invoke(IPC_INVOKE_CHANNELS.piUpdateCheck, {}),
    updateApply: (input) => invoke(IPC_INVOKE_CHANNELS.piUpdateApply, input),
    updateCancel: () => invoke(IPC_INVOKE_CHANNELS.piUpdateCancel, {})
  },
  // A48：引导（只读状态；start/cancel/dismiss 的 handler 排在 S2，调用会得到
  // NOT_IMPLEMENTED —— 静默假装成功会让 UI 以为装上了）
  onboarding: {
    state: () => invoke(IPC_INVOKE_CHANNELS.onboardingState, {}),
    start: (input) => invoke(IPC_INVOKE_CHANNELS.onboardingStart, input),
    cancel: () => invoke(IPC_INVOKE_CHANNELS.onboardingCancel, {}),
    dismiss: () => invoke(IPC_INVOKE_CHANNELS.onboardingDismiss, {}),
    // A48 S3：重播内置技能（设置页「恢复内置技能」）
    reseed: () => invoke(IPC_INVOKE_CHANNELS.onboardingReseed, {})
  },
  session: {
    list: (input) => invoke(IPC_INVOKE_CHANNELS.sessionList, input ?? {}),
    history: (input) => invoke(IPC_INVOKE_CHANNELS.sessionHistory, input),
    create: (input) => invoke(IPC_INVOKE_CHANNELS.sessionCreate, input),
    resume: (input) => invoke(IPC_INVOKE_CHANNELS.sessionResume, input),
    fork: (input) => invoke(IPC_INVOKE_CHANNELS.sessionFork, input),
    forkPoints: (input) => invoke(IPC_INVOKE_CHANNELS.sessionForkPoints, input),
    switchAgent: (input) => invoke(IPC_INVOKE_CHANNELS.sessionSwitchAgent, input),
    compact: (input) => invoke(IPC_INVOKE_CHANNELS.sessionCompact, input),
    prompt: (input) => invoke(IPC_INVOKE_CHANNELS.sessionPrompt, input),
    abort: (input) => invoke(IPC_INVOKE_CHANNELS.sessionAbort, input),
    dispose: (input) => invoke(IPC_INVOKE_CHANNELS.sessionDispose, input),
    state: (input) => invoke(IPC_INVOKE_CHANNELS.sessionState, input),
    stats: (input) => invoke(IPC_INVOKE_CHANNELS.sessionStats, input),
    setName: (input) => invoke(IPC_INVOKE_CHANNELS.sessionSetName, input),
    delete: (input) => invoke(IPC_INVOKE_CHANNELS.sessionDelete, input)
  },
  skills: {
    list: (input) => invoke(IPC_INVOKE_CHANNELS.skillsList, input ?? {}),
    preview: (input) => invoke(IPC_INVOKE_CHANNELS.skillsPreview, input),
    install: (input) => invoke(IPC_INVOKE_CHANNELS.skillsInstall, input),
    // A48 S3：内置技能播种计划（只读，不落盘）
    seedPlan: () => invoke(IPC_INVOKE_CHANNELS.skillsSeedPlan, {})
  },
  pkg: {
    list: (input) => invoke(IPC_INVOKE_CHANNELS.pkgList, input ?? {}),
    preview: (input) => invoke(IPC_INVOKE_CHANNELS.pkgPreview, input),
    install: (input) => invoke(IPC_INVOKE_CHANNELS.pkgInstall, input),
    installCancel: () => invoke(IPC_INVOKE_CHANNELS.pkgInstallCancel, {})
  },
  // A43：连接器（MCP）。字段来自既有 `PiInvokeApi` 契约（api.ts / ipc-channels.ts 已声明），
  // 这里补齐 preload 实现，否则 `api: PiApi` 赋值不成立；主进程 handler 由 MCP 任务补齐。
  mcp: {
    list: (input) => invoke(IPC_INVOKE_CHANNELS.mcpList, input ?? {}),
    upsert: (input) => invoke(IPC_INVOKE_CHANNELS.mcpUpsert, input),
    remove: (input) => invoke(IPC_INVOKE_CHANNELS.mcpRemove, input),
    setEnabled: (input) => invoke(IPC_INVOKE_CHANNELS.mcpSetEnabled, input),
    probe: (input) => invoke(IPC_INVOKE_CHANNELS.mcpProbe, input),
    probeOne: (input) => invoke(IPC_INVOKE_CHANNELS.mcpProbeOne, input)
  },
  agents: {
    list: (input) => invoke(IPC_INVOKE_CHANNELS.agentsList, input ?? {})
  },
  models: {
    read: () => invoke(IPC_INVOKE_CHANNELS.modelsRead, {}),
    setDefault: (input) => invoke(IPC_INVOKE_CHANNELS.modelsSetDefault, input),
    upsertProvider: (input) => invoke(IPC_INVOKE_CHANNELS.modelsUpsertProvider, input),
    removeProvider: (input) => invoke(IPC_INVOKE_CHANNELS.modelsRemoveProvider, input),
    upsertModel: (input) => invoke(IPC_INVOKE_CHANNELS.modelsUpsertModel, input),
    removeModel: (input) => invoke(IPC_INVOKE_CHANNELS.modelsRemoveModel, input)
  },
  model: {
    list: () => invoke(IPC_INVOKE_CHANNELS.modelList, {}),
    set: (input) => invoke(IPC_INVOKE_CHANNELS.modelSet, input)
  },
  config: {
    update: (input) => invoke(IPC_INVOKE_CHANNELS.configUpdate, input)
  },
  extui: {
    respond: (input) => invoke(IPC_INVOKE_CHANNELS.extuiRespond, input)
  },
  permission: {
    status: () => invoke(IPC_INVOKE_CHANNELS.permissionStatus, {})
  },
  fs: {
    pickDirectory: (input) => invoke(IPC_INVOKE_CHANNELS.fsPickDirectory, input ?? {}),
    pickWorkspaceFile: (input) => invoke(IPC_INVOKE_CHANNELS.fsPickWorkspaceFile, input),
    listWorkspaceDir: (input) => invoke(IPC_INVOKE_CHANNELS.fsListWorkspaceDir, input),
    listArtifacts: (input) => invoke(IPC_INVOKE_CHANNELS.fsListArtifacts, input),
    readText: (input) => invoke(IPC_INVOKE_CHANNELS.fsReadText, input),
    diff: (input) => invoke(IPC_INVOKE_CHANNELS.fsDiff, input)
  },
  artifact: {
    open: (input) => invoke(IPC_INVOKE_CHANNELS.artifactOpen, input)
  },
  events: {
    onRecord: (cb) => on(IPC_EVENT_CHANNELS.record, cb),
    onExtUi: (cb) => on(IPC_EVENT_CHANNELS.extui, cb),
    onStatus: (cb) => on(IPC_EVENT_CHANNELS.status, cb),
    onPiStatus: (cb) => on(IPC_EVENT_CHANNELS.piStatus, cb),
    onDiagnostic: (cb) => on(IPC_EVENT_CHANNELS.diagnostic, cb),
    onPiUpdate: (cb) => on(IPC_EVENT_CHANNELS.piUpdate, cb),
    onPkgInstall: (cb) => on(IPC_EVENT_CHANNELS.pkgInstall, cb),
    onOnboarding: (cb) => on(IPC_EVENT_CHANNELS.onboarding, cb)
  }
}

contextBridge.exposeInMainWorld('pi', api)
