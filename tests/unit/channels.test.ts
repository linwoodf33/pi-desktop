import { describe, expect, it } from 'vitest'

import {
  EVENT_CHANNELS,
  INVOKE_CHANNELS,
  IPC_EVENT_CHANNELS,
  IPC_INVOKE_CHANNELS,
  isEventChannel,
  isInvokeChannel
} from '../../src/shared/ipc-channels'
import { getInputSchema, invokeInputSchemas } from '../../src/shared/contracts/schemas'

describe('IPC 通道白名单（§5.4）', () => {
  it('invoke 通道与 §5.4 表格一致（+ M3/M4 补充通道）', () => {
    expect([...INVOKE_CHANNELS].sort()).toEqual(
      [
        'app:getBoot',
        // A25 补充：诊断信息（版本/目录/pi 状态；不含密钥）
        'app:diagnostics',
        // A26 补充：写系统剪贴板（file:// 下 renderer 的 navigator.clipboard 不可用）
        'app:copyText',
        'pi:locate',
        // A34 补充：pi 版本检测与更新（检测只读 / 执行真正调 pi update / 可取消）
        'pi:updateCheck',
        'pi:updateApply',
        'pi:updateCancel',
        // A48 补充：首次使用引导（S1 只有只读 state 接通；start/cancel/dismiss 排在 S2）
        'onboarding:state',
        'onboarding:start',
        'onboarding:cancel',
        'onboarding:dismiss',
        // A48 S3：重播内置技能（设置页「恢复内置技能」）
        'onboarding:reseed',
        'session:list',
        // M3 补充：§5.4 缺「选中历史会话只回放 JSONL」的通道（§6.1 第 4 步）
        'session:history',
        'session:create',
        'session:resume',
        'session:fork',
        'session:prompt',
        'session:abort',
        'session:dispose',
        'session:state',
        // M4 补充：pi get_session_stats / get_fork_messages / ConfigStore 持久化
        'session:stats',
        // A23 补充：改会话显示名（活跃会话 RPC / 历史任务追加 session_info）
        'session:setName',
        // A39 补充：删除本地会话文件（移到回收站；仅历史任务）
        'session:delete',
        'session:forkPoints',
        // A40/A41 补充：运行中切换专家（扩展命令 /agent）/ 手动压缩上下文（pi compact）
        'session:switchAgent',
        'session:compact',
        'config:update',
        // M5 补充：审批扩展安装状态（只读）
        'permission:status',
        'model:list',
        'model:set',
        // A18 补充：agent 目录（只读）+ `--agent` 能力探测
        'agents:list',
        // A31 补充：技能清单（只读，扫描 SKILL.md）
        'skills:list',
        // A32 补充：技能预览 / 安装（URL）
        'skills:preview',
        'skills:install',
        // A48 S3：内置技能播种计划（只读）
        'skills:seedPlan',
        // A37 补充：插件清单/预览/安装/取消
        'pkg:list',
        'pkg:preview',
        'pkg:install',
        'pkg:installCancel',
        // A43 补充：连接器（MCP）合并视图 / 写入 / 启用停用 / 连接探测
        'mcp:list',
        'mcp:upsert',
        'mcp:remove',
        'mcp:setEnabled',
        'mcp:probe',
        'mcp:probeOne',
        // A14 补充：模型管理（pi models.json / settings.json#defaultModel）
        'models:read',
        'models:setDefault',
        'models:upsertProvider',
        'models:removeProvider',
        'models:upsertModel',
        'models:removeModel',
        'extui:respond',
        'fs:pickDirectory',
        // A22 补充：引用工作区文件（返回工作区相对路径）
        'fs:pickWorkspaceFile',
        // A27 补充：列出工作区目录（应用内引用选择器）
        'fs:listWorkspaceDir',
        'fs:listArtifacts',
        'fs:readText',
        'fs:diff',
        'artifact:open'
      ].sort()
    )
  })

  it('每个白名单通道都有 zod 入参 schema（类型层面由 satisfies 保证，运行时再断言一次）', () => {
    for (const channel of INVOKE_CHANNELS) {
      expect(invokeInputSchemas[channel]).toBeDefined()
      expect(getInputSchema(channel)).toBe(invokeInputSchemas[channel])
    }
    // 反向：schema 表里没有多余通道
    expect(Object.keys(invokeInputSchemas).sort()).toEqual([...INVOKE_CHANNELS].sort())
  })

  it('事件通道为 §5.4 事件表六条', () => {
    expect([...EVENT_CHANNELS].sort()).toEqual(
      [
        'evt:record',
        'evt:extui',
        'evt:status',
        'evt:diagnostic',
        'evt:piUpdate',
        'evt:pkgInstall',
        // A48 修正：pi 自检结果（载荷与 boot.piStatus 同形；不与会话级 evt:status 混用）
        'evt:piStatus',
        // A48：引导安装过程事件（与 A34/A37 同构；S1 无作业，暂不推送）
        'evt:onboarding'
      ].sort()
    )
  })

  it('所有通道都带命名空间前缀，便于审计', () => {
    for (const channel of [...INVOKE_CHANNELS, ...EVENT_CHANNELS]) {
      expect(channel).toMatch(/^[a-z]+:[A-Za-z]+$/)
    }
  })

  it('isInvokeChannel / isEventChannel 只对白名单返回 true', () => {
    expect(isInvokeChannel(IPC_INVOKE_CHANNELS.sessionList)).toBe(true)
    expect(isInvokeChannel('fs:evil')).toBe(false)
    expect(isInvokeChannel('evt:record')).toBe(false)

    expect(isEventChannel(IPC_EVENT_CHANNELS.status)).toBe(true)
    expect(isEventChannel('evt:unknown')).toBe(false)
  })

  it('通道名唯一，没有重复项', () => {
    expect(new Set(INVOKE_CHANNELS).size).toBe(INVOKE_CHANNELS.length)
    expect(new Set(EVENT_CHANNELS).size).toBe(EVENT_CHANNELS.length)
  })
})

