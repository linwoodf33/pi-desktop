import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

import type { MaintenanceLock } from './maintenance-lock'

/**
 * 内置技能播种（A48 S3）。
 *
 * 一句话：把安装包里的 `resources/skills/**` 复制到 `<agentDir>/skills/<name>/`，
 * 但**只在用户没动过**的前提下。三条硬约束：
 *
 * 1. **绝不覆盖用户资产**：目标目录没有我们的标记文件（`.pi-desktop-seed.json`）→ 一律跳过
 *    （`skippedUserOwned`）；有标记但内容 hash 与标记不符（用户改过）→ 跳过
 *    （`skippedUserModified`）。判定矩阵见文档 §3.3(b)，本文件的 `plan()` 逐条实现。
 * 2. **尊重删除**：用户删掉我们播过的技能 → tombstone，之后不再复活；只有设置页显式
 *    「恢复内置技能」才清 tombstone。tombstone **只对 manifest 里列过的技能名生效**，
 *    所以永远不会误伤用户自装的 `docx` 之类（§3.4 第 3 条）。
 * 3. **失败不阻断**（A48-8）：任何 I/O 异常都收敛成 `ok:false` + `failed[]`，
 *    绝不抛穿到会话创建 / 应用启动路径。
 *
 * 写入是「staging → 校验 → 写标记 → rename」：中途失败只会留下自己的 tmp 目录（会被清理），
 * 目标目录要么是旧的完整版本，要么是新版本，不存在半个技能。
 */

/** 标记文件：唯一能证明「这个目录是我们播的」的东西 */
export const SEED_MARKER = '.pi-desktop-seed.json'
const STAGING_PREFIX = '.pi-desktop-tmp-'
const BACKUP_PREFIX = '.pi-desktop-old-'
const MARKER_BY = 'pi-desktop'

/** 技能名白名单：与 `skill-installer.ts` 同一口径（防路径穿越，同时是目录名规则） */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

/* ------------------------------------------------------------------ *
 * 注入式文件系统（单测用内存 fs / 失败注入，生产用 node:fs）
 * ------------------------------------------------------------------ */

export interface FsDirEntry {
  name: string
  isDirectory(): boolean
  isFile(): boolean
}

/**
 * 播种用到的**最小** fs 面。
 *
 * 为什么不直接 `import { ... } from 'node:fs'`：U48-13/16/17 要模拟「用户改过文件」
 * 「rename 失败」「跨卷 EXDEV」，这些只能在注入层造出来，而且测试还要求**零真实写入**
 * （绝不能碰本机的 `~/.pi/agent/skills`）。
 */
export interface FsLike {
  exists(path: string): boolean
  isDirectory(path: string): boolean
  readText(path: string): string
  readBuffer(path: string): Buffer
  list(path: string): FsDirEntry[]
  writeText(path: string, text: string): void
  mkdirp(path: string): void
  /** 递归删除（不存在也不报错） */
  remove(path: string): void
  rename(from: string, to: string): void
  copyFile(from: string, to: string): void
}

/** 生产实现：薄封装 node:fs（除了 `remove` 的 force 语义外不做任何判断） */
export const nodeFs: FsLike = {
  exists: (path) => existsSync(path),
  isDirectory: (path) => {
    try {
      return statSync(path).isDirectory()
    } catch {
      return false
    }
  },
  readText: (path) => readFileSync(path, 'utf8'),
  readBuffer: (path) => readFileSync(path),
  list: (path): FsDirEntry[] => readdirSync(path, { withFileTypes: true }),
  writeText: (path, text) => {
    writeFileSync(path, text, 'utf8')
  },
  mkdirp: (path) => {
    mkdirSync(path, { recursive: true })
  },
  remove: (path) => {
    rmSync(path, { recursive: true, force: true })
  },
  rename: (from, to) => {
    renameSync(from, to)
  },
  copyFile: (from, to) => {
    copyFileSync(from, to)
  }
}

/* ------------------------------------------------------------------ *
 * 数据形态（manifest / 标记 / 落盘状态 / 报告）
 * ------------------------------------------------------------------ */

