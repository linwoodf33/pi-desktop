import { useEffect } from 'react'

import { chatFontCssVars } from '../../shared/contracts/chat-font'

/**
 * 把对话正文字号写到 `<html>` 的 `--chat-font-size`（A44）。
 *
 * 与 `useAppliedTheme` 同一写入点、同一写法：脚本只写变量，样式表留默认值兜底首帧。
 * 无媒体查询监听（字号不随系统偏好变化）；`undefined` 直接返回，不动已有变量。
 * 卸载也不清理（与主题语义一致，避免面板关闭瞬间「字号回跳」）。
 */
export function useAppliedChatFont(size: string | undefined): void {
  useEffect(() => {
    if (size === undefined) return
    const root = document.documentElement
    for (const [name, value] of Object.entries(chatFontCssVars(size))) {
      root.style.setProperty(name, value)
    }
  }, [size])
}