describe('入参 schema 细节', () => {
  it('fs:readText 的 maxBytes 受 64KB 预览上限约束（§7 约束 14）', () => {
    const schema = getInputSchema(IPC_INVOKE_CHANNELS.fsReadText)
    expect(schema.safeParse({ path: 'a.txt', maxBytes: 64 * 1024 }).success).toBe(true)
    expect(schema.safeParse({ path: 'a.txt', maxBytes: 64 * 1024 + 1 }).success).toBe(false)
    expect(schema.safeParse({ path: 'a.txt', maxBytes: 0 }).success).toBe(false)
  })

  it('session:prompt 的 streamingBehavior 只接受 steer / followUp（§7 约束 5）', () => {
    const schema = getInputSchema(IPC_INVOKE_CHANNELS.sessionPrompt)
    expect(
      schema.safeParse({ sessionKey: 'k1', message: 'hi', streamingBehavior: 'steer' }).success
    ).toBe(true)
    expect(
      schema.safeParse({ sessionKey: 'k1', message: 'hi', streamingBehavior: 'followUp' }).success
    ).toBe(true)
    expect(
      schema.safeParse({ sessionKey: 'k1', message: 'hi', streamingBehavior: 'queue' }).success
    ).toBe(false)
  })

  it('空 schema 通道拒绝任何多余字段', () => {
    const schema = getInputSchema(IPC_INVOKE_CHANNELS.modelList)
    expect(schema.safeParse({}).success).toBe(true)
    expect(schema.safeParse({ what: 1 }).success).toBe(false)
  })

  it('config:update 只接受偏好字段，且拒绝疑似密钥（§7 约束 9/12、U14）', () => {
    const schema = getInputSchema(IPC_INVOKE_CHANNELS.configUpdate)
    expect(schema.safeParse({ maxActiveSessions: 4 }).success).toBe(true)
    expect(schema.safeParse({ sessionDir: '' }).success).toBe(true)
    // 未知字段
    expect(schema.safeParse({ unknownSetting: 1 }).success).toBe(false)
    // 疑似密钥字段（即使名字看起来像配置）
    expect(schema.safeParse({ piToken: 'x' }).success).toBe(false)
    // 越界值
    expect(schema.safeParse({ maxActiveSessions: 0 }).success).toBe(false)
    expect(schema.safeParse({ idleRecycleMinutes: 0 }).success).toBe(false)
  })

  it('U8 config:update 接受 chatFontSize 三档，拒绝其它值与未知键', () => {
    const schema = getInputSchema(IPC_INVOKE_CHANNELS.configUpdate)
    for (const value of ['small', 'medium', 'large']) {
      expect(schema.safeParse({ chatFontSize: value }).success).toBe(true)
    }
    expect(schema.safeParse({ chatFontSize: 'huge' }).success).toBe(false)
    expect(schema.safeParse({ chatFontSize: 'LARGE' }).success).toBe(false)
    expect(schema.safeParse({ chatFontSize: 'large', unknownSetting: 1 }).success).toBe(false)
  })

  it('U10 config:update 接受 approvalAlert 三档，拒绝大小写/未知值/未知键', () => {
    const schema = getInputSchema(IPC_INVOKE_CHANNELS.configUpdate)
    for (const value of ['focus', 'notify', 'off']) {
      expect(schema.safeParse({ approvalAlert: value }).success).toBe(true)
    }
    expect(schema.safeParse({ approvalAlert: 'loud' }).success).toBe(false)
    expect(schema.safeParse({ approvalAlert: 'FOCUS' }).success).toBe(false)
    expect(schema.safeParse({ approvalAlert: 'off', unknownSetting: 1 }).success).toBe(false)
  })

  it('session:fork 的 entryId 与 messageId 互斥', () => {
    const schema = getInputSchema(IPC_INVOKE_CHANNELS.sessionFork)
    expect(schema.safeParse({ sessionKey: 'k1', entryId: 'e1' }).success).toBe(true)
    expect(schema.safeParse({ sessionKey: 'k1' }).success).toBe(true)
    expect(schema.safeParse({ sessionKey: 'k1', entryId: 'e1', messageId: 'm1' }).success).toBe(
      false
    )
  })
})

