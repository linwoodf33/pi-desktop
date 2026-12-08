#!/usr/bin/env node
/**
 * 校验 `resources/skills/**` 并生成 `resources/skills/manifest.json`（A48 S3）。
 *
 * 为什么要有这个脚本：安装包内置技能是**随包分发**的内容，一旦有人手工把 docx/xlsx/pptx
 * 这类 Anthropic 专有许可的技能塞进来，就是法律风险，而不是工程质量问题。靠人记住不可靠，
 * 所以把「体积 / 文件数 / 许可黑名单 / NOTICE 登记 / 诱导安装指令」全部做成构建期硬断言：
 * 任一失败即 `process.exit(1)`，`npm run package` / `package:dist` 都跑它（A48-11）。
 *
 * 这份脚本只读仓库内容 + 写一个 manifest.json，不联网、不执行技能里的任何东西。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = resolve(HERE, '..', 'resources', 'skills')

/** 体积与数量上限（文档 §3.3(a)：总体积 ≤ 4 MB、单技能 ≤ 1.5 MB、≤ 200 文件/技能） */
export const LIMITS = {
  totalBytes: 4 * 1024 * 1024,
  perSkillBytes: 1.5 * 1024 * 1024,
  filesPerSkill: 200
}

/** 禁止把二进制造型塞进「技能」 */
const FORBIDDEN_FILE_RE = /\.(exe|node|dll|pyc|so|dylib)$/i

/** 许可证黑名单：`LICENSE.txt` 命中任一即失败（含「may not ... distribute」这类措辞） */
const LICENSE_BLACKLIST = [
  /anthropic/i,
  /all rights reserved/i,
  /may\s+not[\s\S]{0,80}?distribut/i,
  /禁止[\s\S]{0,20}(分发|再分发|复制)/
]

/**
 * R13：SKILL.md 里的命令式安装指令会被模型真的执行，可能悄悄改动用户的全局环境。
 * 命中且不在 allow.json 豁免列表 → 失败。
 */
const DIRECTIVE_PATTERNS = [
  /\bInstall\s*:/i,
  /\bnpm\s+(?:i|install)\s+(?:-g|--global)\b/i,
  /\bpip3?\s+install\b/i,
  /\bbrew\s+install\b/i,
  /\bwinget\s+install\b/i,
  /\bchoco\s+install\b/i,
  /\bcargo\s+install\b/i
]

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const VERSION_RE = /^\d+\.\d+\.\d+$/

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** 极简 frontmatter 解析：只认首个 `---` 块里的 `key: value`（技能规范只用得到这几个键） */
export function parseFrontmatter(text) {
  const fields = {}
  const lines = text.split(/\r?\n/)
  if (lines[0] === undefined || lines[0].trim() !== '---') return fields
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '---') break
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    fields[match[1]] = value
  }
  return fields
}

/** 递归列出目录下所有文件（相对路径，posix 分隔）；符号链接直接报错（不允许指到包外） */
function collectFiles(root) {
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (lstatSync(full).isSymbolicLink()) {
        throw new Error(`不允许符号链接：${relative(root, full)}`)
      }
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (entry.isFile()) files.push(relative(root, full).split(sep).join('/'))
    }
  }
  walk(root)
  return files.sort()
}

/** 从 NOTICE.md 的登记表里取「每一行的技能名」（表头与分隔行不算） */
export function parseNoticeNames(text) {
  const names = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue
    const cells = trimmed
      .slice(1, trimmed.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((cell) => cell.trim())
    if (cells.length < 4) continue
    const name = cells[0]
    if (name === '' || /^:?-{2,}:?$/.test(name) || /^名称$/.test(name)) continue
    names.push({ name, cells })
  }
  return names
}

/**
 * 核心校验（不写盘）。返回 `{ errors, manifest }`：有 errors 时构建必须中止。
 * 导出是为了单测能直接喂坏输入，而不必每次起子进程。
 */
