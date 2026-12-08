import { z } from 'zod'

import { IPC_INVOKE_CHANNELS, type InvokeChannel } from '../ipc-channels'
import { sessionKeySchema } from './common'
import {
  mcpProbeInputSchema,
  mcpProbeOneInputSchema,
  mcpRemoveInputSchema,
  mcpSetEnabledInputSchema,
  mcpUpsertInputSchema
} from './mcp'
import {
  removeModelInputSchema,
  removeProviderInputSchema,
  setDefaultModelInputSchema,
  upsertModelInputSchema,
  upsertProviderInputSchema
} from './model-config'
import { pkgInstallInputSchema, pkgListInputSchema, pkgPreviewInputSchema } from './packages'
import { skillInstallInputSchema } from './skills'
import { permissionPolicySchema, sessionToolModeSchema } from './types'
import { CHAT_FONT_SIZE_IDS } from './chat-font'
import { APPROVAL_ALERT_MODES } from './approval-alert'
import { THEME_IDS } from './theme'
import { onboardingStartInputSchema } from './onboarding'
import { piUpdateApplyInputSchema } from './update'

/**
 * 各 invoke 通道的入参 schema（架构文档 §5.4 入参列）。
 *
 * 约定：
 * - 一律 `.strict()`：多余字段直接 VALIDATION，避免 renderer 误传被静默忽略；
 * - 用 `IPC_INVOKE_CHANNELS.x` 作为计算键，保证「白名单通道」与「schema 表」由类型系统强制对齐。
 */

export const emptyInputSchema = z.object({}).strict()

export const piLocateInputSchema = z
  .object({
    path: z.string().min(1).optional()
  })
  .strict()

export const sessionListInputSchema = z
  .object({
    cwd: z.string().min(1).optional(),
    cursor: z.string().min(1).optional()
  })
  .strict()

export const sessionCreateInputSchema = z
  .object({
    cwd: z.string().min(1),
    model: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    /** 起始模式 = pi 的工具选择（见 types.ts#sessionToolModeSchema 的说明） */
    toolMode: sessionToolModeSchema.optional(),
    /** 会话身份 agent（`--agent`）：值必须来自 `agents:list` 的扫描结果 */
    agent: z.string().min(1).max(128).optional()
  })
  .strict()

/**
 * A18：列 agent 目录时可以带工作目录（用于扫描项目级 `.pi/agents`）。
 * `force` 让用户能主动重试探测（超时不再需要重启应用）。
 */
export const agentsListInputSchema = z
  .object({
    cwd: z.string().min(1).max(2048).optional(),
    force: z.boolean().optional()
  })
  .strict()

export const sessionResumeInputSchema = z
  .object({
    sessionFile: z.string().min(1)
  })
  .strict()

/**
 * `session:history` 入参（M3 补充通道）。
 *
 * `sessionFile` 必须位于当前会话目录内（主进程侧做前缀校验，见 services/session-history.ts）；
 * `maxRecords` 只是展示上限，不改变“截断要显式提示”的约束。
 * `allowMissing`（M4 复核修复 B1）只给 fork 编排用：新会话文件可能还没落盘，按空会话返回。
 */
export const sessionHistoryInputSchema = z
  .object({
    sessionFile: z.string().min(1),
    maxRecords: z.number().int().positive().max(20000).optional(),
    allowMissing: z.boolean().optional()
  })
  .strict()

export const sessionForkInputSchema = z
  .object({
    sessionKey: sessionKeySchema,
    /**
     * 分叉点：pi `fork` 的 `entryId`（docs/rpc-commands.md#fork，用户消息 entry 的 id）。
     * 省略时退化为 CLI `--fork <sessionFile>` 复制整条分支。
     */
    entryId: z.string().min(1).optional(),
    /** @deprecated M2 字段名（当时直接透传给 `fork.entryId`），新代码用 entryId */
    messageId: z.string().min(1).optional()
  })
  .strict()
  .refine((value) => !(value.entryId !== undefined && value.messageId !== undefined), {
    message: 'entryId 与 messageId 不能同时提供（二者同义）'
  })

