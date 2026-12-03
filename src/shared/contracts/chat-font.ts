/**
 * 对话区字体大小注册表（单一真源，A44）。
 *
 * 为什么单独一个文件而不是塞进 `theme.ts`：主题是「颜色集合」，字号是「排版档位」，
 * 生命周期不同（字号不随 `prefers-color-scheme` 重算）。写成 TS 而不是 CSS 的理由与主题一致：
 * 设置面板选项、单测、E2E 断言都读同一份数据，样式表里只留一份默认值兜底首帧。
 *
 * 落点只有一个：`.pane--chat .msg__body`（对话消息正文，含 markdown）。
 * 工具卡、角色标签、时间戳、composer 输入框、右栏产物与任务清单**不跟随**。
 */

/** 可选档位（顺序即设置页选项顺序） */
export const CHAT_FONT_SIZE_IDS = ['small', 'medium', 'large'] as const
export type ChatFontSizeId = (typeof CHAT_FONT_SIZE_IDS)[number]

export interface ChatFontSizeDefinition {
  id: ChatFontSizeId
  /** 设置页选项文案（`小` / `中` / `大`） */
  label: string
  /** 正文基准字号（px） */
  px: number
}

/**
 * 三档取值：12 / 13 / 15。
 *
 * `medium` 的 13px **必须等于** `styles.css` 里 `body` 的现值，
 * 这样默认档（也是老配置的回落档）零视觉回归。
 * 上限取 15 而不是 16：再往上一档会把 `.md h1` 顶到约 17.2px，
 * 与 `pane__header h2` 的 13px 反差过大，长行中文也会明显变窄。
 */
export const CHAT_FONT_SIZES: readonly ChatFontSizeDefinition[] = [
  { id: 'small', label: '小', px: 12 },
  { id: 'medium', label: '中', px: 13 },
  { id: 'large', label: '大', px: 15 }
]

/** 默认档（中档 = 现值 13px） */
export const DEFAULT_CHAT_FONT_SIZE: ChatFontSizeId = 'medium'

/**
 * 未知值回落默认档（主进程合并补丁 + 设置页回填都用它）。
 *
 * 与 `normalizeThemeId` 保持同一风格：大小写不匹配也算未知（不做大小写折叠）。
 */
export function normalizeChatFontSize(value: unknown): ChatFontSizeId {
  return typeof value === 'string' && (CHAT_FONT_SIZE_IDS as readonly string[]).includes(value)
    ? (value as ChatFontSizeId)
    : DEFAULT_CHAT_FONT_SIZE
}

/**
 * 档位 → CSS 变量表（`{ '--chat-font-size': '13px' }`）。
 *
 * `undefined` 表示「还没有配置」：返回空表，由样式表里的 `:root` 默认值兜底首帧。
 * 未知字符串按默认档处理（不写空字号，避免元素字号塌成 0）。
 */
export function chatFontCssVars(id: string | undefined): Record<string, string> {
  if (id === undefined) return {}
  const wanted = normalizeChatFontSize(id)
  const size = CHAT_FONT_SIZES.find((item) => item.id === wanted) ?? CHAT_FONT_SIZES[0]
  if (size === undefined) return {}
  return { '--chat-font-size': `${String(size.px)}px` }
}
