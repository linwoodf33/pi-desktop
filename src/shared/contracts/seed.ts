import { z } from 'zod'

/**
 * 内置技能播种（A48 S3）的 IPC 形态。
 *
 * 与 `skill-seeder.ts` 的服务层类型同构，但**刻意不复用**：服务层要能注入 fs / lock，
 * 这里只描述「跨进程传递的那几个字段」。两边字段名保持一致，改一处必须改另一处。
 */

/** 判定矩阵的六种结果（与文档 §3.3(b) 对应） */
export const seedActionSchema = z.enum([
  'seed',
  'upgrade',
  'noop',
  'user-modified',
  'user-owned',
  'suppressed'
])

export const seedPlanItemSchema = z.object({
  name: z.string(),
  action: seedActionSchema,
  /** 内置版本 */
  version: z.string(),
  /** 目标目录里标记记录的版本（有标记时） */
  installedVersion: z.string().optional()
})

export const seedPlanSchema = z.object({
  bundledVersion: z.string(),
  items: z.array(seedPlanItemSchema),
  /** 当前 agentDir 桶里的 tombstone（用户在上一版删掉的内置技能） */
  tombstones: z.array(z.string())
})

export type SeedPlanView = z.infer<typeof seedPlanSchema>

/**
 * 报告形态：`applied` = 真跑了一轮；`busy` = 维护锁被占、**未改动任何文件**；
 * `error` = 整体失败。三者必须分开，否则 UI 会把「什么都没做」显示成「成功」。
 */
export const seedStatusSchema = z.enum(['applied', 'busy', 'error'])

export type SeedStatusView = z.infer<typeof seedStatusSchema>

export const seedReportSchema = z.object({
  ok: z.boolean(),
  status: seedStatusSchema,
  seeded: z.array(z.string()),
  upgraded: z.array(z.string()),
  skippedUserModified: z.array(z.string()),
  skippedUserOwned: z.array(z.string()),
  suppressed: z.array(z.string()),
  unchanged: z.array(z.string()),
  failed: z.array(z.object({ name: z.string(), reason: z.string() })),
  /** 崩溃窗口恢复：从 `.pi-desktop-old-*` 挪回原位的技能名 */
  recovered: z.array(z.string()),
  agentDir: z.string(),
  message: z.string().optional()
})

export type SeedReportView = z.infer<typeof seedReportSchema>