export const sessionPromptInputSchema = z
  .object({
    sessionKey: sessionKeySchema,
    /** A19：允许只有图片、没有文字（截图直接问「这是什么」），但两者不能都空 */
    message: z.string(),
    images: z.array(z.string().min(1)).max(4).optional(),
    /** busy 时必带（§7 约束 5）：steer = 打断当前步，followUp = 排队 */
    streamingBehavior: z.enum(['steer', 'followUp']).optional()
  })
  .strict()
  .superRefine((value, context) => {
    const hasText = value.message.trim().length > 0
    const hasImages = (value.images?.length ?? 0) > 0
    if (!hasText && !hasImages) {
      context.addIssue({
        code: 'custom',
        path: ['message'],
        message: '消息与图片不能同时为空'
      })
    }
  })

/**
 * A39：删除本地会话文件（移到系统回收站）。
 *
 * `sessionId` 可选：给了就必须与文件**当前**解析出的会话 id 一致
 * （防「同一路径被换成另一个会话」后误删）。路径边界与活跃会话拒绝全在主进程判定。
 */
export const sessionDeleteInputSchema = z
  .object({
    sessionFile: z.string().min(1).max(4096),
    sessionId: z.string().min(1).max(128).optional()
  })
  .strict()

/** A23：改会话名。会话引用二选一：活跃会话 `sessionKey` / 历史任务 `sessionFile` */
export const sessionSetNameInputSchema = z
  .object({
    sessionKey: sessionKeySchema.optional(),
    sessionFile: z.string().min(1).max(2048).optional(),
    name: z.string().min(1).max(120)
  })
  .strict()
  .refine((value) => value.sessionKey !== undefined || value.sessionFile !== undefined, {
    message: '需要 sessionKey 或 sessionFile'
  })

export const sessionKeyInputSchema = z
  .object({
    sessionKey: sessionKeySchema
  })
  .strict()

/**
 * A40：专家名。消息体是**单行命令文本**（`/agent <name>`），所以禁止 CR/LF 与控制字符
 * ——否则一个名字就能在扩展命令里注入第二行/第二个参数（F4、R10）。
 */
const agentNameSchema = z
  .string()
  .min(1)
  .max(64)
  // 排除控制字符是本 schema 的**目的**（防扩展命令注入换行/第二参数），并非误报
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\r\n\u0000-\u001f\u007f]+$/)

/** A40：运行中切换专家（扩展命令 `/agent <name|none>`，不重建会话） */
export const sessionSwitchAgentInputSchema = z
  .object({
    sessionKey: sessionKeySchema,
    /** `null` = 清除（回落到默认专家） */
    agent: agentNameSchema.nullable()
  })
  .strict()

/**
 * A41：手动压缩上下文（pi `compact`）。
 *
 * `customInstructions` 在 V1 只做 schema 预留（UI 不发；服务层接收但不落 RPC）。
 */
export const sessionCompactInputSchema = z
  .object({
    sessionKey: sessionKeySchema,
    customInstructions: z.string().min(1).max(2000).optional()
  })
  .strict()

/**
 * ��置持久化入参（M4 补充通道 `config:update`）。
 *
 * 只接受偏好字段，且**显式拒绝**任何疑似密钥字段（§3.2、§7 约束 9/12、§9.1 U14）。
 */
export const SECRET_FIELD_PATTERN = /(token|password|secret|apikey|api_key|credential|private)/i

const configPatchShape = z
  .object({
    piCommand: z.string().min(1).max(1024).optional(),
    /** 空字符串 = 恢复 pi 默认会话目录 */
    sessionDir: z.string().max(1024).optional(),
    workspaceRoots: z.array(z.string().min(1).max(1024)).max(64).optional(),
    maxActiveSessions: z.number().int().min(1).max(10).optional(),
    idleRecycleMinutes: z.number().int().min(1).max(1440).optional(),
    // 接受现役主题 id + 历史值（`dark`/`light`，v0.1 遗留），写入前由 config-store 归一
    theme: z.enum([...THEME_IDS, 'dark', 'light']).optional(),
    // A44：对话正文字号档位（**不带 default**：补丁里缺字段就是「不改」，不能被默认值污染）
    chatFontSize: z.enum([...CHAT_FONT_SIZE_IDS]).optional(),
    // A45：审批提醒档位（**不带 default**：补丁缺字段就是「不改」）
    approvalAlert: z.enum([...APPROVAL_ALERT_MODES]).optional(),
    /** M5：审批策略（整对象替换；下次 spawn 时随环境下发给扩展） */
    permission: permissionPolicySchema.optional()
  })
  .strict()

