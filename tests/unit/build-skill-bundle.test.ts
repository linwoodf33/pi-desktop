import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * U48-19：构建期硬断言（A48-11）。
 *
 * 这些用例跑的是**真实脚本**（子进程 + `PI_DESKTOP_SKILLS_ROOT` 指向临时目录），
 * 断言的是 `process.exit(1)` 本身 —— 只测导出函数测不到「构建会不会真的中止」。
 *
 * 坏输入四类（文档 §4.1 U48-19）：
 * 1. 无 LICENSE 的第三方技能；2. 超体积；3. 夹带 `.exe`；4. name 与目录名不符。
 * 另外补两条硬红线：许可证黑名单命中（Anthropic）与 NOTICE 漏登记。
 */

const SCRIPT = join(__dirname, '..', '..', 'scripts', 'build-skill-bundle.mjs')
const NL = String.fromCharCode(10)
const MIT = `MIT License${NL}${NL}Copyright (c) 2026 pi-desktop contributors${NL}`

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-bundle-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

interface SkillInput {
  /** 目录名（默认 = name） */
  dir?: string
  name?: string
  version?: string
  license?: string | null
  extra?: Record<string, string>
}

function writeSkill(input: SkillInput): void {
  const dir = input.dir ?? input.name ?? 'demo'
  const name = input.name ?? dir
  const version = input.version ?? '1.0.0'
  const skillDir = join(root, dir)
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---${NL}name: ${name}${NL}description: 演示技能${NL}version: ${version}${NL}---${NL}${NL}正文${NL}`,
    'utf8'
  )
  if (input.license !== null) {
    writeFileSync(join(skillDir, 'LICENSE.txt'), input.license ?? MIT, 'utf8')
  }
  for (const [rel, content] of Object.entries(input.extra ?? {})) {
    const full = join(skillDir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

function writeNotice(names: string[]): void {
  const rows = names
    .map((name) => `| ${name} | 本项目自研 | MIT | Copyright (c) 2026 pi-desktop contributors |`)
    .join(NL)
  writeFileSync(
    join(root, 'NOTICE.md'),
    `# NOTICE${NL}${NL}| 名称 | 来源 | 许可 | 版权 |${NL}|------|------|------|------|${NL}${rows}${NL}`,
    'utf8'
  )
}

function writeAllow(names: string[]): void {
  writeFileSync(
    join(root, 'skill-directives.allow.json'),
    JSON.stringify({ allowedSkills: names }),
    'utf8'
  )
}

function runScript(): { status: number | null; stderr: string; stdout: string } {
  const result = spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, PI_DESKTOP_SKILLS_ROOT: root },
    encoding: 'utf8'
  })
  return { status: result.status, stderr: result.stderr, stdout: result.stdout }
}

describe('build-skill-bundle.mjs：正常输入', () => {
  it('合法技能 → exit 0，并生成 manifest（含 hash / 版本 / 体积）', () => {
    writeSkill({ name: 'pidesk-demo', version: '1.2.3', extra: { 'references/a.md': 'x' } })
    writeSkill({ name: 'pidesk-other' })
    writeNotice(['pidesk-demo', 'pidesk-other'])

    const { status, stderr } = runScript()
    expect(status, stderr).toBe(0)

    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as {
      totalBytes: number
      skills: { name: string; version: string; files: { path: string; sha256: string }[] }[]
    }
    expect(manifest.skills.map((skill) => skill.name)).toEqual(['pidesk-demo', 'pidesk-other'])
    const demo = manifest.skills[0]
    expect(demo?.version).toBe('1.2.3')
    expect(demo?.files.map((file) => file.path)).toEqual([
      'LICENSE.txt',
      'SKILL.md',
      'references/a.md'
    ])
    expect(manifest.totalBytes).toBeGreaterThan(0)
  })
})

