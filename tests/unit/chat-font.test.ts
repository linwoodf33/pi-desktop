import { describe, expect, it } from 'vitest'

import type { AppConfigView } from '../../src/shared/contracts/types'

import {
  CHAT_FONT_SIZE_IDS,
  CHAT_FONT_SIZES,
  DEFAULT_CHAT_FONT_SIZE,
  chatFontCssVars,
  normalizeChatFontSize,
  type ChatFontSizeId
} from '../../src/shared/contracts/chat-font'
import { selectChatFontLevel } from '../../src/renderer/stores/appStore'

/**
 * A44 对话字号注册表（U1–U3）。
 *
 * 这里锁的是「注册表数据 / 归一 / CSS 变量」三件事；字号是否真的落到 DOM 由
 * `tests/e2e/chat-font.e2e.test.ts` 用 computed style 验（unit 跑在 node 环境，没有布局引擎）。
 */
describe('U1 注册表完整性', () => {
  it('三档取值为 12 / 13 / 15，中档必须等于样式表现值 13px', () => {
    expect(CHAT_FONT_SIZES.map((size) => size.px)).toEqual([12, 13, 15])
    expect(CHAT_FONT_SIZES.find((size) => size.id === 'medium')?.px).toBe(13)
    expect(DEFAULT_CHAT_FONT_SIZE).toBe('medium')
  })

  it('id 覆盖全部可选值且 label 不重复', () => {
    expect(CHAT_FONT_SIZES.map((size) => size.id)).toEqual([...CHAT_FONT_SIZE_IDS])
    expect(new Set(CHAT_FONT_SIZES.map((size) => size.label)).size).toBe(CHAT_FONT_SIZES.length)
  })
})

describe('U2 normalizeChatFontSize', () => {
  it('已知值原样保留，未知值回落 medium（大小写不折叠）', () => {
    expect(normalizeChatFontSize('large')).toBe('large')
    for (const value of ['huge', '', undefined, null, 42, 'LARGE']) {
      expect(normalizeChatFontSize(value)).toBe('medium')
    }
  })
})

describe('U3 chatFontCssVars', () => {
  it('档位映射到 --chat-font-size 的 px 值', () => {
    expect(chatFontCssVars('small')).toEqual({ '--chat-font-size': '12px' })
    expect(chatFontCssVars('medium')).toEqual({ '--chat-font-size': '13px' })
    expect(chatFontCssVars('large')).toEqual({ '--chat-font-size': '15px' })
  })

  it('undefined → 空表（不写变量，首帧由样式表兜底）', () => {
    expect(chatFontCssVars(undefined)).toEqual({})
  })
})

/** A46：U4 —— 显示值唯一表达式（头部 / 设置页 / DOM 变量共用） */
describe('U4 selectChatFontLevel', () => {
  const configWith = (chatFontSize: ChatFontSizeId): AppConfigView =>
    ({ chatFontSize }) as AppConfigView

  it('预览优先于已保存值', () => {
    expect(selectChatFontLevel({ chatFontPreview: 'large', config: configWith('small') })).toBe(
      'large'
    )
  })

  it('没有预览时用已保存值', () => {
    expect(selectChatFontLevel({ chatFontPreview: undefined, config: configWith('small') })).toBe(
      'small'
    )
  })

  it('config 尚未到达时回落默认中档（不抛）', () => {
    expect(selectChatFontLevel({ chatFontPreview: undefined, config: undefined })).toBe('medium')
  })
})