/**
 * 拒绝疑似密钥字段：zod 的 strict 已拒绝未知键，这里再对**已知键名**做一次模式校验，
 * 防止未来给 schema 加字段时不小心引入 `piToken` 这类名字。
 */
export const configUpdateInputSchema = configPatchShape.superRefine((value, ctx) => {
  for (const key of Object.keys(value)) {
    if (SECRET_FIELD_PATTERN.test(key)) {
      ctx.addIssue({ code: 'custom', path: [key], message: '配置不得包含疑似密钥字段' })
    }
  }
})

export type ConfigUpdateInput = z.input<typeof configPatchShape>

export const modelSetInputSchema = z
  .object({
    sessionKey: sessionKeySchema,
    model: z.string().min(1),
    thinkingLevel: z.string().min(1).optional()
  })
  .strict()

/**
 * `extui:respond` 入参（M5 从 `response: unknown` 收窄为受控联合）。
 *
 * 只允许两种回包：选中某个**选项文案**（`kind:'select'`）或取消/拒绝（`kind:'cancel'`）。
 * 具体文案必须属于该请求的 `options`（主进程逐条比对，伪造成不在清单里的值会被 `VALIDATION` 拒绝），
 * 这样即使 renderer 被注入，也无法构造非预期的 `extension_ui_response`。
 */
export const extuiResponseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('select'), value: z.string().min(1).max(200) }).strict(),
  z.object({ kind: z.literal('cancel') }).strict()
])
export type ExtUiResponseInputDto = z.infer<typeof extuiResponseSchema>

export const extuiRespondInputSchema = z
  .object({
    sessionKey: sessionKeySchema,
    requestId: z.string().min(1).max(256),
    response: extuiResponseSchema
  })
  .strict()

export const fsPickDirectoryInputSchema = z
  .object({
    defaultPath: z.string().min(1).optional()
  })
  .strict()

/**
 * 产物通道的「会话引用」（M6 对 §5.4 的补充）。
 *
 * §5.4 只给了 `sessionKey`，但右栏产物面板对**已回放的历史任务**同样要能扫工作区
 *（历史任务没有活着的 pi 进程，只有会话文件）。因此允许二选一：
 * - `sessionKey`：活跃会话（主进程从 SessionService 拿 cwd，可信来源）；
 * - `sessionFile`：会话 JSONL（主进程按会话根校验后读 header 里的 cwd）。
 *
 * 两者互斥；都不传时**只能**用绝对路径 + 全局工作区白名单（`fs:readText` / `artifact:open`
 * 的普通用法），且白名单里的根一律由主进程推导，renderer 无法自己新增根。
 */
const sessionRefShape = {
  sessionKey: sessionKeySchema.optional(),
  sessionFile: z.string().min(1).max(4096).optional()
} as const

function refineSessionRef<
  T extends { sessionKey?: string | undefined; sessionFile?: string | undefined }
>(value: T, ctx: z.RefinementCtx): void {
  if (value.sessionKey !== undefined && value.sessionFile !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['sessionKey'],
      message: 'sessionKey 与 sessionFile 不能同时提供'
    })
  }
}

/**
 * A22：选择工作区文件。
 *
 * 会话引用二选一：活跃会话用 `sessionKey`，历史（回放）任务用 `sessionFile`
 * —— 后者让「选中已有任务后引用文件」也能正确定位到**该任务**的工作区，
 * 而不是退回到进程启动目录。
 */
export const fsPickWorkspaceFileInputSchema = z
  .object({
    sessionKey: sessionKeySchema.optional(),
    sessionFile: z.string().min(1).max(2048).optional(),
    defaultPath: z.string().min(1).max(2048).optional(),
    /** 选文件还是文件夹（Windows 上原生对话框只能二选一） */
    kind: z.enum(['file', 'directory']).optional()
  })
  .strict()
  .refine((value) => value.sessionKey !== undefined || value.sessionFile !== undefined, {
    message: '需要 sessionKey 或 sessionFile 以确定工作区'
  })

export const fsListArtifactsInputSchema = z
  .object({ ...sessionRefShape })
  .strict()
  .superRefine(refineSessionRef)