describe('A40/A41：专家切换与上下文压缩的入参 schema', () => {
  it('session:switchAgent 接受 {agent:name} 与 {agent:null}，拒绝缺失/空名/控制字符/多余字段', () => {
    const schema = getInputSchema(IPC_INVOKE_CHANNELS.sessionSwitchAgent)

    expect(schema.safeParse({ sessionKey: 'k1', agent: 'scout' }).success).toBe(true)
    // null = 清除（回落到默认专家），是合法入参
    expect(schema.safeParse({ sessionKey: 'k1', agent: null }).success).toBe(true)

    // 缺字段 / 空名
    expect(schema.safeParse({ sessionKey: 'k1' }).success).toBe(false)
    expect(schema.safeParse({ sessionKey: 'k1', agent: '' }).success).toBe(false)
    // 消息体是单行命令文本（/agent <name>）：CR/LF 与控制字符会造成命令注入
    expect(schema.safeParse({ sessionKey: 'k1', agent: 'a\nb' }).success).toBe(false)
    expect(schema.safeParse({ sessionKey: 'k1', agent: 'a\u0001b' }).success).toBe(false)
    // 长度边界：64 通过、65 拒绝
    expect(schema.safeParse({ sessionKey: 'k1', agent: 'a'.repeat(64) }).success).toBe(true)
    expect(schema.safeParse({ sessionKey: 'k1', agent: 'a'.repeat(65) }).success).toBe(false)
    // strict：多余字段直接 VALIDATION
    expect(schema.safeParse({ sessionKey: 'k1', agent: 'scout', extra: 1 }).success).toBe(false)
  })

  it('session:compact 接受 {sessionKey} 与自定义指令 ≤2000，拒绝缺 sessionKey/超长/未知字段', () => {
    const schema = getInputSchema(IPC_INVOKE_CHANNELS.sessionCompact)

    expect(schema.safeParse({ sessionKey: 'k1' }).success).toBe(true)
    expect(
      schema.safeParse({ sessionKey: 'k1', customInstructions: 'x'.repeat(2000) }).success
    ).toBe(true)
    expect(
      schema.safeParse({ sessionKey: 'k1', customInstructions: 'x'.repeat(2001) }).success
    ).toBe(false)
    expect(schema.safeParse({ sessionKey: 'k1', customInstructions: '' }).success).toBe(false)
    // 缺 sessionKey（空对象）
    expect(schema.safeParse({}).success).toBe(false)
    expect(schema.safeParse({ sessionKey: 'k1', unknown: true }).success).toBe(false)
  })
})