export interface BundledSkillFile {
  /** 相对技能目录的 posix 路径（如 `SKILL.md`、`references/a.md`） */
  path: string
  sha256: string
  bytes: number
}

export interface BundledSkill {
  name: string
  /** `x.y.z`；内容变化由构建脚本 + 手工 bump 决定 */
  version: string
  bytes: number
  files: BundledSkillFile[]
}

/** `resources/skills/manifest.json`（由 `scripts/build-skill-bundle.mjs` 生成） */
export interface SkillManifest {
  schemaVersion: number
  totalBytes: number
  skills: BundledSkill[]
}

export interface SeedSource {
  /** 打包后 = `process.resourcesPath/skills`；开发态 = `<appPath>/resources/skills` */
  root: string
  manifestPath: string
  /** 桌面端版本（`app.getVersion()`）；升级后首次启动据此触发一次播种 */
  bundledVersion: string
}

/** 目标目录里我们写的标记 */
export interface SeedMarkerFile {
  seededBy: typeof MARKER_BY
  name: string
  version: string
  bundledVersion: string
  /** 相对路径 → `sha256:<hex>`（**不含标记文件自己**） */
  files: Record<string, string>
  seededAt: string
}

/**
 * 落盘状态（默认 `<userData>/seed-skills.json`）。
 *
 * **按归一化 agentDir 分桶**（U48-18）：用户把 `PI_CODING_AGENT_DIR` 指到另一块盘时，
 * tombstone / seeded 记录不能互相污染 —— 否则在 A 盘删掉的技能会让 B 盘也不播种。
 */
export interface SeedStateBucket {
  tombstones: string[]
  /** 上一轮「我们播过且仍带标记」的技能名（用于发现用户删除 → 打 tombstone） */
  seeded: string[]
}

export interface SeedState {
  bundledVersion?: string
  buckets: Record<string, SeedStateBucket>
  lastError?: string
}

export type SeedAction = 'seed' | 'upgrade' | 'noop' | 'user-modified' | 'user-owned' | 'suppressed'

/**
 * 报告形态（A48 S3 返工项 4）：**「忙」与「成功但没变化」必须能被调用方区分**。
 *
 * - `applied`：真的跑了一遍判定矩阵（可能什么都没变 → 看 `unchanged`）；
 * - `busy`：维护锁被别的作业持有，**一个字节都没动**（没播种、也没清 tombstone）；
 * - `error`：整体失败（manifest 读不出来之类漏网异常）。
 *
 * 早先 `busy` 只带 `ok:true` + message，设置页只能把它显示成「已恢复：新增 0 个」，
 * 把「什么都没做」说成了「做完了」。
 */
export type SeedStatus = 'applied' | 'busy' | 'error'

export interface SeedPlanItem {
  name: string
  action: SeedAction
  /** 内置版本 */
  version: string
  /** 目标目录里标记记录的版本（有标记时） */
  installedVersion?: string
}

export interface SeedPlan {
  bundledVersion: string
  items: SeedPlanItem[]
  /** 当前 agentDir 桶里的 tombstone（设置页展示用） */
  tombstones: string[]
}

export interface SeedReport {
  ok: boolean
  status: SeedStatus
  seeded: string[]
  upgraded: string[]
  skippedUserModified: string[]
  skippedUserOwned: string[]
  /** 有 tombstone（用户删过） */
  suppressed: string[]
  /** 幂等命中，未动磁盘 */
  unchanged: string[]
  failed: { name: string; reason: string }[]
  /** 崩溃窗口恢复：从 `.pi-desktop-old-*` 挪回原位的技能名（返工项 2） */
  recovered: string[]
  agentDir: string
  message?: string
}

/** `run()` 的选项 */
export interface SeedRunOptions {
  /** 忽略**全部** tombstone 重播（设置页「恢复内置技能」全部）；仍**不覆盖**用户改过 / 自建的同名目录 */
  force?: boolean
  /** 只忽略这些技能名的 tombstone（设置页「恢复内置技能」单个） */
  restore?: readonly string[]
}

