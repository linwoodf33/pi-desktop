import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  addEdge,
  foldCall,
  isBlocked,
  parseTodoCall,
  progressOf,
  removeEdge,
  replayTodo,
  type TodoBoard,
  type TodoToolEntry
} from '../../src/renderer/lib/todo'

/**
 * A42 §7.1（A42-R §6.1 原样沿用）的 T1–T34：todo 回放数据层单测。
 *
 * 约定：
 * - 夹具里的 `Created #n: subject (status)` 行取自 A42 §9 的本机实测原文；
 * - 每个 `it` 标题带 Txx 编号，便于与文档逐条对照；
 * - T16 在文档里是「`styles.css` 守卫（既有 styles-theme-vars 用例自动覆盖）」，
 *   本阶段（R1 纯数据层）不新增任何 CSS，故这里改断言「数据层不引用 CSS / React」。
 */

/** 多行 output：逐行 `Created #n: subject (status)`（A42 §9 实测原文形态） */
const createdLines = (...parts: string[]): string => parts.join(String.fromCharCode(10))

const created = (id: number, subject: string, status = 'pending'): string =>
  `Created #${id}: ${subject} (${status})`

function tool(toolCallId: string, args: unknown, output = '', toolName = 'todo'): TodoToolEntry {
  return {
    toolCallId,
    toolName,
    argsText: typeof args === 'string' ? args : JSON.stringify(args),
    output
  }
}

function boardOf(tools: readonly TodoToolEntry[], truncated = false): TodoBoard {
  return replayTodo(tools, { truncated })
}

const kinds = (board: TodoBoard): string[] => board.warnings.map((warning) => warning.kind)
const ids = (board: TodoBoard): Array<number | undefined> => board.nodes.map((node) => node.id)
const subjects = (board: TodoBoard): string[] => board.nodes.map((node) => node.subject)
const localKeys = (board: TodoBoard): string[] => board.nodes.map((node) => node.localKey)

const threeTasks = (): Array<{ subject: string }> => [
  { subject: 'A' },
  { subject: 'B' },
  { subject: 'C' }
]

const threeCreatedOutput = (): string =>
  [created(1, 'A'), created(2, 'B'), created(3, 'C')].join('\n')

/** create 3 条（带完整 Created 行）的基础夹具 */
function createThree(): TodoToolEntry[] {
  return [tool('c1', { action: 'create', tasks: threeTasks() }, threeCreatedOutput())]
}

describe('A42 §7.1 todo 回放（T1–T34）', () => {
  it('T1 create 3 条', () => {
    const board = boardOf(createThree())
    expect(subjects(board)).toEqual(['A', 'B', 'C'])
    expect(ids(board)).toEqual([1, 2, 3])
    expect(board.nodes.every((node) => node.status === 'pending')).toBe(true)
    expect(board.nodes.map((node) => node.seq)).toEqual([1, 2, 3])
  })

  it('T2 同 toolCallId 的 toolcall_end + tool_execution_start 双份只应用一次', () => {
    const args = { action: 'create', tasks: threeTasks() }
    const board = boardOf([
      tool('t1', args, ''),
      { toolCallId: 't1', toolName: 'todo', argsText: '', output: threeCreatedOutput() }
    ])
    expect(board.nodes).toHaveLength(3)
    expect(ids(board)).toEqual([1, 2, 3])
  })

  it("T3 create → update{id:2,status:'in_progress',activeForm}", () => {
    const board = boardOf([
      ...createThree(),
      tool('u1', {
        action: 'update',
        id: 2,
        status: 'in_progress',
        activeForm: '编写 TodoDock'
      })
    ])
    expect(board.active?.id).toBe(2)
    expect(board.active?.activeForm).toBe('编写 TodoDock')
    expect(board.counts.completed).toBe(0)
    expect(board.counts.total).toBe(3)
    expect(progressOf(board)).toEqual({ done: 0, total: 3, percent: 0 })
  })

  it('T4 update{id:99} 不改状态，warn unknown_id', () => {
    const board = boardOf([
      ...createThree(),
      tool('u1', { action: 'update', id: 99, status: 'completed' })
    ])
    expect(board.nodes).toHaveLength(3)
    expect(board.nodes.every((node) => node.status === 'pending')).toBe(true)
    expect(kinds(board)).toContain('unknown_id')
  })

  it('T5 墓碑不可复活（deleted 后再 update completed）', () => {
    const board = boardOf([
      ...createThree(),
      tool('d1', { action: 'update', id: 1, status: 'deleted' }),
      tool('u2', { action: 'update', id: 1, status: 'completed' })
    ])
    expect(board.nodes).toHaveLength(2)
    expect(board.deleted).toHaveLength(1)
    expect(board.deleted[0]?.status).toBe('deleted')
    expect(kinds(board)).toContain('deleted_update')
  })

  it('T6 两次不同 toolCallId 的相同 create → 6 条（忠实回放）', () => {
    const args = { action: 'create', tasks: threeTasks() }
    const board = boardOf([
      tool('a1', args, threeCreatedOutput()),
      tool('a2', args, threeCreatedOutput())
    ])
    expect(board.nodes).toHaveLength(6)
    expect(subjects(board)).toEqual(['A', 'B', 'C', 'A', 'B', 'C'])
  })
})