describe('A43：连接器（MCP）入参 schema', () => {
  const upsert = getInputSchema(IPC_INVOKE_CHANNELS.mcpUpsert)
  const remove = getInputSchema(IPC_INVOKE_CHANNELS.mcpRemove)
  const probe = getInputSchema(IPC_INVOKE_CHANNELS.mcpProbe)

  /** 合法基线：各用例只覆盖自己关心的字段 */
  const base = {
    name: 'acme',
    scope: 'global',
    transport: { kind: 'stdio', command: 'npx', args: ['-y', 'acme'] },
    mode: 'create'
  }

  it('name 只接受字母、数字与 - _（1-64 字符）', () => {
    expect(upsert.safeParse({ ...base, name: 'my-server_1' }).success).toBe(true)
    expect(upsert.safeParse({ ...base, name: 'a'.repeat(64) }).success).toBe(true)
    expect(upsert.safeParse({ ...base, name: 'a'.repeat(65) }).success).toBe(false)
    expect(upsert.safeParse({ ...base, name: '' }).success).toBe(false)
    expect(upsert.safeParse({ ...base, name: 'bad name' }).success).toBe(false)
    expect(upsert.safeParse({ ...base, name: 'bad/name' }).success).toBe(false)
  })

  it('timeout 单位是秒（1-3600）：毫秒量级的值同样越界被拒', () => {
    expect(upsert.safeParse({ ...base, timeout: 60 }).success).toBe(true)
    expect(upsert.safeParse({ ...base, timeout: 3600 }).success).toBe(true)
    expect(upsert.safeParse({ ...base, timeout: 0 }).success).toBe(false)
    expect(upsert.safeParse({ ...base, timeout: 3601 }).success).toBe(false)
    expect(upsert.safeParse({ ...base, timeout: 60_000 }).success).toBe(false)
    expect(upsert.safeParse({ ...base, timeout: 1.5 }).success).toBe(false)
  })

  it('url 只接受 http(s)；command 是单个可执行文件，不许含换行', () => {
    const http = (url: string): unknown => ({ ...base, transport: { kind: 'http', url } })
    expect(upsert.safeParse(http('https://mcp.acme.test/mcp')).success).toBe(true)
    // 内网 http 是真实用法（UI 层再给明文传输警告）
    expect(upsert.safeParse(http('http://10.0.0.5:6001/mcp')).success).toBe(true)
    expect(upsert.safeParse(http('ftp://mcp.acme.test/mcp')).success).toBe(false)
    expect(upsert.safeParse(http('file:///etc/passwd')).success).toBe(false)
    expect(upsert.safeParse(http('not-a-url')).success).toBe(false)

    const stdio = (command: string): unknown => ({ ...base, transport: { kind: 'stdio', command } })
    expect(upsert.safeParse(stdio('npx')).success).toBe(true)
    expect(upsert.safeParse(stdio('npx\nrm -rf /')).success).toBe(false)
    expect(upsert.safeParse(stdio('   ')).success).toBe(false)
    // 结构字段互斥：stdio 里塞 url 会被 strict 拒，避免「既像 stdio 又像 http」
    expect(
      upsert.safeParse({
        ...base,
        transport: { kind: 'stdio', command: 'npx', url: 'https://x/y' }
      }).success
    ).toBe(false)
  })

  it('会话引用二选一：sessionKey 与 sessionFile 不能同时出现', () => {
    expect(probe.safeParse({}).success).toBe(true)
    expect(probe.safeParse({ sessionKey: 'k1' }).success).toBe(true)
    expect(probe.safeParse({ sessionFile: 'C:/sessions/s.jsonl' }).success).toBe(true)
    expect(probe.safeParse({ sessionKey: 'k1', sessionFile: 'C:/sessions/s.jsonl' }).success).toBe(
      false
    )
    expect(
      upsert.safeParse({ ...base, sessionKey: 'k1', sessionFile: 'C:/sessions/s.jsonl' }).success
    ).toBe(false)
  })

  it('strict：多余字段被拒（含 path / agentDir / projectRoot 这类「客户端指定路径」）', () => {
    expect(upsert.safeParse({ ...base, projectRoot: 'C:/work' }).success).toBe(false)
    expect(upsert.safeParse({ ...base, agentDir: 'C:/pi' }).success).toBe(false)
    expect(upsert.safeParse({ ...base, path: 'C:/pi/mcp.json' }).success).toBe(false)

    expect(remove.safeParse({ name: 'acme', scope: 'global' }).success).toBe(true)
    expect(remove.safeParse({ name: 'acme', scope: 'global', path: 'C:/x' }).success).toBe(false)

    // env / headers 补丁里的项也只收 key + value
    expect(
      upsert.safeParse({ ...base, env: { set: [{ key: 'TOKEN', value: 'v', extra: 1 }] } }).success
    ).toBe(false)
    expect(
      upsert.safeParse({ ...base, env: { set: [{ key: 'TOKEN', value: 'v' }], remove: ['OLD'] } })
        .success
    ).toBe(true)
  })

  it('exposure 写入侧只收 4 个规范值（codemode-deferred 只是读侧别名）', () => {
    expect(upsert.safeParse({ ...base, exposure: 'codemode' }).success).toBe(true)
    expect(upsert.safeParse({ ...base, exposure: 'deferred' }).success).toBe(true)
    expect(upsert.safeParse({ ...base, exposure: 'codemode-deferred' }).success).toBe(false)
    expect(upsert.safeParse({ ...base, exposure: 'direct' }).success).toBe(true)
    expect(upsert.safeParse({ ...base, exposure: 'hidden' }).success).toBe(true)
  })
})