describe('U48-19：四类坏输入必须 exit 1（A48-11）', () => {
  it('① 无 LICENSE.txt 的技能 → exit 1', () => {
    writeSkill({ name: 'pidesk-nolicense', license: null })
    writeNotice(['pidesk-nolicense'])
    const { status, stderr } = runScript()
    expect(status).toBe(1)
    expect(stderr).toContain('LICENSE.txt')
  })

  it('② 超体积（单技能 > 1.5 MB）→ exit 1', () => {
    writeSkill({ name: 'pidesk-fat', extra: { 'big.txt': 'x'.repeat(1_600_000) } })
    writeNotice(['pidesk-fat'])
    const { status, stderr } = runScript()
    expect(status).toBe(1)
    expect(stderr).toContain('超过单技能上限')
  })

  it('③ 夹带 .exe → exit 1', () => {
    writeSkill({ name: 'pidesk-binary', extra: { 'tool.exe': 'MZ' } })
    writeNotice(['pidesk-binary'])
    const { status, stderr } = runScript()
    expect(status).toBe(1)
    expect(stderr).toContain('不允许的二进制文件')
  })

  it('④ frontmatter name 与目录名不符 → exit 1', () => {
    writeSkill({ dir: 'pidesk-dir', name: 'pidesk-other-name' })
    writeNotice(['pidesk-dir', 'pidesk-other-name'])
    const { status, stderr } = runScript()
    expect(status).toBe(1)
    expect(stderr).toContain('与目录名不一致')
  })
})

describe('U48-19 补充：许可证黑名单 / NOTICE / 安装指令（A48 §3.3(a) 断言 6/7、R13）', () => {
  it('LICENSE.txt 命中 Anthropic / All rights reserved → exit 1', () => {
    writeSkill({
      name: 'pidesk-anthropic',
      license: `© 2025 Anthropic, PBC. All rights reserved.${NL}`
    })
    writeNotice(['pidesk-anthropic'])
    const { status, stderr } = runScript()
    expect(status).toBe(1)
    expect(stderr).toContain('许可证黑名单')
  })

  it('NOTICE 缺少某个技能的登记 → exit 1', () => {
    writeSkill({ name: 'pidesk-a' })
    writeSkill({ name: 'pidesk-b' })
    writeNotice(['pidesk-a'])
    const { status, stderr } = runScript()
    expect(status).toBe(1)
    expect(stderr).toContain('NOTICE.md 缺少 pidesk-b')
  })

  it('NOTICE 同一技能登记两次 → exit 1', () => {
    writeSkill({ name: 'pidesk-dup' })
    writeNotice(['pidesk-dup', 'pidesk-dup'])
    const { status, stderr } = runScript()
    expect(status).toBe(1)
    expect(stderr).toContain('必须且只能一条')
  })

  it('SKILL.md 出现 pip install 且未豁免 → exit 1（R13：防模型自主装包）', () => {
    writeSkill({ name: 'pidesk-install' })
    writeFileSync(
      join(root, 'pidesk-install', 'SKILL.md'),
      `---${NL}name: pidesk-install${NL}description: 演示${NL}---${NL}${NL}pip install requests${NL}`,
      'utf8'
    )
    writeNotice(['pidesk-install'])
    const { status, stderr } = runScript()
    expect(status).toBe(1)
    expect(stderr).toContain('安装指令')
  })

  it('显式登记在 skill-directives.allow.json 的技能不再被 R13 拦下', () => {
    writeSkill({ name: 'pidesk-install' })
    writeFileSync(
      join(root, 'pidesk-install', 'SKILL.md'),
      `---${NL}name: pidesk-install${NL}description: 演示${NL}---${NL}${NL}Install: 由用户手动执行${NL}`,
      'utf8'
    )
    writeNotice(['pidesk-install'])
    writeAllow(['pidesk-install'])
    const { status, stderr } = runScript()
    expect(status, stderr).toBe(0)
  })

  it('真的 resources/skills 通过校验（构建期不能因为内容变化而红）', () => {
    // 不设 PI_DESKTOP_SKILLS_ROOT = 跑仓库里的默认根
    const env = { ...process.env }
    delete env['PI_DESKTOP_SKILLS_ROOT']
    const result = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
  })
})