/**
 * `fs:readText` 入参（M6）。
 *
 * - `path`：工作区相对路径（配合会话引用）或绝对路径（必须落在主进程的工作区白名单内）；
 * - `maxBytes`：默认 64KB、上限 64KB（§7 约束 14）；
 * - `offset`：字节偏移，支持分页（不能超过文件大小）。
 */
export const fsReadTextInputSchema = z
  .object({
    path: z.string().min(1).max(4096),
    /** 预览上限（§7 约束 14：预览 64KB） */
    maxBytes: z
      .number()
      .int()
      .positive()
      .max(64 * 1024)
      .optional(),
    offset: z
      .number()
      .int()
      .nonnegative()
      .max(64 * 1024 * 1024)
      .optional(),
    ...sessionRefShape
  })
  .strict()
  .superRefine(refineSessionRef)

export const fsDiffInputSchema = z
  .object({
    path: z.string().min(1).max(4096),
    /** §5.4 的必需字段；历史任务用 `sessionFile` 代替（M6 补充） */
    sessionKey: sessionKeySchema.optional(),
    sessionFile: z.string().min(1).max(4096).optional()
  })
  .strict()
  .superRefine(refineSessionRef)

export const artifactOpenInputSchema = z
  .object({
    path: z.string().min(1).max(4096),
    ...sessionRefShape
  })
  .strict()
  .superRefine(refineSessionRef)

/**
 * 通道 → 入参 schema。类型标注为 Record<InvokeChannel, ...>，
 * 少一个通道或写错通道名都会在 typecheck 阶段报错。
 */
