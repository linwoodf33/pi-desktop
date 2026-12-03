import { describe, expect, it } from 'vitest'

import {
  APPROVAL_ALERT_COOLDOWN_MS,
  APPROVAL_ALERT_MODES,
  classifyWindowPresence,
  decideApprovalAlert,
  decideApprovalResolved,
  normalizeApprovalAlertMode,
  type AlertAction,
  type AlertDecisionInput,
  type ApprovalAlertMode,
  type WindowFacts,
  type WindowPresence
} from '../../src/shared/contracts/approval-alert'

const ALL_PRESENCE: readonly WindowPresence[] = [
  'focused',
  'unfocused',
  'minimized',
  'hidden',
  'none'
]

function input(overrides: Partial<AlertDecisionInput> = {}): AlertDecisionInput {
  return {
    presence: 'unfocused',
    mode: 'focus',
    alreadyAlerted: false,
    coolingDown: false,
    pendingCount: 1,
    selfFullScreen: false,
    ...overrides
  }
}

function actions(overrides: Partial<AlertDecisionInput> = {}): string {
  return decideApprovalAlert(input(overrides)).join(',')
}

function facts(overrides: Partial<WindowFacts> = {}): WindowFacts {
  return {
    exists: true,
    destroyed: false,
    minimized: false,
    visible: true,
    focused: false,
    ...overrides
  }
}

describe('A45：审批提醒', () => {
  it('U1 classifyWindowPresence 顺序（最小化优先于 visible / focused）', () => {
    // 最小化：即使 focused=true / visible=false 也必须是 minimized
    expect(
      classifyWindowPresence(
        facts({ minimized: true, visible: false, focused: true })
      )
    ).toBe('minimized')
    // 不可见（show:false 首帧 / 托盘）
    expect(classifyWindowPresence(facts({ visible: false }))).toBe('hidden')
    // 不存在 / 已销毁
    expect(classifyWindowPresence(facts({ exists: false }))).toBe('none')
    expect(classifyWindowPresence(facts({ destroyed: true }))).toBe('none')
    // 有焦点
    expect(classifyWindowPresence(facts({ focused: true }))).toBe('focused')
    // 其余
    expect(classifyWindowPresence(facts())).toBe('unfocused')
  })

  it('U2 决策表 5×3（D2 逐格）', () => {
    const table: Record<WindowPresence, Record<ApprovalAlertMode, string>> = {
      focused: { focus: '', notify: '', off: '' },
      unfocused: {
        focus: 'focus,flash,notify',
        notify: 'flash,notify',
        off: ''
      },
      minimized: {
        focus: 'restore,show,focus,flash,notify',
        notify: 'flash,notify',
        off: ''
      },
      hidden: { focus: 'show,focus,notify', notify: 'notify', off: '' },
      none: { focus: 'notify', notify: 'notify', off: '' }
    }
    for (const presence of ALL_PRESENCE) {
      for (const mode of APPROVAL_ALERT_MODES) {
        expect(actions({ presence, mode }), `${presence} + ${mode}`).toBe(table[presence][mode])
      }
    }
  })

  it('U3 off 档：任意 presence 都返回空', () => {
    for (const presence of ALL_PRESENCE) {
      expect(decideApprovalAlert(input({ presence, mode: 'off' }))).toEqual([])
    }
  })

  it('U4 去重：alreadyAlerted=true 时不再产生动作（focus / notify 都成立）', () => {
    for (const mode of ['focus', 'notify'] as const) {
      for (const presence of ALL_PRESENCE) {
        expect(decideApprovalAlert(input({ presence, mode, alreadyAlerted: true }))).toEqual([])
      }
    }
  })

  it('U5 冷却：冷却中不产生动作，冷却结束照常', () => {
    expect(decideApprovalAlert(input({ presence: 'unfocused', coolingDown: true }))).toEqual([])
    expect(decideApprovalAlert(input({ presence: 'unfocused', coolingDown: false }))).toEqual([
      'focus',
      'flash',
      'notify'
    ])
    // 冷却常量本身（D4）
    expect(APPROVAL_ALERT_COOLDOWN_MS).toBe(20_000)
  })

  it('U6 全屏降级：去掉 restore/show/focus，只留 flash + notify', () => {
    const expected: readonly AlertAction[] = ['flash', 'notify']
    expect(
      decideApprovalAlert(
        input({ presence: 'minimized', mode: 'focus', selfFullScreen: true })
      )
    ).toEqual(expected)
    // 只显示通知的档位不受影响
    expect(
      decideApprovalAlert(input({ presence: 'hidden', mode: 'focus', selfFullScreen: true }))
    ).toEqual(['notify'])
    // none 没有窗口动作可降级
    expect(
      decideApprovalAlert(input({ presence: 'none', mode: 'focus', selfFullScreen: true }))
    ).toEqual(['notify'])
  })

  it('U7 decideApprovalResolved 恒为停闪 + 关通知', () => {
    expect(decideApprovalResolved()).toEqual(['stopFlash', 'closeNotification'])
  })

  it('U8 normalizeApprovalAlertMode 只认三档，其它一律 focus', () => {
    expect(normalizeApprovalAlertMode('notify')).toBe('notify')
    expect(normalizeApprovalAlertMode('off')).toBe('off')
    expect(normalizeApprovalAlertMode('focus')).toBe('focus')
    expect(normalizeApprovalAlertMode('FOCUS')).toBe('focus')
    expect(normalizeApprovalAlertMode('')).toBe('focus')
    expect(normalizeApprovalAlertMode(undefined)).toBe('focus')
    expect(normalizeApprovalAlertMode(42)).toBe('focus')
  })
})