export interface SkillSeederDeps {
  source: SeedSource
  agentDir: () => string
  readState: () => Promise<SeedState | undefined>
  writeState: (next: SeedState) => Promise<void>
  fs?: FsLike
  now?: () => Date
  /** 维护锁：与 `pi update` / `pi install` / onboarding 互斥（缺省不拿锁） */
  lock?: MaintenanceLock
  /** 随机源（staging / backup 目录名）；单测可固定 */
  randomId?: () => string
}

export interface SkillSeeder {
  /** 只读：算差异，不落盘（设置页预览用） */
  plan(): Promise<SeedPlan>
  run(opts?: SeedRunOptions): Promise<SeedReport>
  /** 用户删掉后打 tombstone（只接受 manifest 里的技能名） */
  suppress(name: string): Promise<void>
  /** 设置页「恢复内置技能」（单个） */
  restore(name: string): Promise<SeedReport>
  /** 设置页「恢复内置技能」（全部清单内技能） */
  restoreAll(): Promise<SeedReport>
}

/* ------------------------------------------------------------------ *
 * 纯工具
 * ------------------------------------------------------------------ */

function sha256Of(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/** 目标目录里相对 posix 路径（`files` 的键） */
function toPosix(path: string): string {
  return path.split(sep).join('/')
}

/**
 * 分桶键：同一目录的不同写法必须落到同一个桶。
 *
 * `resolve` 消掉 `..` 与重复分隔符；Windows 大小写不敏感 → 统一小写。
 * 这里**不做 realpath**（会解析符号链接，反而让「同一物理目录」出现两个键）。
 */
export function seedBucketKey(agentDir: string, platform: NodeJS.Platform): string {
  const normalized = resolve(agentDir)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** 递归列出目录下所有文件（相对 posix 路径），排除标记文件本身 */
function listRelativeFiles(fs: FsLike, root: string, base = root): string[] {
  const out: string[] = []
  for (const entry of fs.list(root)) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      out.push(...listRelativeFiles(fs, full, base))
      continue
    }
    if (!entry.isFile()) continue
    const rel = toPosix(relative(base, full))
    if (rel === SEED_MARKER) continue
    out.push(rel)
  }
  return out.sort()
}

/** 目录内容指纹：`rel → sha256`（不含标记文件） */
export function hashDirectory(fs: FsLike, dir: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rel of listRelativeFiles(fs, dir)) {
    map.set(rel, sha256Of(fs.readBuffer(join(dir, rel.split('/').join(sep)))))
  }
  return map
}

function sameHashes(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false
  }
  return true
}

/** marker 里存的是 `sha256:<hex>`；比对时统一成裸 hex */
function stripHashPrefix(value: string): string {
  return value.startsWith('sha256:') ? value.slice('sha256:'.length) : value
}

/** `x.y.z` 比较；非 semver 一律视为「无法比较」→ 相等（不替换） */
function compareSemver(a: string, b: string): number {
  const parse = (value: string): [number, number, number] | undefined => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value)
    return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])]
  }
  const left = parse(a)
  const right = parse(b)
  if (left === undefined || right === undefined) return 0
  const [aMajor, aMinor, aPatch] = left
  const [bMajor, bMinor, bPatch] = right
  if (aMajor !== bMajor) return aMajor > bMajor ? 1 : -1
  if (aMinor !== bMinor) return aMinor > bMinor ? 1 : -1
  if (aPatch !== bPatch) return aPatch > bPatch ? 1 : -1
  return 0
}

function isExdev(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EXDEV'
  )
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* ------------------------------------------------------------------ *
 * 服务本体
 * ------------------------------------------------------------------ */

function emptyReport(agentDir: string): SeedReport {
  return {
    ok: true,
    status: 'applied',
    seeded: [],
    upgraded: [],
    skippedUserModified: [],
    skippedUserOwned: [],
    suppressed: [],
    unchanged: [],
    failed: [],
    recovered: [],
    agentDir
  }
}