/**
 * `skills:*` 的会话引用互斥（v0.17.3 补齐）。
 *
 * `pkg:*` 与 `mcp:*` 早就写着「两者只能传一个」，`skills:install` 之前漏了这条：
 * 活跃任务同时持有 sessionKey 与 filePath 时，一次带两个也能过校验，主进程只能按自己的
 * 判断挑一个 —— 契约层面的模糊地带。现在三条通道口径一致。
 */
describe('v0.17.3：skills 安装的会话引用互斥', () => {
  const install = getInputSchema(IPC_INVOKE_CHANNELS.skillsInstall)
  const base = {
    url: 'https://example.com/skills/demo/SKILL.md',
    scope: 'project'
  }

  it('只带一个引用 / 都不带：通过', () => {
    expect(install.safeParse(base).success).toBe(true)
    expect(install.safeParse({ ...base, sessionKey: 'sess-1' }).success).toBe(true)
    expect(install.safeParse({ ...base, sessionFile: 'C:/sessions/a.jsonl' }).success).toBe(true)
  })

  it('两个同时带：拒绝（与 pkg/mcp 同一口径）', () => {
    const result = install.safeParse({
      ...base,
      sessionKey: 'sess-1',
      sessionFile: 'C:/sessions/a.jsonl'
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.message).join(' ')).toContain('只能传一个')
    }
  })

  it('空串引用不算「带了」以外的惊喜：仍按 min(1) 拒绝', () => {
    expect(install.safeParse({ ...base, sessionKey: '' }).success).toBe(false)
    expect(install.safeParse({ ...base, sessionFile: '' }).success).toBe(false)
  })
})
