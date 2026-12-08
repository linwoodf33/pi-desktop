import { z } from 'zod'

/**
 * 技能目录契约（A31）。
 *
 * pi 的技能遵循 Agent Skills 规范：**一个目录 + 其中的 `SKILL.md`**（frontmatter
 * `name` / `description`，正文是该技能的完整指令）。pi 只把 name/description 暴露给模型，
 * 真正加载正文是在需要时 —— 客户端这里做的是「只读清单」，不执行、不读取正文。
 */
export const skillSummarySchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  /** 定义所在目录的分段（相对扫描根），供树状分组 */
  group: z.array(z.string()),
  scope: z.enum(['global', 'project']),
  /**
   * A48：来源标注，**仅用于 UI 展示**，不参与 pi 的加载与优先级。
   *
   * - `bundled`：由本客户端播种（目录里有我们的 `.pi-desktop-seed.json`，且名字在 manifest 里）
   * - `user`：用户自己装/自己写的全局技能
   * - `project`：项目级 `.pi/skills` / `.agents/skills`
   *
   * 可选是为了兼容旧 payload；新版本主进程总会带上。
   */
  origin: z.enum(['bundled', 'user', 'project']).optional(),
  /** SKILL.md 绝对路径（诊断用；不返回正文） */
  file: z.string()
})

export type SkillSummary = z.infer<typeof skillSummarySchema>

export const skillCatalogViewSchema = z.object({
  skills: z.array(skillSummarySchema)
})

export type SkillCatalogView = z.infer<typeof skillCatalogViewSchema>

/** A32：从 URL 安装公开技能 */
export const skillInstallInputSchema = z
  .object({
    url: z.string().min(1).max(2048),
    scope: z.enum(['global', 'project']),
    /** 覆盖同名技能（默认拒绝，避免悄悄替换用户自己的定义） */
    overwrite: z.boolean().optional(),
    /** 项目级安装需要会话引用（主进程据此确定工作区） */
    sessionKey: z.string().min(1).max(128).optional(),
    sessionFile: z.string().min(1).max(2048).optional()
  })
  .strict()
  /**
   * 会话引用互斥（与 `pkg:*` / `mcp:*` 同一条规则）。
   *
   * 为什么必须有：renderer 侧的任务对象可以**同时**持有 `sessionKey` 与 `filePath`
   * （活跃会话在 `session:state` 回填后），顺手摊平就会一次带两个。两者同时出现时
   * 「以哪个为准」没有唯一答案，与其猜不如拒 —— 客户端侧统一用
   * `renderer/lib/session-ref.ts#toSessionRef` 收敛成互斥形态。
   */
  .refine((value) => !(value.sessionKey !== undefined && value.sessionFile !== undefined), {
    message: 'sessionKey 与 sessionFile 只能传一个'
  })

export type SkillInstallInput = z.infer<typeof skillInstallInputSchema>

export const skillInstallPreviewSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  sourceUrl: z.string(),
  bytes: z.number()
})

export type SkillInstallPreview = z.infer<typeof skillInstallPreviewSchema>

export const skillInstallResultSchema = skillInstallPreviewSchema.extend({
  /** 落盘的 SKILL.md 绝对路径 */
  path: z.string()
})

export type SkillInstallResult = z.infer<typeof skillInstallResultSchema>