describe('A42 §7.1 环 / 降级 / clear', () => {
  it('T7 环（1←2←3←1）不闭合成环，边数 = 2 且 warn cycle', () => {
    const board = boardOf([
      ...createThree(),
      tool('u1', { action: 'update', id: 1, addBlockedBy: [2] }),
      tool('u2', { action: 'update', id: 2, addBlockedBy: [3] }),
      tool('u3', { action: 'update', id: 3, addBlockedBy: [1] })
    ])
    expect(board.edges).toHaveLength(2)
    expect(kinds(board)).toContain('cycle')
  })

  it('T8 argsText 被截断 / 非 JSON → args_unparsable，其余调用照常', () => {
    const board = boardOf([
      tool('x1', '{"action":"create","subject":"A","tasks":[{"subject":"A"},{"su\u2026'),
      tool('x2', 'not-json'),
      ...createThree()
    ])
    expect(board.nodes).toHaveLength(3)
    expect(kinds(board).filter((kind) => kind === 'args_unparsable')).toHaveLength(2)
    expect(parseTodoCall('{"action":"create","subject":"A"}')).toEqual({
      action: 'create',
      subject: 'A'
    })
    expect(parseTodoCall('not-json')).toBeUndefined()
  })

  it('T9 未知 action（reorder）→ 状态不变 + unknown_action', () => {
    const board = boardOf([...createThree(), tool('u1', { action: 'reorder', id: 1 })])
    expect(board.nodes).toHaveLength(3)
    expect(kinds(board)).toContain('unknown_action')
  })

  it('T10 clear → create：旧节点整板清空、generation+1、新键 real:<g+1>:1', () => {
    const board = boardOf([
      ...createThree(),
      tool('cl', { action: 'clear' }),
      tool('c2', { action: 'create', subject: '新任务' }, created(1, '新任务'))
    ])
    expect(board.generation).toBe(1)
    expect(board.nodes).toHaveLength(1)
    expect(localKeys(board)).toEqual(['real:1:1'])
    expect(board.deleted).toEqual([])
  })

  it('T11 两条 in_progress → 数据保留两条，active = 最后一条 + multiple_active', () => {
    const board = boardOf([
      ...createThree(),
      tool('u1', { action: 'update', id: 1, status: 'in_progress' }),
      tool('u2', { action: 'update', id: 2, status: 'in_progress' })
    ])
    expect(board.nodes.filter((node) => node.status === 'in_progress')).toHaveLength(2)
    expect(board.active?.id).toBe(2)
    expect(board.counts.inProgress).toBe(2)
    expect(kinds(board)).toContain('multiple_active')
  })

  it('T12 output 三行完整匹配 → 全部校正为实测 id，后续 update{id:8} 命中', () => {
    const output = [created(6, 'A'), created(7, 'B'), created(8, 'C')].join('\n')
    const base = [tool('c1', { action: 'create', tasks: threeTasks() }, output)]
    expect(localKeys(boardOf(base))).toEqual(['real:0:6', 'real:0:7', 'real:0:8'])
    const board = boardOf([...base, tool('u1', { action: 'update', id: 8, status: 'completed' })])
    expect(board.nodes[2]?.status).toBe('completed')
    expect(kinds(board)).not.toContain('status_mismatch')
  })

  it('T13 output 行 subject 不一致 → hint_subject_mismatch，前 k 条保留', () => {
    const output = [created(1, 'A'), created(2, 'X'), created(3, 'C')].join('\n')
    const board = boardOf([tool('c1', { action: 'create', tasks: threeTasks() }, output)])
    expect(localKeys(board)).toEqual(['real:0:1', 'syn:0:1', 'syn:0:2'])
    expect(kinds(board)).toContain('hint_subject_mismatch')
  })

  it('T14 subject 为空跳过该条；blockedBy 指向已删除仍保留边', () => {
    const skipped = boardOf([
      tool(
        'c1',
        { action: 'create', tasks: [{ subject: 'A' }, { subject: '   ' }, { subject: 'B' }] },
        [created(1, 'A'), created(2, 'B')].join('\n')
      )
    ])
    expect(subjects(skipped)).toEqual(['A', 'B'])

    const blocked = boardOf([
      tool(
        'c1',
        { action: 'create', tasks: [{ subject: 'A' }, { subject: 'B' }] },
        createdLines(created(1, 'A'), created(2, 'B'))
      ),
      tool('u1', { action: 'update', id: 1, addBlockedBy: [2] })
    ])
    const first = blocked.nodes[0]
    expect(first).toBeDefined()
    if (first !== undefined) expect(isBlocked(first, blocked)).toBe(true)

    const deleted = boardOf([
      tool(
        'c1',
        { action: 'create', tasks: [{ subject: 'A' }, { subject: 'B' }] },
        createdLines(created(1, 'A'), created(2, 'B'))
      ),
      tool('u1', { action: 'update', id: 1, addBlockedBy: [2] }),
      tool('d1', { action: 'delete', id: 2 })
    ])
    expect(deleted.deleted).toHaveLength(1)
  })
})