/** 从 `.pi-desktop-old-<name>-<rand>` 解析出技能名（认不出来 → undefined） */
export function backupTargetName(entryName: string): string | undefined {
  if (!entryName.startsWith(BACKUP_PREFIX)) return undefined
  const rest = entryName.slice(BACKUP_PREFIX.length)
  const dash = rest.lastIndexOf('-')
  if (dash <= 0) return undefined
  const name = rest.slice(0, dash)
  return SKILL_NAME_RE.test(name) ? name : undefined
}

export function createSkillSeeder(deps: SkillSeederDeps): SkillSeeder {
  const fs = deps.fs ?? nodeFs
  const now = deps.now ?? ((): Date => new Date())
  const randomId = deps.randomId ?? ((): string => randomUUID().slice(0, 8))
  const platform = process.platform

  /** manifest 只在一次调用内解析一次（run/plan 各自读一次，构建期不会变） */
  function loadManifest(): SkillManifest {
    const text = fs.readText(deps.source.manifestPath)
    const parsed = JSON.parse(text) as Partial<SkillManifest>
    if (!Array.isArray(parsed.skills)) throw new Error('manifest.json 缺少 skills 数组')
    return {
      schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1,
      totalBytes: typeof parsed.totalBytes === 'number' ? parsed.totalBytes : 0,
      skills: parsed.skills.map((skill) => ({
        name: String(skill.name),
        version: String(skill.version),
        bytes: Number(skill.bytes ?? 0),
        files: Array.isArray(skill.files)
          ? skill.files.map((file) => ({
              path: String(file.path),
              sha256: String(file.sha256),
              bytes: Number(file.bytes ?? 0)
            }))
          : []
      }))
    }
  }

  /** 读目标目录的标记；缺失 / 损坏 / 不是我们的 → undefined（等于「用户自建」） */
  function readMarker(dir: string): SeedMarkerFile | undefined {
    const path = join(dir, SEED_MARKER)
    if (!fs.exists(path)) return undefined
    try {
      const parsed = JSON.parse(fs.readText(path)) as Partial<SeedMarkerFile>
      if (parsed.seededBy !== MARKER_BY) return undefined
      if (typeof parsed.name !== 'string' || typeof parsed.version !== 'string') return undefined
      if (typeof parsed.files !== 'object' || parsed.files === null) return undefined
      const files: Record<string, string> = {}
      for (const [key, value] of Object.entries(parsed.files)) {
        if (typeof value === 'string') files[key] = stripHashPrefix(value)
      }
      return {
        seededBy: MARKER_BY,
        name: parsed.name,
        version: parsed.version,
        bundledVersion: typeof parsed.bundledVersion === 'string' ? parsed.bundledVersion : '',
        files,
        seededAt: typeof parsed.seededAt === 'string' ? parsed.seededAt : ''
      }
    } catch {
      return undefined
    }
  }

  async function readStateSafe(): Promise<SeedState> {
    try {
      const state = await deps.readState()
      if (state === undefined) return { buckets: {} }
      return {
        ...(state.bundledVersion === undefined ? {} : { bundledVersion: state.bundledVersion }),
        ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
        buckets: typeof state.buckets === 'object' && state.buckets !== null ? state.buckets : {}
      }
    } catch {
      // 状态文件读不出来只意味着「没有 tombstone 记录」，不是失败
      return { buckets: {} }
    }
  }

  async function writeStateSafe(next: SeedState): Promise<void> {
    try {
      await deps.writeState(next)
    } catch {
      /* 状态只是「我们播过什么」的记录，写不进去不该让播种失败 */
    }
  }

  function bucketOf(state: SeedState, key: string): SeedStateBucket {
    const existing = state.buckets[key]
    return {
      tombstones: Array.isArray(existing?.tombstones) ? [...existing.tombstones] : [],
      seeded: Array.isArray(existing?.seeded) ? [...existing.seeded] : []
    }
  }

  /**
   * 判定矩阵（§3.3(b) 五行，逐条对应）。
   *
   * 顺序很重要：**先看 tombstone，再看「目录不存在」，再看标记，最后比 hash**。
   * 任何一条判断失败都必须落到「跳过」而不是「覆盖」——误覆盖用户技能的代价远大于少播一次。
   */
  function actionFor(
    skill: BundledSkill,
    skillsRoot: string,
    bucket: SeedStateBucket,
    tombstoneOverride?: Set<string>
  ): SeedPlanItem {
    const tombstoned =
      tombstoneOverride !== undefined
        ? tombstoneOverride.has(skill.name)
        : bucket.tombstones.includes(skill.name)
    const item: SeedPlanItem = { name: skill.name, action: 'seed', version: skill.version }
    if (tombstoned) {
      item.action = 'suppressed'
      return item
    }

    const target = join(skillsRoot, skill.name)
    if (!fs.exists(target)) return item

    // 同名但不是目录（用户放了个文件）→ 绝不碰
    if (!fs.isDirectory(target)) {
      item.action = 'user-owned'
      return item
    }

    const marker = readMarker(target)
    if (marker === undefined || marker.name !== skill.name) {
      item.action = 'user-owned'
      return item
    }
    item.installedVersion = marker.version

    // 有标记但内容被改过（改/删/加文件都算）→ 跳过
    let actual: Map<string, string>
    try {
      actual = hashDirectory(fs, target)
    } catch {
      item.action = 'user-modified'
      return item
    }
    const expected = new Map(Object.entries(marker.files))
    if (!sameHashes(actual, expected)) {
      item.action = 'user-modified'
      return item
    }

    if (compareSemver(skill.version, marker.version) > 0) {
      item.action = 'upgrade'
      return item
    }
    item.action = 'noop'
    return item
  }

  /** 递归复制目录（跨卷退化路径用；也用于备份） */
  function copyDirectory(from: string, to: string): void {
    fs.mkdirp(to)
    for (const entry of fs.list(from)) {
      const src = join(from, entry.name)
      const dest = join(to, entry.name)
      if (entry.isDirectory()) {
        copyDirectory(src, dest)
        continue
      }
      if (entry.isFile()) fs.copyFile(src, dest)
    }
  }

  /**
   * `rename`，跨卷（EXDEV）时退化为「复制 + 删除源」（R12）。
   *
   * 退化会**明确放弃原子性**：这是文档允许的唯一妥协，前提是调用方在失败时能回滚。
   */
  function moveOrCopy(from: string, to: string): void {
    try {
      fs.rename(from, to)
      return
    } catch (error) {
      if (!isExdev(error)) throw error
    }
    copyDirectory(from, to)
    fs.remove(from)
  }

  /**
   * 崩溃窗口恢复（A48 S3 返工项 2）。
   *
   * 升级是「旧目录 rename 到 `.pi-desktop-old-*` → 新目录 rename 到位 → 删备份」三步。
   * 在第一步与第二步之间硬崩溃，磁盘上就只剩备份、目标目录消失；不做恢复的话：
   * - 下一次 `run()` 的「发现用户删除」会把它当成用户删的 → **打 tombstone，永不复活**；
   * - `.pi-desktop-old-*` / `.pi-desktop-tmp-*` 永久残留，还会被 catalog 扫成技能（已修）。
   *
   * 规则（只在 `run()` 里、拿锁之后、**判定之前**跑）：
   * - `tmp` → 删（那是自己的半成品，从来没对外出现过）；
   * - `old` + 目标缺失 + 名字仍在清单里 → **rename 回去**（用户原来那份完好无损）；
   * - `old` + 目标存在 → 删（新版本已落位，说明只是没来得及清理）；
   * - `old` + 名字已不在清单里 → 删（它是我们自己的旧副本，不能让已下线的技能复活）。
   *
   * 任何一步失败都只跳过这一项：宁可下次启动再试，也绝不删掉「可能还有用」的备份。
   */
  function recoverInterrupted(skillsRoot: string, bundledNames: Set<string>): string[] {
    const restored: string[] = []
    if (!fs.exists(skillsRoot) || !fs.isDirectory(skillsRoot)) return restored
    let entries: FsDirEntry[]
    try {
      entries = fs.list(skillsRoot)
    } catch {
      return restored
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = join(skillsRoot, entry.name)
      if (entry.name.startsWith(STAGING_PREFIX)) {
        try {
          fs.remove(full)
        } catch {
          /* 下次启动再清 */
        }
        continue
      }
      if (!entry.name.startsWith(BACKUP_PREFIX)) continue
      const name = backupTargetName(entry.name)
      const target = name === undefined ? undefined : join(skillsRoot, name)
      if (name === undefined || target === undefined) continue
      if (!bundledNames.has(name) || fs.exists(target)) {
        try {
          fs.remove(full)
        } catch {
          /* 下次启动再清 */
        }
        continue
      }
      try {
        fs.rename(full, target)
        restored.push(name)
      } catch {
        /* 改名失败就留着（那是用户旧内容），下次启动再试 */
      }
    }
    return restored
  }

  /** staging 目录里逐文件校验 sha256 + 文件集合（rename 之前最后一道闸） */
  function verifyDirectory(dir: string, skill: BundledSkill): void {
    const actual = hashDirectory(fs, dir)
    const expected = new Map(skill.files.map((file) => [file.path, file.sha256]))
    if (!sameHashes(actual, expected)) {
      throw new Error('写入校验失败：文件内容与清单不一致（可能是磁盘/杀软改写）')
    }
  }

  function markerFor(skill: BundledSkill, seededAt: string): SeedMarkerFile {
    const files: Record<string, string> = {}
    for (const file of skill.files) files[file.path] = file.sha256
    return {
      seededBy: MARKER_BY,
      name: skill.name,
      version: skill.version,
      bundledVersion: deps.source.bundledVersion,
      files,
      seededAt
    }
  }

  /**
   * 原子落位一个技能目录。
   *
   * ```
   * staging（整目录拷贝）→ 校验 → 写标记 → rename 到目标
   * ```
   * 目标已存在时先 rename 到 `.pi-desktop-old-*`，第二步失败则把 old 改回来（回滚）。
   * 任何异常都只清理**我们自己的** tmp / 部分目标，不碰用户原目录（除非改回原样）。
   */
  function installSkillDir(
    skill: BundledSkill,
    sourceRoot: string,
    skillsRoot: string,
    target: string
  ): void {
    const staging = join(skillsRoot, `${STAGING_PREFIX}${skill.name}-${randomId()}`)
    const backup = join(skillsRoot, `${BACKUP_PREFIX}${skill.name}-${randomId()}`)
    fs.mkdirp(skillsRoot)
    fs.remove(staging)

    try {
      fs.mkdirp(staging)
      for (const file of skill.files) {
        const from = join(sourceRoot, skill.name, file.path.split('/').join(sep))
        const to = join(staging, file.path.split('/').join(sep))
        fs.mkdirp(dirname(to))
        fs.copyFile(from, to)
      }
      verifyDirectory(staging, skill)
      fs.writeText(
        join(staging, SEED_MARKER),
        JSON.stringify(markerFor(skill, now().toISOString()))
      )

      if (fs.exists(target)) {
        // 先把旧目录挪开：Windows 上 rename 到已存在目录必然失败
        moveOrCopy(target, backup)
        try {
          moveOrCopy(staging, target)
          verifyDirectory(target, skill)
        } catch (error) {
          // 回滚：删掉可能写了一半的新目录，再把旧目录改回来
          fs.remove(target)
          try {
            moveOrCopy(backup, target)
          } catch (rollbackError) {
            throw new Error(
              `替换失败且回滚失败（原目录保留在 ${backup}）：${describeError(error)}；回滚：${describeError(rollbackError)}`,
              { cause: rollbackError }
            )
          }
          throw error
        }
        fs.remove(backup)
      } else {
        try {
          moveOrCopy(staging, target)
        } catch (error) {
          // 目标本来不存在：清理半成品，不留一个「看起来像技能」的目录
          fs.remove(target)
          throw error
        }
      }
    } finally {
      // 只清自己的 tmp；backup 只在「回滚失败」时保留（用户的旧内容不能丢），
      // 正常路径上它已经在上面被删掉了。
      fs.remove(staging)
    }
  }

  async function plan(): Promise<SeedPlan> {
    const agentDir = deps.agentDir()
    const skillsRoot = join(agentDir, 'skills')
    const state = await readStateSafe()
    const bucket = bucketOf(state, seedBucketKey(agentDir, platform))
    const manifest = loadManifest()
    return {
      bundledVersion: deps.source.bundledVersion,
      items: manifest.skills.map((skill) => actionFor(skill, skillsRoot, bucket)),
      tombstones: bucket.tombstones.filter((name) =>
        manifest.skills.some((skill) => skill.name === name)
      )
    }
  }

  /**
   * 播种一次（幂等）。
   *
   * `force: true` = 忽略清单内技能的 tombstone 重播（设置页「恢复内置技能」）。
   * `restore: [name]` = 只忽略这几个名字的 tombstone（单个恢复）。
   * **注意**：两者都**不会**覆盖用户改过的技能（A48-6 的硬约束），也不会覆盖
   * 无标记的同名目录（用户自建）——「恢复」不等于「强制覆盖」。
   *
   * 开头会先做一次崩溃窗口恢复（`recoverInterrupted`），且**必须在**「发现用户删除」
   * 之前：否则「旧目录还在备份里、目标缺失」会被误判成用户删除并打上 tombstone。
   */
  async function run(opts: SeedRunOptions = {}): Promise<SeedReport> {
    const agentDir = deps.agentDir()
    const report = emptyReport(agentDir)
    const skillsRoot = join(agentDir, 'skills')

    const jobId = `seed-skills-${now().getTime().toString(36)}-${randomId()}`
    const lock = deps.lock
    if (lock !== undefined && !lock.tryAcquire('onboarding', jobId)) {
      // 与 pi update / pi install 互斥：跳过比「边播种边被改」安全。
      // status:'busy' 是给调用方的明确信号：**没有改动任何文件**，而不是「跑完发现没变化」。
      return {
        ...report,
        status: 'busy',
        message: `有其它维护作业（${lock.holder()?.kind ?? '未知'}）在执行，本次跳过内置技能播种（未改动任何文件）`
      }
    }

    try {
      const manifest = loadManifest()
      const key = seedBucketKey(agentDir, platform)
      const state = await readStateSafe()
      const bucket = bucketOf(state, key)
      const bundledNames = new Set(manifest.skills.map((skill) => skill.name))

      // ⓪ 崩溃窗口恢复：必须在 ① 之前（否则备份里的旧目录会被误判成「用户删除」）
      report.recovered = recoverInterrupted(skillsRoot, bundledNames)

      // ① 发现用户删除：上一轮播过、现在目录不在了 → 打 tombstone（**只看清单内的名字**）
      for (const name of bucket.seeded) {
        if (!bundledNames.has(name)) continue
        if (bucket.tombstones.includes(name)) continue
        if (!fs.exists(join(skillsRoot, name))) bucket.tombstones.push(name)
      }

      // ② tombstone 的**本轮有效集**：force = 全部忽略；restore = 只忽略指定名字。
      //    真正的清理不在这里做，而是由 ④ 依据「本轮谁还是 suppressed」统一写回，
      //    这样「锁被占 / 中途抛错」都不会留下「tombstone 清了但技能没播」的半状态。
      const restoredNames = new Set(opts.restore ?? [])
      const effectiveTombstones =
        opts.force === true
          ? new Set<string>()
          : new Set(bucket.tombstones.filter((name) => !restoredNames.has(name)))

      // ③ 逐个落位：单个失败不影响其它技能（fail-soft）
      for (const skill of manifest.skills) {
        const item = actionFor(skill, skillsRoot, bucket, effectiveTombstones)
        switch (item.action) {
          case 'suppressed':
            report.suppressed.push(skill.name)
            break
          case 'user-owned':
            report.skippedUserOwned.push(skill.name)
            break
          case 'user-modified':
            report.skippedUserModified.push(skill.name)
            break
          case 'noop':
            report.unchanged.push(skill.name)
            break
          case 'seed':
          case 'upgrade':
            try {
              installSkillDir(skill, deps.source.root, skillsRoot, join(skillsRoot, skill.name))
              if (item.action === 'seed') report.seeded.push(skill.name)
              else report.upgraded.push(skill.name)
            } catch (error) {
              report.failed.push({ name: skill.name, reason: describeError(error) })
            }
            break
        }
      }

      // ④ 记录「现在我们播过哪些」：带我们标记且 hash 未变（否则算用户接管）
      const seededNow: string[] = []
      for (const skill of manifest.skills) {
        const target = join(skillsRoot, skill.name)
        if (!fs.exists(target) || !fs.isDirectory(target)) continue
        const marker = readMarker(target)
        if (marker === undefined || marker.name !== skill.name) continue
        try {
          if (sameHashes(hashDirectory(fs, target), new Map(Object.entries(marker.files)))) {
            seededNow.push(skill.name)
          }
        } catch {
          /* 读不出来就不算「我们播过」 */
        }
      }

      const nextState: SeedState = {
        bundledVersion: deps.source.bundledVersion,
        buckets: {
          ...state.buckets,
          [key]: {
            // force 时清掉清单内 tombstone；清单外的（理论上不存在）原样保留
            tombstones: bucket.tombstones
              .filter((name) => !bundledNames.has(name))
              .concat(report.suppressed),
            seeded: seededNow
          }
        }
      }
      const firstFailure = report.failed[0]
      if (firstFailure !== undefined) nextState.lastError = firstFailure.reason
      await writeStateSafe(nextState)

      report.ok = report.failed.length === 0
      if (firstFailure !== undefined) {
        report.message = `${String(report.failed.length)} 个内置技能播种失败（不影响使用）：${firstFailure.reason}`
      }
      return report
    } catch (error) {
      // 任何漏网异常（manifest 缺失 / 只读目录 / 权限）都收敛成报告，绝不抛穿（A48-8）
      return {
        ...report,
        ok: false,
        status: 'error',
        message: `内置技能播种失败（不影响使用）：${describeError(error)}`
      }
    } finally {
      lock?.release(jobId)
    }
  }

  /** 打 tombstone：只接受 manifest 里登记过的技能名（绝不误伤用户自装技能） */
  async function suppress(name: string): Promise<void> {
    if (!SKILL_NAME_RE.test(name)) throw new Error(`技能名不合法：${name}`)
    const manifest = loadManifest()
    if (!manifest.skills.some((skill) => skill.name === name)) {
      throw new Error(`不是内置技能，不能标记删除：${name}`)
    }
    const agentDir = deps.agentDir()
    const key = seedBucketKey(agentDir, platform)
    const state = await readStateSafe()
    const bucket = bucketOf(state, key)
    if (!bucket.tombstones.includes(name)) bucket.tombstones.push(name)
    await writeStateSafe({
      ...state,
      buckets: { ...state.buckets, [key]: bucket }
    })
  }

  /**
   * 恢复单个内置技能（清它的 tombstone 并重播）。
   *
   * 为什么是 `run({ restore: [name] })` 而不是「先写状态清 tombstone、再 `run()`」：
   * 那两步之间任何一步失败（状态写不进去 / 锁被占 / 另一轮 `run()` 的「发现用户删除」
   * 又把名字打回 tombstone —— 上一轮的 `seeded` 里还留着它）都会留下
   * 「tombstone 已清但技能没回来」的半状态。放在同一轮里，清与播一起成功或一起不动。
   */
  async function restore(name: string): Promise<SeedReport> {
    if (!SKILL_NAME_RE.test(name)) throw new Error(`技能名不合法：${name}`)
    const manifest = loadManifest()
    if (!manifest.skills.some((skill) => skill.name === name)) {
      throw new Error(`不是内置技能，不能恢复：${name}`)
    }
    return run({ restore: [name] })
  }

  /**
   * 恢复全部内置技能（设置页「恢复内置技能」）。
   *
   * 等价于 `run({ force: true })`：忽略全部 tombstone 重播，并由 ④ 把本轮不再被压制的
   * 名字从落盘 tombstone 里去掉。**仍然跳过**用户改过 / 自建的同名目录（恢复 ≠ 覆盖）。
   */
  async function restoreAll(): Promise<SeedReport> {
    return run({ force: true })
  }

  return { plan, run, suppress, restore, restoreAll }
}
