import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { EmptyState } from '../../src/renderer/features/chat/EmptyState'
import { resolvePiDisplayPhase, type PiDisplayPhase } from '../../src/renderer/lib/pi-phase'
import { piSelfCheckStatusSchema } from '../../src/shared/contracts/types'

/**
 * A48 修正：`unknown`（自检还没结论）误闪「需要安装 pi」引导面板。
 *
 * 用 `renderToStaticMarkup` 渲染**真实组件**（与 markdown-sanitize.test.ts 同一手法，
 * 不需要 DOM/jsdom）：断言的是最终 HTML，而不是「我希望能渲染成什么样」。
 */

function render(piPhase: PiDisplayPhase): string {
  return renderToStaticMarkup(
    createElement(EmptyState, {
      piPhase,
      locating: false,
      onNewTask: () => undefined,
      onLocate: () => undefined
    })
  )
}

describe('A48 修正：unknown 是独立状态（检测中骨架）', () => {
  it('unknown / 启动信息未到 → checking（不是 setup）', () => {
    expect(resolvePiDisplayPhase(undefined)).toBe('checking')
    expect(resolvePiDisplayPhase(piSelfCheckStatusSchema.parse({ state: 'unknown' }))).toBe(
      'checking'
    )
    expect(resolvePiDisplayPhase(piSelfCheckStatusSchema.parse({ state: 'ok' }))).toBe('ready')
    const missing = piSelfCheckStatusSchema.parse({ state: 'missing' })
    const failed = piSelfCheckStatusSchema.parse({ state: 'failed', message: 'spawn 失败' })
    expect(resolvePiDisplayPhase(missing)).toBe('setup')
    expect(resolvePiDisplayPhase(failed)).toBe('setup')
  })

  it('unknown → 渲染骨架，不渲染引导面板', () => {
    const html = render('checking')
    expect(html).toContain('data-testid="onboarding-skeleton"')
    expect(html).toContain('正在检测 pi 环境…')
    expect(html).not.toContain('data-testid="onboarding-panel"')
  })

  it('unknown → 不出现「安装」类文案，也不给「定位 pi」动作', () => {
    const html = render('checking')
    expect(html).not.toContain('安装')
    expect(html).not.toContain('一键安装')
    expect(html).not.toContain('没有找到 pi')
    expect(html).toContain('data-testid="pi-checking"')
    expect(html).not.toContain('定位 pi')
  })

  it('missing / failed → 渲染引导面板（保持 A48 行为）', () => {
    const html = render('setup')
    expect(html).toContain('data-testid="onboarding-panel"')
    expect(html).not.toContain('data-testid="onboarding-skeleton"')
    expect(html).toContain('定位 pi')
  })

  it('unknown → ok 切换后骨架消失、面板也不出现', () => {
    const before = render('checking')
    expect(before).toContain('data-testid="onboarding-skeleton"')

    const after = render('ready')
    expect(after).not.toContain('data-testid="onboarding-skeleton"')
    expect(after).not.toContain('data-testid="onboarding-panel"')
    expect(after).toContain('已就绪')
    // 空状态的骨架容器仍是同一个区块（不新增头条 .center 区块）
    expect(after).toContain('data-testid="empty-state"')
  })
})
