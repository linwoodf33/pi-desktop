import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'

import type { SkillCatalogView, SkillSummary } from '../../shared/contracts/skills'

import { parseFrontmatter } from './agent-catalog'

/**
 * 技能清单（A31，只读）。
 *
 * 规范：技能是**含 `SKILL.md` 的目录**（frontmatter `name`/`description`，正文为指令）。
 * 扫描位置与 pi 一致：
 * - global：`<agent-dir>/skills/**\/SKILL.md`
 * - project：`<workspace>/.pi/skills/**`、`<workspace>/.agents/skills/**`
 *
 * 只读、不执行、不返回正文 —— 客户端只负责「让用户看到有哪些技能可用」。
 * project 同名覆盖 global（与 pi 的优先级一致）。
 */
const MAX_FILES = 400
const MAX_DEPTH = 4

export interface SkillCatalogOptions {
  agentDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /**
   * A48：内置技能根（`resources/skills`，含 `manifest.json`）。
   *
   * 只用于把「由我们播种」的全局技能标成 `origin: 'bundled'`；不改变扫描规则，
   * 也不参与 pi 的加载优先级（A31 的既有语义一字不变）。
   */
  seedRoot?: string
}

/** 播种标记文件名（与 `skill-seeder.ts` 同一份事实；这里只读，不写） */
const SEED_MARKER_FILE = '.pi-desktop-seed.json'

/**
 * 内置技能名清单（manifest.json），只读一次。
 *
 * 返回 `undefined` = 读不到 manifest（开发态没跑构建脚本 / 打包缺文件）。
 * 此时退化为「只看标记文件」——标记只由我们写，仍足以区分 bundled / user。
 */
function createBundledNameCache(seedRoot: string | undefined): () => Set<string> | undefined {
  let cached: Set<string> | undefined
  let loaded = false
  return () => {
    if (loaded) return cached
    loaded = true
    if (seedRoot === undefined) return undefined
    try {
      const parsed = JSON.parse(readFileSync(join(seedRoot, 'manifest.json'), 'utf8')) as {
        skills?: { name?: unknown }[]
      }
      const names = new Set<string>()
      for (const skill of parsed.skills ?? []) {
        if (typeof skill.name === 'string') names.add(skill.name)
      }
      cached = names
    } catch {
      cached = undefined
    }
    return cached
  }
}

type SkillOrigin = 'bundled' | 'user' | 'project'

/** 判定全局技能来源：有我们的标记 + 名字在 manifest 里 → bundled，否则 user */
function globalSkillOrigin(
  dir: string,
  name: string,
  bundledNames: Set<string> | undefined
): SkillOrigin {
  const markerPath = join(dir, SEED_MARKER_FILE)
  if (!existsSync(markerPath)) return 'user'
  try {
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as {
      seededBy?: unknown
      name?: unknown
    }
    if (marker.seededBy !== 'pi-desktop') return 'user'
    if (marker.name !== name) return 'user'
    if (bundledNames !== undefined && !bundledNames.has(name)) return 'user'
    return 'bundled'
  } catch {
    return 'user'
  }
}

export interface SkillCatalog {
  /** `projectRoot` 由调用方给出（新建任务/当前任务的工作目录） */
  list: (projectRoot?: string) => SkillCatalogView
  /** pi 配置目录（安装「全局技能」时的根：`<agentDir>/skills`） */
  agentDir: () => string
}

/** 递归找 `SKILL.md`（只认这个名字；其他 md 是技能内部资料，不是技能定义） */
function collectSkillFiles(root: string): string[] {
  const out: string[] = []
  if (!existsSync(root)) return out
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH || out.length >= MAX_FILES) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) return
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        // 跳过隐藏目录：`.pi-desktop-old-*` / `.pi-desktop-tmp-*` 是播种的备份与半成品，
        // 里面是**旧版本**的技能目录。扫进来会让同一个技能出现两个版本（甚至让复活的判断失真）。
        // 合法技能名必须字母数字开头（见 skill-seeder 的 SKILL_NAME_RE），所以不会误伤。
        if (entry.name.startsWith('.')) continue
        walk(full, depth + 1)
        continue
      }
      if (entry.isFile() && entry.name === 'SKILL.md') out.push(full)
    }
  }
  walk(root, 0)
  return out
}

/** 读文件失败返回空串（技能扫描必须是「永不抛」的只读路径） */
function readFileSyncOrEmpty(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function readSkill(
  file: string,
  root: string,
  scope: 'global' | 'project',
  origin: SkillOrigin
): SkillSummary | undefined {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  const fields = parseFrontmatter(text)
  // 目录名是兜底 name（很多技能目录名与 name 一致）
  const name = (fields['name'] ?? basename(dirname(file))).trim()
  if (name.length === 0) return undefined

  const rel = relative(root, dirname(file)).split(sep).join('/')
  const group = rel.length === 0 ? [] : rel.split('/').filter((segment) => segment.length > 0)

  const summary: SkillSummary = { name, group, scope, origin, file }
  const description = fields['description']
  if (description !== undefined) summary.description = description
  return summary
}

export function createSkillCatalog(options: SkillCatalogOptions = {}): SkillCatalog {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const agentDir = options.agentDir ?? env['PI_CODING_AGENT_DIR'] ?? join(home, '.pi', 'agent')
  const bundledNames = createBundledNameCache(options.seedRoot)

  function scan(projectRoot?: string): SkillSummary[] {
    const byName = new Map<string, SkillSummary>()
    const globalRoot = join(agentDir, 'skills')
    for (const file of collectSkillFiles(globalRoot)) {
      const dir = dirname(file)
      const declared = parseFrontmatter(readFileSyncOrEmpty(file))['name']
      const name = (declared ?? basename(dir)).trim()
      // 先算来源再看技能是否有效：name 兜底口径与 readSkill 完全一致
      const origin = globalSkillOrigin(dir, name, bundledNames())
      const skill = readSkill(file, globalRoot, 'global', origin)
      if (skill !== undefined) byName.set(skill.name, skill)
    }
    if (projectRoot !== undefined && projectRoot.length > 0) {
      for (const root of [
        join(projectRoot, '.pi', 'skills'),
        join(projectRoot, '.agents', 'skills')
      ]) {
        for (const file of collectSkillFiles(root)) {
          const skill = readSkill(file, root, 'project', 'project')
          if (skill !== undefined) byName.set(skill.name, skill)
        }
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  return {
    list: (projectRoot?: string) => ({ skills: scan(projectRoot) }),
    agentDir: () => agentDir
  }
}