export const invokeInputSchemas = {
  [IPC_INVOKE_CHANNELS.appGetBoot]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.appDiagnostics]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.appCopyText]: z.object({ text: z.string().min(1).max(20_000) }).strict(),
  [IPC_INVOKE_CHANNELS.piLocate]: piLocateInputSchema,
  [IPC_INVOKE_CHANNELS.piUpdateCheck]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.piUpdateApply]: piUpdateApplyInputSchema,
  [IPC_INVOKE_CHANNELS.piUpdateCancel]: emptyInputSchema,
  /**
   * A48：引导（onboarding）。
   * `state` / `dismiss` / `cancel` 都没有入参（状态从机器事实现算，作业唯一）；
   * `start` 的形态先定下来，S2 接线时不改契约。
   */
  [IPC_INVOKE_CHANNELS.onboardingState]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.onboardingStart]: onboardingStartInputSchema,
  [IPC_INVOKE_CHANNELS.onboardingCancel]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.onboardingDismiss]: emptyInputSchema,
  // A48 S3：重播内置技能（无入参；tombstone 清理与落位全在服务层）
  [IPC_INVOKE_CHANNELS.onboardingReseed]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.sessionList]: sessionListInputSchema,
  [IPC_INVOKE_CHANNELS.sessionHistory]: sessionHistoryInputSchema,
  [IPC_INVOKE_CHANNELS.sessionCreate]: sessionCreateInputSchema,
  [IPC_INVOKE_CHANNELS.sessionResume]: sessionResumeInputSchema,
  [IPC_INVOKE_CHANNELS.sessionFork]: sessionForkInputSchema,
  [IPC_INVOKE_CHANNELS.sessionPrompt]: sessionPromptInputSchema,
  [IPC_INVOKE_CHANNELS.sessionAbort]: sessionKeyInputSchema,
  [IPC_INVOKE_CHANNELS.sessionDispose]: sessionKeyInputSchema,
  [IPC_INVOKE_CHANNELS.sessionState]: sessionKeyInputSchema,
  [IPC_INVOKE_CHANNELS.sessionStats]: sessionKeyInputSchema,
  [IPC_INVOKE_CHANNELS.sessionSetName]: sessionSetNameInputSchema,
  [IPC_INVOKE_CHANNELS.sessionDelete]: sessionDeleteInputSchema,
  [IPC_INVOKE_CHANNELS.sessionForkPoints]: sessionKeyInputSchema,
  [IPC_INVOKE_CHANNELS.sessionSwitchAgent]: sessionSwitchAgentInputSchema,
  [IPC_INVOKE_CHANNELS.sessionCompact]: sessionCompactInputSchema,
  [IPC_INVOKE_CHANNELS.modelList]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.modelSet]: modelSetInputSchema,
  [IPC_INVOKE_CHANNELS.modelsRead]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.modelsSetDefault]: setDefaultModelInputSchema,
  [IPC_INVOKE_CHANNELS.modelsUpsertProvider]: upsertProviderInputSchema,
  [IPC_INVOKE_CHANNELS.modelsRemoveProvider]: removeProviderInputSchema,
  [IPC_INVOKE_CHANNELS.modelsUpsertModel]: upsertModelInputSchema,
  [IPC_INVOKE_CHANNELS.modelsRemoveModel]: removeModelInputSchema,
  [IPC_INVOKE_CHANNELS.agentsList]: agentsListInputSchema,
  [IPC_INVOKE_CHANNELS.skillsList]: agentsListInputSchema,
  [IPC_INVOKE_CHANNELS.skillsPreview]: skillInstallInputSchema,
  [IPC_INVOKE_CHANNELS.skillsInstall]: skillInstallInputSchema,
  // A48 S3：播种计划（只读）
  [IPC_INVOKE_CHANNELS.skillsSeedPlan]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.pkgList]: pkgListInputSchema,
  [IPC_INVOKE_CHANNELS.pkgPreview]: pkgPreviewInputSchema,
  [IPC_INVOKE_CHANNELS.pkgInstall]: pkgInstallInputSchema,
  [IPC_INVOKE_CHANNELS.pkgInstallCancel]: emptyInputSchema,
  /**
   * A43：MCP 连接器。
   *
   * 入参里**没有** path / agentDir / projectRoot：目标文件由 `scope` + 主进程推导的工作区决定，
   * renderer 无法指定任意路径（与 `fs:*` / `pkg:*` 同一口径）。
   * `mcp:list` 与 `mcp:probe` 都只带会话引用（用于推导项目级工作区），故共用同一份 schema。
   */
  [IPC_INVOKE_CHANNELS.mcpList]: mcpProbeInputSchema,
  [IPC_INVOKE_CHANNELS.mcpUpsert]: mcpUpsertInputSchema,
  [IPC_INVOKE_CHANNELS.mcpRemove]: mcpRemoveInputSchema,
  [IPC_INVOKE_CHANNELS.mcpSetEnabled]: mcpSetEnabledInputSchema,
  [IPC_INVOKE_CHANNELS.mcpProbe]: mcpProbeInputSchema,
  [IPC_INVOKE_CHANNELS.mcpProbeOne]: mcpProbeOneInputSchema,
  [IPC_INVOKE_CHANNELS.configUpdate]: configUpdateInputSchema,
  [IPC_INVOKE_CHANNELS.permissionStatus]: emptyInputSchema,
  [IPC_INVOKE_CHANNELS.extuiRespond]: extuiRespondInputSchema,
  [IPC_INVOKE_CHANNELS.fsPickDirectory]: fsPickDirectoryInputSchema,
  [IPC_INVOKE_CHANNELS.fsPickWorkspaceFile]: fsPickWorkspaceFileInputSchema,
  [IPC_INVOKE_CHANNELS.fsListWorkspaceDir]: z
    .object({
      sessionKey: sessionKeySchema.optional(),
      sessionFile: z.string().min(1).max(2048).optional(),
      /** 工作区相对路径；省略 = 工作区根 */
      path: z.string().max(2048).optional()
    })
    .strict()
    .refine((value) => value.sessionKey !== undefined || value.sessionFile !== undefined, {
      message: '需要 sessionKey 或 sessionFile 以确定工作区'
    }),
  [IPC_INVOKE_CHANNELS.fsListArtifacts]: fsListArtifactsInputSchema,
  [IPC_INVOKE_CHANNELS.fsReadText]: fsReadTextInputSchema,
  [IPC_INVOKE_CHANNELS.fsDiff]: fsDiffInputSchema,
  [IPC_INVOKE_CHANNELS.artifactOpen]: artifactOpenInputSchema
} satisfies Record<InvokeChannel, z.ZodType>

/** 供 router 统一取 schema（避免把 satisfies 收窄成字面量键联合后失去索引能力） */
export function getInputSchema(channel: InvokeChannel): z.ZodType {
  return invokeInputSchemas[channel]
}