describe('A42 §7.1 性能 / 守卫 / 增量边', () => {
  it('T15 5000 个 ToolItem / 100 条任务 < 50ms', () => {
    const tasks = Array.from({ length: 100 }, (_, index) => ({ subject: `任务 ${index}` }))
    const output = tasks.map((task, index) => created(index + 1, task.subject)).join('\n')
    const tools: TodoToolEntry[] = [tool('create-100', { action: 'create', tasks }, output)]
    for (let index = 0; index < 4900; index += 1) {
      tools.push(tool(`noise-${index}`, { action: 'list' }, 'No tasks', 'bash'))
    }
    boardOf(tools)
    const started = performance.now()
    const board = boardOf(tools)
    const elapsed = performance.now() - started
    expect(board.nodes).toHaveLength(100)
    expect(elapsed).toBeLessThan(50)
  })

  it('T16 数据层不引用 CSS / 主题变量 / React（R-6）', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../src/renderer/lib/todo.ts', import.meta.url)),
      'utf8'
    )
    expect(source).not.toContain('var(--')
    expect(source).not.toContain("from 'react'")
  })

  it('T17 addBlockedBy 并集增量：重复边静默幂等', () => {
    const board = boardOf([
      ...createThree(),
      tool('u1', { action: 'update', id: 1, addBlockedBy: [2] }),
      tool('u2', { action: 'update', id: 1, addBlockedBy: [2] })
    ])
    expect(board.edges).toEqual([{ from: 'real:0:1', to: 'real:0:2' }])
    expect(kinds(board)).not.toContain('self_block')
    const extended = addEdge(board, 'real:0:1', 'real:0:3')
    expect(extended.edges).toHaveLength(2)
    expect(addEdge(extended, 'real:0:1', 'real:0:3').edges).toHaveLength(2)
    expect(kinds(board)).not.toContain('cycle')
  })

  it('T18 addBlockedBy 含自身 id → 忽略该边 + self_block', () => {
    const board = boardOf([
      ...createThree(),
      tool('u1', { action: 'update', id: 1, addBlockedBy: [1] })
    ])
    expect(board.edges).toHaveLength(0)
    expect(kinds(board)).toContain('self_block')
  })

  it('T19 addBlockedBy 指向当前代不存在的 id → unknownTarget 灰边', () => {
    const board = boardOf([
      ...createThree(),
      tool('u1', { action: 'update', id: 1, addBlockedBy: [99] })
    ])
    expect(board.edges).toHaveLength(1)
    expect(board.edges[0]?.to).toBe('real:0:99')
    expect(board.edges[0]?.unknownTarget).toBe(true)
    expect(kinds(board)).toContain('edge_cross_generation')
  })

  it('T20 removeBlockedBy 删不存在的边 → 静默 no-op', () => {
    const base = [...createThree(), tool('u1', { action: 'update', id: 1, addBlockedBy: [2] })]
    const withoutRemove = boardOf(base)
    const withRemove = boardOf([
      ...base,
      tool('u2', { action: 'update', id: 1, removeBlockedBy: [99] })
    ])
    expect(withRemove.edges).toEqual(withoutRemove.edges)
    expect(removeEdge(withoutRemove, 'real:0:1', 'real:0:99').edges).toEqual(withoutRemove.edges)
    expect(kinds(withRemove).filter((kind) => kind === 'cycle')).toHaveLength(0)
  })

  it('T21 removeBlockedBy 只删精确匹配边，其余事实边保留，不产生 cycle', () => {
    const board = boardOf([
      ...createThree(),
      tool('u1', { action: 'update', id: 1, addBlockedBy: [2] }),
      tool('u2', { action: 'update', id: 2, addBlockedBy: [3] }),
      tool('u3', { action: 'update', id: 1, removeBlockedBy: [2] })
    ])
    expect(board.edges.map((edge) => `${edge.from}->${edge.to}`)).toEqual(['real:0:2->real:0:3'])
    expect(kinds(board)).not.toContain('cycle')
  })

  it('T22 get{id} 零变更（board 快照深比较相等）', () => {
    const tools = createThree()
    const withGet = [...tools, tool('g1', { action: 'get', id: 2 })]
    expect(JSON.stringify(boardOf(withGet))).toBe(JSON.stringify(boardOf(tools)))
    expect(
      JSON.stringify(foldCall(boardOf(tools), { action: 'get', id: 2 }, { toolCallId: 'x' }))
    ).toBe(JSON.stringify(boardOf(tools)))
  })

  it("T23 delete{id} 与 update{status:'deleted'} 产出相同快照", () => {
    const base = createThree()
    const viaDelete = boardOf([...base, tool('d1', { action: 'delete', id: 2 })])
    const viaUpdate = boardOf([...base, tool('d1', { action: 'update', id: 2, status: 'deleted' })])
    expect(JSON.stringify(viaDelete)).toBe(JSON.stringify(viaUpdate))
  })
})