export function buildBundle(options = {}) {
  const root = resolve(options.root ?? DEFAULT_ROOT)
  const errors = []

  if (!existsSync(root)) {
    return { errors: [`技能根目录不存在：${root}`], manifest: undefined }
  }

  const skillDirs = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort()

  if (skillDirs.length === 0) errors.push('技能根目录下没有任何技能目录')

  // NOTICE 是构建必要产物：缺它直接失败（不是 warning）
  const noticePath = join(root, 'NOTICE.md')
  const noticeNames = existsSync(noticePath)
    ? parseNoticeNames(readFileSync(noticePath, 'utf8'))
    : []
  if (!existsSync(noticePath)) errors.push('缺少 NOTICE.md（每个技能必须有来源与许可登记）')

  const noticeCount = new Map()
  for (const entry of noticeNames) {
    if (entry.cells.some((cell) => cell.length === 0)) {
      errors.push(`NOTICE.md 登记行有空单元格：${entry.cells.join(' | ')}`)
    }
    noticeCount.set(entry.name, (noticeCount.get(entry.name) ?? 0) + 1)
  }

  // R13 豁免列表：默认空；登记了不存在的技能视为陈旧条目，也失败
  const allowPath = join(root, 'skill-directives.allow.json')
  let allowList = []
  if (existsSync(allowPath)) {
    try {
      const parsed = JSON.parse(readFileSync(allowPath, 'utf8'))
      const list = parsed?.allowedSkills
      if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
        errors.push('skill-directives.allow.json：allowedSkills 必须是字符串数组')
      } else {
        allowList = list
      }
    } catch (error) {
      errors.push(`skill-directives.allow.json 解析失败：${error.message}`)
    }
  }

  const skills = []
  let totalBytes = 0

  for (const name of skillDirs) {
    const dir = join(root, name)
    const skillMdPath = join(dir, 'SKILL.md')

    if (!SKILL_NAME_RE.test(name)) {
      errors.push(`技能目录名不合法（只允许小写字母/数字/点/下划线/连字符）：${name}`)
    }
    if (!existsSync(skillMdPath)) {
      errors.push(`${name}：缺少 SKILL.md`)
      continue
    }

    const text = readFileSync(skillMdPath, 'utf8')
    const fields = parseFrontmatter(text)
    const declared = (fields['name'] ?? '').trim()
    if (declared !== name) {
      errors.push(`${name}：SKILL.md frontmatter 的 name="${declared}" 与目录名不一致`)
    }
    if ((fields['description'] ?? '').trim().length === 0) {
      errors.push(`${name}：SKILL.md 缺少 description（模型靠它匹配技能）`)
    }
    const version = (fields['version'] ?? '1.0.0').trim()
    if (!VERSION_RE.test(version)) {
      errors.push(`${name}：version="${version}" 不是 x.y.z 形式`)
    }

    // 许可：文件必须存在，且文本不得命中黑名单
    const licensePath = join(dir, 'LICENSE.txt')
    if (!existsSync(licensePath)) {
      errors.push(`${name}：缺少 LICENSE.txt`)
    } else {
      const license = readFileSync(licensePath, 'utf8')
      for (const pattern of LICENSE_BLACKLIST) {
        if (pattern.test(license)) {
          errors.push(
            `${name}：LICENSE.txt 命中许可证黑名单（${String(pattern)}）—— 该技能不允许随包分发`
          )
        }
      }
    }

    // R13：诱导模型自主安装依赖
    for (const pattern of DIRECTIVE_PATTERNS) {
      const match = pattern.exec(text)
      if (match !== null && !allowList.includes(name)) {
        errors.push(
          `${name}：SKILL.md 含安装指令「${match[0]}」，且未在 skill-directives.allow.json 豁免（R13）`
        )
      }
    }

    // 文件清单 / 体积 / 扩展名
    let files
    try {
      files = collectFiles(dir)
    } catch (error) {
      errors.push(`${name}：${error.message}`)
      continue
    }
    if (files.length > LIMITS.filesPerSkill) {
      errors.push(
        `${name}：文件数 ${String(files.length)} 超过上限 ${String(LIMITS.filesPerSkill)}`
      )
    }

    let skillBytes = 0
    const manifestFiles = []
    for (const rel of files) {
      const full = join(dir, rel.split('/').join(sep))
      if (FORBIDDEN_FILE_RE.test(rel)) {
        errors.push(`${name}：不允许的二进制文件 ${rel}（技能只能是文本）`)
      }
      const size = statSync(full).size
      skillBytes += size
      manifestFiles.push({ path: rel, sha256: sha256(readFileSync(full)), bytes: size })
    }
    if (skillBytes > LIMITS.perSkillBytes) {
      errors.push(
        `${name}：${String(skillBytes)} B 超过单技能上限 ${String(LIMITS.perSkillBytes)} B（1.5 MB）`
      )
    }
    totalBytes += skillBytes

    // NOTICE：每个技能有且仅有一行
    const count = noticeCount.get(name) ?? 0
    if (count === 0) errors.push(`NOTICE.md 缺少 ${name} 的来源与许可登记`)
    if (count > 1) errors.push(`NOTICE.md 中 ${name} 有 ${String(count)} 条登记（必须且只能一条）`)

    skills.push({ name, version, bytes: skillBytes, files: manifestFiles })
  }

  // NOTICE / 豁免表里不允许留下清单外的陈旧条目（否则登记表与实际内容会漂移）
  const skillNames = new Set(skillDirs)
  for (const entry of noticeNames) {
    if (!skillNames.has(entry.name)) {
      errors.push(`NOTICE.md 登记了不存在的技能：${entry.name}`)
    }
  }
  for (const name of allowList) {
    if (!skillNames.has(name)) {
      errors.push(`skill-directives.allow.json 豁免了不存在的技能：${name}`)
    }
  }

  const dupes = skills
    .map((skill) => skill.name)
    .filter((name, index, all) => all.indexOf(name) !== index)
  for (const dupe of dupes) errors.push(`技能名重复：${dupe}`)

  if (totalBytes > LIMITS.totalBytes) {
    errors.push(
      `内置技能总体积 ${String(totalBytes)} B 超过上限 ${String(LIMITS.totalBytes)} B（4 MB）`
    )
  }

  const manifest = {
    schemaVersion: 1,
    totalBytes,
    skills: skills.map((skill) => ({
      name: skill.name,
      version: skill.version,
      bytes: skill.bytes,
      files: skill.files
    }))
  }

  return { errors, manifest }
}

/** 写 manifest.json（只在没有错误时调用，避免留下半可信的清单） */
export function writeManifest(root, manifest) {
  const target = join(resolve(root), 'manifest.json')
  writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return target
}

function main() {
  // 测试钩子：`PI_DESKTOP_SKILLS_ROOT` 指向临时目录，就能验证四类坏输入
  const root = process.env.PI_DESKTOP_SKILLS_ROOT ?? DEFAULT_ROOT
  const { errors, manifest } = buildBundle({ root })

  if (errors.length > 0) {
    console.error(`[skills] 校验失败（${String(errors.length)} 项），构建中止：`)
    for (const error of errors) console.error(`  ✗ ${error}`)
    process.exit(1)
  }

  const target = writeManifest(root, manifest)
  console.log(
    `[skills] ${String(manifest.skills.length)} 个技能，${String(manifest.totalBytes)} B → ${target}`
  )
  for (const skill of manifest.skills) {
    console.log(
      `  - ${skill.name}@${skill.version}（${String(skill.files.length)} 文件 / ${String(skill.bytes)} B）`
    )
  }
}

// 直接执行时才跑 main（被单测 import 时没有副作用）
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
