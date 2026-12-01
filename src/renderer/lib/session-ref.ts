/**
 * 会话引用（给主进程推导工作区用）。
 *
 * 一次性说清为什么需要这个文件：
 *
 * `pkg:*` 与 `mcp:*` 的入参 schema 都写着「`sessionKey` 与 `sessionFile` 只能传一个」
 * —— 这是有意的：两者同时出现时，「以哪个为准」会变成调用方与主进程各说各话。
 * 但**任务对象本身可以同时有两者**：活跃任务在 `session:state` 回填 `sessionFile` 之后，
 * `sessionKey` 与 `filePath` 就并存在同一个 `TaskItem` 上。若调用方顺手把两个字段摊平成
 * 入参，就会撞上那条互斥校验，用户看到的是「通道 mcp:list 入参校验失败」这种跟操作
 * 毫无关系的报错。
 *
 * 所以：**构造引用的地方只走这里**，规则是
 * 1. 活会话优先（`sessionKey` 的 cwd 是进程事实，`filePath` 只是落盘位置）；
 * 2. 空串 / 纯空白一律视为「没有」（schema 要求 `min(1)`，传空串同样是校验失败）。
 */
export interface SessionRef {
  sessionKey?: string
  sessionFile?: string
}

/** 去掉首尾空白；空串等价于没传 */
function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/**
 * 构造互斥的会话引用。
 *
 * @param source 任务的会话字段（允许同时存在，本函数负责收敛成一个）
 * @returns `{ sessionKey }` / `{ sessionFile }` / `{}`（都没有 = 只看全局）
 */
export function toSessionRef(source?: {
  sessionKey?: string | undefined
  sessionFile?: string | undefined
}): SessionRef {
  const key = clean(source?.sessionKey)
  if (key !== undefined) return { sessionKey: key }
  const file = clean(source?.sessionFile)
  return file === undefined ? {} : { sessionFile: file }
}