describe('A42 §7.1 clear / 截断 / 正则边界 / 契约收敛', () => {
  it('T24 clear（含墓碑在场）→ 三组集合全空 + generation+1', () => {
    const board = boardOf([
      ...createThree(),
      tool('d1', { action: 'delete', id: 2 }),
      tool('cl', { action: 'clear' })
    ])
    expect(board.nodes).toEqual([])
    expect(board.deleted).toEqual([])
    expect(board.edges).toEqual([])
    expect(board.generation).toBe(1)
    expect(board.counts).toEqual({ total: 0, completed: 0, inProgress: 0, pending: 0, deleted: 0 })
    expect(board.complete).toBe(false)
  })

  it('T25 clear 后 create 复用 #1 / 续号 #4 与旧代键物理隔离', () => {
    const reuse = boardOf([
      ...createThree(),
      tool('cl', { action: 'clear' }),
      tool('c2', { action: 'create', subject: 'X' }, created(1, 'X'))
    ])
    expect(localKeys(reuse)).toEqual(['real:1:1'])
    const continued = boardOf([
      ...createThree(),
      tool('cl', { action: 'clear' }),
      tool('c2', { action: 'create', subject: 'X' }, created(4, 'X'))
    ])
    expect(localKeys(continued)).toEqual(['real:1:4'])
  })

  it('T26 截断场景孤儿 update #5 → real:g:5 占位，不计入完成判定', () => {
    const board = boardOf([tool('u1', { action: 'update', id: 5, status: 'in_progress' })], true)
    expect(board.nodes).toHaveLength(1)
    const node = board.nodes[0]
    expect(node?.localKey).toBe('real:0:5')
    expect(node?.placeholder).toBe(true)
    expect(node?.subject).toContain('历史未加载')
    expect(board.complete).toBe(false)
    expect(board.counts.completed).toBe(0)
  })

  it('T27 实测 #5 与第 5 个合成节点物理隔离，零误配', () => {
    const tools = [
      ...[1, 2, 3, 4, 5].map((index) =>
        tool(`s${index}`, { action: 'create', subject: `S${index}` })
      ),
      tool('real5', { action: 'create', subject: 'X' }, created(5, 'X'))
    ]
    const board = boardOf(tools, true)
    expect(localKeys(board).filter((key) => key.startsWith('syn:'))).toHaveLength(5)
    expect(localKeys(board)).toContain('real:0:5')

    const after = boardOf(
      [...tools, tool('u1', { action: 'update', id: 5, status: 'completed' })],
      true
    )
    expect(after.nodes.find((node) => node.localKey === 'real:0:5')?.status).toBe('completed')
    const synthetic = after.nodes.filter((node) => node.localKey.startsWith('syn:'))
    expect(synthetic.every((node) => node.status === 'pending')).toBe(true)
  })

  it('T28 后续批次补到 #5 的 Created 行 → 一次性 rebind（syn→real，边端点改写）', () => {
    const board = boardOf([
      tool('b1', { action: 'create', subject: 'B' }, created(1, 'B')),
      tool('u1', { action: 'update', id: 1, addBlockedBy: [5] }),
      tool('a1', { action: 'create', subject: 'A' }),
      tool('a2', { action: 'create', subject: 'A' }, created(5, 'A'))
    ])
    expect(localKeys(board)).toEqual(['real:0:1', 'real:0:5'])
    const rebound = board.nodes.find((node) => node.localKey === 'real:0:5')
    expect(rebound?.id).toBe(5)
    expect(rebound?.aliasOf).toBe('syn:0:1')
    expect(kinds(board)).toContain('hint_rebind')
    const edge = board.edges.find((entry) => entry.from === 'real:0:1' && entry.to === 'real:0:5')
    expect(edge).toBeDefined()
    expect(edge?.unknownTarget).toBeUndefined()
  })

  it('T29 正则边界：subject 含 #12 不误匹配', () => {
    const board = boardOf([
      tool('c1', { action: 'create', subject: 'fix #12 crash' }, created(7, 'fix #12 crash'))
    ])
    expect(localKeys(board)).toEqual(['real:0:7'])
    expect(kinds(board)).not.toContain('hint_subject_mismatch')
  })

  it('T30 正则边界：末行被截断（无状态后缀）→ 只映射完整行 + hint_partial', () => {
    const output = [created(1, 'A'), created(2, 'B'), 'Created #3: C'].join('\n')
    const board = boardOf([tool('c1', { action: 'create', tasks: threeTasks() }, output)])
    expect(localKeys(board)).toEqual(['real:0:1', 'real:0:2', 'syn:0:1'])
    expect(kinds(board)).toContain('hint_partial')
  })

  it('T31 正则边界：subject 含换行 → 整批跳过校正 + hint_subject_multiline', () => {
    const board = boardOf([
      tool(
        'c1',
        { action: 'create', tasks: [{ subject: '第一行\n第二行' }, { subject: 'B' }] },
        [created(1, '第一行'), created(2, 'B')].join('\n')
      )
    ])
    expect(localKeys(board)).toEqual(['syn:0:1', 'syn:0:2'])
    expect(kinds(board)).toContain('hint_subject_multiline')
  })

  it('T32 create.tasks[] 内 blockedBy 引用本批尚未创建的 id → 不建鬼边', () => {
    const board = boardOf([
      tool(
        'c1',
        { action: 'create', tasks: [{ subject: 'A', blockedBy: [2] }, { subject: 'B' }] },
        [created(1, 'A'), created(2, 'B')].join('\n')
      )
    ])
    expect(board.nodes).toHaveLength(2)
    expect(board.edges).toEqual([])
    expect(kinds(board)).not.toContain('edge_cross_generation')
  })

  it('T33 update 携带 tasks[]（未知字段）→ 零节点变更', () => {
    const board = boardOf([
      ...createThree(),
      tool('u1', {
        action: 'update',
        id: 1,
        status: 'in_progress',
        tasks: [{ subject: '不应生效' }]
      })
    ])
    expect(board.nodes).toHaveLength(3)
    expect(board.nodes[0]?.subject).toBe('A')
    expect(board.nodes[0]?.status).toBe('in_progress')
  })

  it('T34 Created 行状态与 args 冲突 → 以 args 为准 + status_mismatch，id 仍校正', () => {
    const board = boardOf([
      tool('c1', { action: 'create', subject: 'A' }, created(4, 'A', 'completed'))
    ])
    expect(localKeys(board)).toEqual(['real:0:4'])
    expect(board.nodes[0]?.status).toBe('pending')
    expect(kinds(board)).toContain('status_mismatch')
  })
})
