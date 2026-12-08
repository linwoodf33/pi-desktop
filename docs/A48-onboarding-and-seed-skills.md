# A48：首次使用引导自装 pi agent + 安装包内置常用全局 skill

> 状态：设计稿（architect 产出，**不含任何 `src/**` 改动**）
> 基线：pi-desktop 0.20.1 · Electron 37.10.3 · `@earendil-works/pi-coding-agent` 1.7.0 · Windows 10/11 x64 优先
> 相关：`docs/A47-embed-pi-agent.md`（内置 pi，**本轮不实施**）、`docs/architecture.md` §3.3 / §5.2 / §5.4 / §10 A11、A31、A32、A34、A37
> 实现方：`intranet-executor`；本文件是唯一允许的写操作。

---

## 0. 结论速览（给实现者）

1. **需求 A 不是「静默全自动安装」**，而是「应用内一键：主进程替用户跑安装命令，全程有日志、可取消、失败可重试」，装完自动复检 → 播种技能 → 进主界面。
2. 三种机器状态分别处理：`ready`（进主界面）/ `missingPi`（`npm i -g`，复用 A34 的作业框架）/ `missingNode`（**私有 Node 解压到 `<userData>/node`**，无 UAC）。
3. 需求 B 走 **`extraResources` 目录级拷贝 + 内容 sha256 清单**，不用 `skill-installer.ts` 的网络单文件安装路径（它只拉 `SKILL.md`，会丢掉 `scripts/`、`references/`、`assets/`、`LICENSE.txt`）。
4. A47 与 A48 **不并行**：A48 为主线；A47 降级为「用户拒绝自装 / 无外网 / 企业托管」场景的**后续备选**，两者共用同一个前置改造（`PiLaunchSpec.env` + 发现顺序 + 维护作业锁），互不推翻。
5. 分四期：S1 作业框架抽取 + 只读状态机 → S2 有 Node 装 pi → S3 内置技能播种 → S4 无 Node 私有运行时。

---

## 1. 需求澄清与边界

### 1.1 需求 A 的准确定义

用户原话：「检查后如果没有 pi-agent 则一键引导用户自装 agent 后再安装。」

拆成三条硬约束：

| 约束           | 结论                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **何时检测**   | 应用启动即检测（现状已有一处启动自检：`src/main/index.ts` 里 `piLocator.locate(config().piCommand)`）。检测**只读**，绝不自动下载执行任何东西。                                                         |
| **一键到哪里** | 「一键」= 用户在引导面板点一次按钮，**主进程**代跑安装命令（用户不用开终端、不用敲命令）。**不是**开机静默安装：静默下载并执行安装器会同时撞上 SmartScreen/AV、企业策略和「未经同意改动机器」三条红线。 |
| **装完怎么办** | 自动 `locate()` 复检 → 播种内置 skill → 状态转 `ready`，主界面解除禁用。失败则停在可重试的 `failed`，并给出手动兜底（展示确切命令 / 官网链接）。                                                        |

明确非目标（本轮）：

- 不实现「静默后台安装 / 开机自动修复」。
- 不接管 pi 的登录、模型配置、会话（仍全部在 `<agentDir>`）。
- 不做 mac/linux 的 Node 供给（代码按平台分支留白，但只验收 win32-x64）。
- 不改 `pi-update` 的对外语义（`pi update` 仍然是更新而不是安装）。
- 不动 A47 的 `vendor/pi` 内置基线。

### 1.2 三种机器状态（必须分别设计）

| 状态                                 | 判定                                                                 | 处理                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **(i) ready**：有 Node 有 pi         | `piLocator.locate()` → `state === 'ok'`                              | 直接进主界面（现状零变化）+ 静默跑一次技能播种（幂等）。**不再探测 Node**。                                   |
| **(ii) missingPi**：有 Node 无 pi    | `locate()` 失败（`missing`），且 `resolveNodeExecutable()` 找到 node | 一键 `npm i -g --ignore-scripts @earendil-works/pi-coding-agent@<pin>`（复用 A34 作业框架），装完 re-locate。 |
| **(iii) missingNode**：无 Node 无 pi | `locate()` 失败，且 `resolveNodeExecutable()` 返回 undefined         | **先供 Node 再供 pi**：私有 Node（推荐，见 §1.3）→ 用私有 Node 的 `npm.cmd` 跑上一条 → re-locate。            |

补充两个边界态（不能漏）：

- **`failed`**：`locate()` 返回 `failed`（pi 存在但 `--version` 或 RPC 探测失败）。**不提供「一键重装」按钮**（可能是版本过旧、扩展炸了、路径写错），只给现有设置页的修复路径 + 「打开日志/诊断」（A25）。避免用安装动作掩盖真实故障。
- **`unknown`**：`locate()` 尚未完成（启动竞态）。UI 显示「检测中」，不弹引导。

### 1.3 无 Node 场景方案对比（主要难点）

四个候选项，按「无管理员 / 可回滚 / 离线可控」三把尺子比：

| 维度                                 | **N1 私有 Node：官方 zip 解到 `<userData>/node`**（推荐）                                                   | N2 官方 Node MSI 静默装（`msiexec /i /qn`）                   | N3 winget                                                               | N4 仅引导用户去官网手动装      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------ |
| 需要 UAC / 管理员                    | **不需要**                                                                                                  | **需要**（官方 MSI 是 per-machine，`ALLUSERS=1`）             | 视清单而定，`--scope user` 对 Node 是否支持**未证实**；不支持则回落 UAC | 不需要（用户自己决定装到哪）   |
| 与 `nsis.perMachine: false` 的一致性 | **一致**（全在 userData，纯用户级）                                                                         | **冲突**（机器级安装 + 每用户应用，卸载不清、多用户互相影响） | 冲突（同上）                                                            | 一致                           |
| 离线可用                             | 可（预置 sha256 + 可换内网镜像）                                                                            | 可                                                            | **不可**（winget 源要走网络 + Store 组件）                              | 可（用户自己带安装包）         |
| 体积                                 | 下载 ≈30 MB（`node-v22.x-win-x64.zip`，含 npm）                                                             | ≈30 MB                                                        | ≈30 MB                                                                  | 0                              |
| 失败回滚                             | **最干净**：删 `<userData>/node` 即回滚，无系统痕迹                                                         | 差：残留 MSI 注册项、`Program Files\nodejs`、系统 PATH        | 差（同 MSI）                                                            | 无                             |
| 卸载残留                             | 我们自己的目录（`deleteAppDataOnUninstall:false` 下保留，提供清理按钮）                                     | 系统级残留                                                    | 系统级残留                                                              | 用户自理                       |
| 关键缺陷                             | 系统 PATH 里没有 node：**只有我们派生的子进程能看到**（对 pi-desktop 够用，对用户在终端里手敲 `pi` 不够用） | 需要管理员口令，内网常被策略禁                                | LTSC/Server 上常不可用；企业策略常禁                                    | 门槛最高（正是要消灭的那一步） |

**推荐 N1**，理由：

1. 唯一做到「零 UAC + 可整体回滚 + 可离线校验」三项同时成立。
2. 与 per-user NSIS、`deleteAppDataOnUninstall:false` 语义自洽（详见 §3.5）。
3. 缺陷（系统 PATH 不可见）可通过「**只对我们派生的 pi 子进程注入 PATH**」补齐 —— pi 内部要 `spawn('node')` / `spawn('npm')`（`RpcClient`、扩展安装、自更新），只要我们 spawn 它时把 `<userData>/node` 放进 `env.PATH` 最前面就全部可用。

**必做的失败处理**：

- 下载：固定 URL + **构建期固化 sha256**（不 TOFU）；`content-length` 上限（≤80 MB）；断流即删临时文件。
- 解压：`%SystemRoot%\System32\tar.exe -xf <zip> -C <tmp>`（Win10 1803+ 的 bsdtar 支持 zip，**不引入新依赖**）；失败回落 `powershell -NoProfile -Command Expand-Archive -LiteralPath ... -DestinationPath ...`。
- 落位：解到 `<userData>/node.tmp-<pid>/`，校验 `node.exe --version` 与 `npm.cmd` 存在，再 `rename` 成 `<userData>/node`（rename 失败 = 目标已存在或跨卷，按 §3.3 的 EXDEV 处理）。
- 卸载/清理：设置页「清理私有 Node 运行时」→ 删 `<userData>/node` + 清 `npm_config_cache`；**不动** `<agentDir>`（用户的技能/配置是资产）。

N2/N3 作为「**用系统级 Node 安装**」的次选入口（明确标注需要管理员），N4 永久保留为兜底按钮（「去官网下载 → 装完点『重新检测』」），因为企业内网经常连 nodejs.org 都不通。

### 1.4 时序：「装完再安装」

````text
[检测] locate() ─┬─ ok ─────────────────────────────► seeding ─► ready ─► 主界面
                 ├─ missing & node? ─► installing(pi) ─► verifying ─► seeding ─► ready
                 └─ missing & !node ─► installing(node) ─► installing(pi) ─► verifying ─► seeding ─► ready
```text

四段各自的失败语义（**必须区分**，否则会把「技能播种失败」错报成「pi 装失败」）：

| 段 | 失败后果 | 降级 |
|---|---|---|
| installing(node) | 无法继续（pi 需要 npm） | `failed`，重试 + N4 手动兜底按钮 |
| installing(pi) | 无法继续 | `failed`，重试 + 展示可复制的手动命令（复用 `extractManualCommand` 风格） |
| verifying | `locate()` 三态：`ok` → 继续；`failed` → 停 `failed` 并给诊断；`missing` → **仍报 failed**（装完还找不到 = 路径/权限问题，重复装无用） | 提供「我有自己装的 pi，选择路径」跳转（现有设置项 `piCommand`） |
| seeding | **绝不阻断使用**：状态仍 `ready`，只带一条 `seedWarning` | 「稍后重试」按钮 + 下次启动自动重试 |

**可重入**：用户在同一次会话里重复点「安装」→ 单飞锁直接返回 busy（不是排队）。取消后再点 → 允许（`installing` 期间收到 `cancel` → 杀进程树 → 回到 `missingPi/missingNode`，并提示「安装可能不完整，建议重跑」）。

### 1.5 需求 B 的边界

- **只播全局**：目标 `<agentDir>/skills/<name>/`（`agentDir = env.PI_CODING_AGENT_DIR ?? ~/.pi/agent`，与 `skill-catalog.ts` 完全一致）。**不碰**项目级 `.pi/skills`、`.agents/skills`。
- **固定清单 + 随桌面端版本更新**：清单在构建期生成（`resources/skills/manifest.json`，含 `name/version/files[].sha256`），随桌面端发版更新；运行时不做「在线拉取最新技能」。
- **允许用户删除，且删除后不再自动恢复**：需要 **sticky 删除标记（tombstone）**。这是本需求最容易做错的一点 —— 没有 tombstone 的话用户删掉不想要的技能，下次启动又被塞回来，等于应用在和用户对抗。
- **不覆盖用户已有/改过的技能**（§3.3）。
- **初始清单（方案 A 定稿，准入见 §3.3(a) 与 §3.4）**：只收可自由分发的提示词型技能，数量以「能验证链路」为准。

#### 方案 A 定稿（用户已拍板）

> 内置清单**只放可自由分发的提示词型技能**；`docx` / `xlsx` / `pptx` 这类走「检测到已装则复用、未装则引导」，**绝不随包分发、绝不复制**。本节只写执行口径，不再论证可行性。

**三道准入硬门槛（缺一不可）**：

1. **许可证允许再分发**：MIT / Apache-2.0 / CC0 / 自研；
2. **不依赖外部运行时**：不需要用户侧全局安装 python 包 / node 全局包；
3. **体积与文件数在 §3.3(a) 的限额内**（总体积 ≤ 4 MB、单技能 ≤ 1.5 MB、≤ 200 文件/技能）。

**禁止内置（点名）**：`docx`、`xlsx`、`pptx`。

依据（实测，`~/.pi/agent/skills/{docx,xlsx,pptx}/LICENSE.txt`）：三者均为 Anthropic 专有许可，`© 2025 Anthropic, PBC. All rights reserved.`，原文禁止条款包括：

- "Extract these materials from the Services or retain copies of these materials outside the Services"
- "Distribute, sublicense, or transfer these materials to any third party"
- "Create derivative works based on these materials"

→ **既不能随安装包分发，也不能复制到用户目录**（复制到 `<agentDir>` 同样构成「retain copies outside the Services」）。这条不靠人记住，由 §3.3(a) 的构建期强制校验兜住。

**这是永久约束，不是「本轮先不做」**：后续扩清单只能沿三道门槛加技能；docx/xlsx/pptx 的正确形态是 §3.4 的「复用与引导」。

---

## 2. 数据流与状态机

### 2.1 状态机

```text
                 ┌──────────────────────── app 启动 ────────────────────────┐
                 ▼                                                          │
            ┌─────────┐  locate() 完成                                       │
            │ unknown │──────────────┬──────────────┬─────────────┬─────────┘
            └─────────┘              │              │             │
                              ok ────┘   missing    │   failed    │
                                 │      & node      │  （不装）    │
                                 │        │         │             │
                                 │        ▼         ▼             ▼
                                 │   ┌────────┐  ┌───────────┐ ┌────────┐
                                 │   │missingPi│  │missingNode│ │ failed │
                                 │   └────┬───┘  └─────┬─────┘ └────────┘
                                 │        │  start()   │ start()
                                 │        ▼            ▼
                                 │   ┌──────────────────────┐
                                 │   │ installing           │  ← 单飞锁 + 可 cancel
                                 │   │ sub: node → pi       │
                                 │   └──────────┬───────────┘
                                 │              │ exit 0
                                 │              ▼
                                 │   ┌──────────────────────┐
                                 │   │ verifying            │  locate() 复检
                                 │   └──────────┬───────────┘
                                 │       ok     │      failed/missing → failed(可重试/跳设置)
                                 └──────────────┼───────────┐
                                                ▼           │
                                          ┌──────────┐      │
                                          │ seeding  │──────┤ 失败不阻断
                                          └────┬─────┘      │
                                               ▼            ▼
                                          ┌──────────────────────┐
                                          │ ready（可带 seedWarning）│
                                          └──────────────────────┘
```text

- 状态**不落盘为「当前态」**（可从机器事实重算），只落盘「一次性事实」：`dismissedAt`、`installedByUs`、私有 Node 目录、播种 tombstone（§3.3）。这样「用户手工装好 pi 后重启应用」不会因为我们记着 `missingPi` 而卡住。
- 状态机是**纯函数 + 注入副作用**：`next(state, event, facts)` 可在 Vitest 里穷举。

### 2.2 IPC 事件（进度 / 日志 / 取消）

沿用 A34/A37 的形态（`contracts/packages.ts:86` 明确说「与 A34 更新事件同构，便于复用日志组件」）：

```ts
// evt:onboarding
type OnboardingEvent =
  | { jobId: string; phase: 'started'; step: 'node' | 'pi'; message: string }
  | { jobId: string; phase: 'log'; line: string }                       // 已 ANSI 清洗 + 脱敏
  | { jobId: string; phase: 'progress'; step: 'node' | 'pi'; receivedBytes: number; totalBytes?: number }
  | { jobId: string; phase: 'step-done'; step: 'node' | 'pi'; message: string }
  | { jobId: string; phase: 'done'; message: string }
  | { jobId: string; phase: 'failed'; message: string }
  | { jobId: string; phase: 'canceled'; message: string }
```text

复用点：`stripAnsi` / `redactLine` / `truncateText` / 行切流 buffer / `tailBuffer`（全部来自 `pi-update.ts`，S1 抽成公共模块后两边共用，**不复制**）。

### 2.3 并发与可重入

现状已有两处互斥，A48 必须接进同一条链：

| 现状 | 位置 | A48 后 |
|---|---|---|
| `piUpdate.isRunning()` gate 住 `session:create/resume` | `handlers.ts:382` `assertNotUpdating()` | 语义升级为 **`assertNoMaintenance()`**：`piUpdate.isRunning() || pkgInstaller.isRunning() || onboarding.isRunning()` |
| `pkgInstaller` 用 `isUpdating: () => piUpdate.isRunning()` 拒绝并发 | `index.ts` 装配处 | 换成一个共享的 `maintenanceLock`（唯一真源），三方都问它 |

设计：新增 `src/main/services/maintenance-lock.ts`

```ts
export type MaintenanceKind = 'pi-update' | 'pkg-install' | 'onboarding'

export interface MaintenanceLock {
  tryAcquire(kind: MaintenanceKind, jobId: string): boolean
  release(jobId: string): void
  holder(): { kind: MaintenanceKind; jobId: string } | undefined
  isBusy(): boolean
}
```text

- 语义：**不排队**（与 pi-update 的 `busy` 一致，排队只会让用户点两下就装两遍）。
- 所有「会替换/新增可执行文件或全局技能目录」的作业都必须先拿锁（技能播种也拿，避免边播种边被 `pi install` 改同名目录）。
- 锁在进程内（单实例锁 `requestSingleInstanceLock` 已保证只有一个主进程，见 `index.ts` 末尾）。

---

## 3. 模块 / 接口划分

### 3.1 新增模块

```text
src/main/services/
  maintenance-lock.ts     # 三种作业的互斥真源（S1）
  job-runner.ts           # 从 pi-update 抽出的「spawn + 流式日志 + 超时 + 取消 + 杀进程树」（S1）
  node-provisioner.ts     # 探测/下载/校验/解压私有 Node（S4）
  onboarding.ts           # 状态机 + 编排（S1 只读态，S2/S4 接安装）
  skill-seeder.ts         # 内置技能播种（S3）
src/shared/contracts/
  onboarding.ts           # zod schema：OnboardingStateView / 事件 / 输入
src/renderer/
  features/onboarding/OnboardingPanel.tsx
  stores/onboardingStore.ts
resources/
  onboarding.json         # 构建期生成的版本清单（pin 的 Node / pi 版本 + sha256）
  skills/**               # 内置技能（已提交进仓库，构建期只做校验与清单生成）
scripts/
  build-skill-bundle.mjs  # 校验 + 生成 resources/skills/manifest.json + 体积/许可断言
```text

#### `job-runner.ts`（S1，纯抽取，零行为变化）

```ts
export interface JobSpec {
  command: string
  args: readonly string[]
  prefixArgs?: readonly string[]
  env?: NodeJS.ProcessEnv          // 关键：私有 Node 场景注入 PATH
  windowsHide?: boolean
  cwd?: string
}

export interface JobOptions {
  jobId: string
  emit: (event: JobEvent) => void   // 只有 log / progress
  timeoutMs: number                 // 默认 10 min，与 APPLY_TIMEOUT_MS 同值
  cancelGraceMs?: number            // 默认 2s
  onStdoutChunk?: (chunk: string) => void   // 供下载进度等定制解析
  now?: () => number
  spawnImpl?: typeof spawn          // 单测注入
}

export interface JobHandle {
  readonly pid: number | undefined
  result(): Promise<{ code: number | null; tailBuffer: string; canceled: boolean; timedOut: boolean }>
  cancel(): void                    // 幂等
  isDone(): boolean
}

export function runJob(spec: JobSpec, options: JobOptions): JobHandle
```text

- 被 `pi-update`（`pi update`）、`pi-package-installer`（`pi install`）、`onboarding`（`npm i -g` / 私有 `npm.cmd`）三处复用。
- **验收**：A34/A37 的现有单测与集成测试全绿且**断言不变**（这是「抽取」不是「重构功能」的唯一可信证据）。

#### `onboarding.ts`

```ts
export interface OnboardingDeps {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  /** 机器事实（全部注入，单测零 I/O） */
  probeNode: () => Promise<{ path: string; version: string } | undefined>
  locatePi: () => Promise<PiSelfCheckStatus>            // 复用 piLocator.locate
  launchPi: () => PiLaunchSpec | undefined
  /** 状态落盘（默认 <userData>/onboarding.json） */
  readState: () => Promise<OnboardingStateFile | undefined>
  writeState: (next: OnboardingStateFile) => Promise<void>
  /** 作业 */
  runNodeProvision: (opts: JobOptions) => Promise<NodeProvisionResult>
  runPiInstall: (opts: JobOptions & { nodeDir?: string }) => Promise<PiInstallResult>
  seedSkills: (opts: { agentDir: string; dryRun: boolean }) => Promise<SeedReport>
  agentDir: () => string
  lock: MaintenanceLock
  emit: (event: OnboardingEvent) => void
  now?: () => Date
}

export interface OnboardingService {
  /** 只读：现算，不写盘、不 spawn */
  state(): Promise<OnboardingStateView>
  /** 一键安装；单飞；返回终态视图 */
  start(input: { kind: 'auto' | 'pi' | 'node'; allowSystemNode?: boolean }): Promise<OnboardingRunResult>
  cancel(): void
  isRunning(): boolean
  activeJobId(): string | undefined
  /** 「以后再说」：只记 dismissedAt，不改机器 */
  dismiss(): Promise<void>
  /** 装载后手动重试播种（不阻断使用） */
  reseed(): Promise<SeedReport>
}
```text

`OnboardingStateView`（IPC 出参，zod）：

```ts
{
  state: 'unknown' | 'checking' | 'ready' | 'missingNode' | 'missingPi' | 'installing' | 'verifying' | 'seeding' | 'failed',
  node: { found: boolean; version?: string; path?: string; source?: 'path' | 'private' },
  pi: PiSelfCheckStatus,                            // 直接复用现有 schema
  skills: {
    bundledVersion?: string,
    seeded: number, updated: number, skippedByConflict: number, suppressed: number,
    conflictNames: string[],                        // 用户改过 / 用户自建的同名技能
    lastError?: string
  },
  canAutoInstall: boolean,
  canInstallNode: boolean,                          // false 时 UI 只给 N4 手动引导
  dismissed: boolean,
  jobId?: string
}
```text

#### `node-provisioner.ts`（S4）

```ts
export interface NodeProvisionDeps {
  targetDir: string                 // <userData>/node
  pinned: { version: string; url: string; sha256: string; sizeBytes: number }
  download: (url: string, dest: string, onProgress: (r: number, t?: number) => void) => Promise<void>
  sha256File: (path: string) => Promise<string>
  extract: (zip: string, dest: string) => Promise<void>   // tar.exe → Expand-Archive 回落
  runCapture: (exe: string, args: string[]) => Promise<CaptureResult>
  env: NodeJS.ProcessEnv
}

export interface NodeProvisionResult {
  ok: boolean
  nodeDir?: string
  nodeExe?: string
  npmCmd?: string
  message: string
}

export function createNodeProvisioner(deps: NodeProvisionDeps): {
  installed(): Promise<{ nodeExe: string; npmCmd: string } | undefined>
  install(opts: JobOptions): Promise<NodeProvisionResult>
  uninstall(): Promise<{ ok: boolean; message: string }>
}
```text

#### `skill-seeder.ts`（S3）

```ts
export interface SeedSource {
  /** 打包后 = process.resourcesPath/skills；开发态 = <appPath>/resources/skills */
  root: string
  manifestPath: string
  bundledVersion: string
}

export interface SkillSeederDeps {
  source: SeedSource
  agentDir: () => string
  readState: () => Promise<SeedState | undefined>
  writeState: (next: SeedState) => Promise<void>
  fs?: FsLike                     // 单测用内存 fs
  now?: () => Date
}

export interface SeedReport {
  ok: boolean
  seeded: string[]
  upgraded: string[]
  skippedUserModified: string[]
  skippedUserOwned: string[]      // 用户自建同名（无我们的标记）
  suppressed: string[]            // 有 tombstone
  failed: { name: string; reason: string }[]
  agentDir: string
  message?: string
}

export function createSkillSeeder(deps: SkillSeederDeps): {
  plan(): Promise<SeedPlan>        // 只读：算差异，不落盘（设置页预览用）
  run(opts?: { force?: boolean }): Promise<SeedReport>
  suppress(name: string): Promise<void>      // 用户删掉后打 tombstone
  restore(name: string): Promise<SeedReport> // 设置页「恢复内置技能」
}
```text

### 3.2 对现有文件的改动面

| 文件 | 改动 | 期 |
|---|---|---|
| `src/main/services/pi-locator.ts` | ① `resolveNodeExecutable` 已导出，直接复用（无需改）；② 新增 `extraCandidatePaths?: string[]`（注入 `<userData>/node/pi.cmd` 与 `npm prefix -g` 结果），用于私有 Node 装出来的 pi；③ `buildLaunchSpec` 透传 `env` | S2 / S4 |
| `src/main/transport/types.ts` | `PiLaunchSpec` 增加 **`env?: Record<string, string>`**（私有 Node 的 PATH 注入）——与 A47 §5 的前置改造同一条，**两方案共用** | S2 |
| `src/main/transport/local-connection.ts` | spawn pi 时合并 `spec.env`（**不得**写进主进程 `process.env`） | S4 |
| `src/main/services/pi-update.ts` | 把 spawn/流/超时/取消/杀树逻辑搬到 `job-runner.ts`，自身只保留「检查 + 判定 + 复验」；`isRunning()` 改为问 `maintenanceLock` | S1 |
| `src/main/services/pi-package-installer.ts` | 同上接 `maintenanceLock`（`isUpdating` 改掉） | S1 |
| `src/main/services/skill-catalog.ts` | `SkillSummary` 增**可选** `origin?: 'bundled' \| 'user'`（读技能目录里的 `.pi-desktop-seed.json`），仅用于 UI 标注「内置」+ 区分「用户已修改」；**不参与 pi 的加载** | S3 |
| `src/main/ipc/handlers.ts` | 新通道 + `assertNotUpdating()` → `assertNoMaintenance()` + 注入 `onboarding` / `skillSeeder` | S2 / S3 |
| `src/shared/ipc-channels.ts` | `onboardingState / onboardingStart / onboardingCancel / onboardingDismiss`、`onboardingReseed`（+ 可选 `skillsSeedPlan`）+ `evt:onboarding`（S1 已落地通道与 preload/api 暴露，handler 留 S2） | S2 |
| `src/shared/contracts/types.ts` | `bootStateSchema` 增**可选** `onboarding?: OnboardingStateView`（可选 → 旧测试装配点不必改） | S2 |
| `src/main/index.ts` | 装配 + 启动后跑一次 seeding（`void seeder.run()`，fail-soft） | S3 |
| `electron-builder.yml` | `extraResources`（见 §3.3） | S3 |
| `src/renderer/features/chat/Conversation.tsx` | 空态引导第 1 步的「定位 pi」按钮旁加「一键安装 pi」（`missing*` 时替换为引导面板入口） | S2 |
| `src/renderer/features/settings/SettingsPanel.tsx` | pi 自检区域加安装入口 + 技能播种状态 / 「恢复内置技能」；「内置技能」旁新增「可选技能」区块（§3.4：只读展示 + 引导链接，无下载/安装按钮） | S3 |

### 3.3 打包与播种的关键细节

#### (a) 目录结构与 `extraResources`

```yaml
# electron-builder.yml
extraResources:
  - from: resources/skills
    to: skills              # → <install>/resources/skills
  - from: resources/onboarding.json
    to: onboarding.json
```text

**为什么不用 `files`（进 asar）**：技能目录里会出现 `scripts/*.py`、`scripts/*.sh`、`assets/*`，将来还可能出现 `.exe`/`.node`。asar 内的文件**不可执行**，且必须 `asarUnpack` 才能跑；`extraResources` 直接给一个普通只读目录，pi 拿到的是真实路径（pi 会把「技能所在路径」告诉模型，模型要能 `read` 和 `bash` 它），一步到位、无 asar 语义坑。

运行时定位：

```ts
const seedRoot = app.isPackaged
  ? join(process.resourcesPath, 'skills')
  : join(app.getAppPath(), 'resources', 'skills')
```text

**构建期断言（必须有）**：`scripts/build-skill-bundle.mjs` 在 `package` / `package:dist` 前跑，检查
1. 每个技能目录都有 `SKILL.md`，frontmatter 的 `name` 与目录名一致（可移植性）；
2. 生成 `manifest.json`（每文件 sha256 + 每技能 `version` + 总大小）；
3. 总体积 ≤ 4 MB、单技能 ≤ 1.5 MB、文件数 ≤ 200/技能（本机 `docx` 那种 40+ 个 XSD 的不要）；
4. 不含 `.exe` / `.node` / `.dll` / `*.pyc`（**禁止**把二进制造型塞进「技能」）；
5. 第三方技能必须有 `LICENSE.txt`，并在 `resources/skills/NOTICE.md` 登记来源与许可；
6. **许可证黑名单扫描（硬红线）**：任何技能目录的 `LICENSE.txt` 文本**不区分大小写**命中 `Anthropic` / `All rights reserved` / `may not.*distribute` 任一即 **exit 1**。作用是把「将来有人手工把 docx 之类塞进 `resources/skills`」直接挡在构建期——这道断言与人的记性无关，只与目录内容有关；
7. **`resources/skills/NOTICE.md` 是构建必要产物**：清单里每个第三方技能必须在 NOTICE 中有且仅有一条「名称 + 上游来源 + 许可类型 + 版权行」声明，**缺任意一条即 fail the build**（不是 warning）。NOTICE 由脚本按目录内容校验，不接受手写豁免。

**初始清单（方案 A 定稿，准入见 §1.5 / §3.4）**：只收「可自由分发的提示词型」技能（写作 / 审阅 / 结构化提取 / 表格设计 / 文档格式转换说明），数量以「能验证链路」为准。两类**绝不入包**：

- 依赖全局运行时包的（含 `scripts/*.py` 且需要 `python-docx`、`pandas`、`playwright` 的；本机 `docx`/`xlsx`/`pptx`/`webapp-testing`/`paddleocr-*` 全属此类）——装完即「有」，一用就报缺依赖，比不装更糟；
- 许可证不允许再分发的（`docx`/`xlsx`/`pptx` 命中 Anthropic 专有许可，见 §3.4 与上面第 6/7 条）——这是法律风险，不是工程质量问题。

#### (b) 播种算法（冲突 / 升级 / 删除）

目标：`<agentDir>/skills/<name>/`。每个由我们播种的技能目录里放一个标记文件：

```json
// <agentDir>/skills/<name>/.pi-desktop-seed.json
{ "seededBy": "pi-desktop", "name": "foo", "version": "1.0.0",
  "bundledVersion": "0.21.0", "files": { "SKILL.md": "sha256:…", "references/a.md": "sha256:…" },
  "seededAt": "2026-12-08T07:00:00.000Z" }
```text

判定矩阵（**这是本需求的核心正确性**）：

| 目标目录 | 标记 | 内容 hash | 动作 |
|---|---|---|---|
| 不存在 | — | — | **播种**（staging → rename） |
| 存在 | 有（我们的） | 全部与标记里的 sha256 一致（= 没被改） | 内置 `version` 更高 → **原子替换为新版**；相同 → 无操作（幂等） |
| 存在 | 有（我们的） | 有文件 hash 不一致（= 用户改过） | **跳过 + 记 `skippedUserModified`**，UI 提示「`foo` 被你改过，未更新」 |
| 存在 | 无 | — | **跳过**（用户自建同名技能，绝不碰） |
| 不存在，但**有 tombstone** | — | — | **跳过**（用户在上一版删掉了，尊重删除） |

Tombstone 的产生：播种结束时对比「上一版标记记录里存在、现在目录已不存在」的技能 → 写 tombstone。范围限定为**我们播种过的技能名**，不误判用户自己的技能。存储：`SeedState.tombstones[agentDirKey] = string[]`。设置页提供「恢复内置技能」，对单个或全部清 tombstone 并重播。

原子性与失败清理：

```text
<agentDir>/skills/.pi-desktop-tmp-<name>-<rand>/   ← 先整目录拷进来
  → 校验（文件数 + 每个 sha256）
  → 写 .pi-desktop-seed.json
  → rename(tmp, <agentDir>/skills/<name>)           ← 目录 rename：Windows 上目标已存在会失败
```text

- 目标已存在且需替换时：先 `rename(<name>, .pi-desktop-old-<rand>)` → `rename(tmp, <name>)` → 删 old；第二步失败则把 old 改回来（**回滚**），并记 `failed`。
- `rename` 返回 `EXDEV`（用户把 `PI_CODING_AGENT_DIR` 指到另一个盘/网络盘）→ 退化为「备份到 `.pi-desktop-old-*` 后直接复制到目标目录」，明确放弃原子性。
- 任何异常：删自己的 tmp 目录，**不动**目标目录。

#### (c) 播种时机

1. **应用启动后**（`app.whenReady` 之后）：`void seeder.run()`，失败只 log + 视图里带 `lastError`。
2. **onboarding 装完 pi 之后**（`verifying` → `seeding`）显式 await，因为此时 UI 正在等「装好可用」。
3. **桌面端升级后首次启动**：`SeedState.bundledVersion !== app.getVersion()` → 跑一次（幂等，被改过的会被跳过）。

#### (d) 卸载语义

`nsis.deleteAppDataOnUninstall: false`（用户资产保留）。因此：

- **不删除** `<agentDir>/skills/<name>`（那是用户配置目录里的资产，且 pi 可能不是我们装的）。
- **不删除** `<userData>/node`（同上）—— 但设置页给「清理私有 Node 运行时」按钮，并在卸载报告中写明「如需彻底清理：删除 `%APPDATA%\pi-desktop` 与 `%USERPROFILE%\.pi\agent\skills\<内置技能名>`」。
- 一致性的唯一要求：**卸载绝不跑任何清理脚本**（NSIS 自定义脚本很容易误删用户改过的技能）。这条要在 §4 的 E2E 里有断言。

### 3.4 第三方技能的复用与引导（不复制）

> 适用对象：`docx` / `xlsx` / `pptx` 这类「功能确实有用、但许可证不允许我们分发」的技能。一句话语义：**只检测、只展示、只引导；绝不复制、绝不分发、绝不代跑安装。**

**为什么不能靠「播种」解决**（三条实测事实，作为设计依据，不再复核）：

| # | 事实 | 出处 | 后果 |
|---|---|---|---|
| F1 | 目录内 `LICENSE.txt` 是 Anthropic 专有许可（`© 2025 Anthropic, PBC. All rights reserved.`），禁止留存副本、禁止分发给第三方、禁止制作衍生作品 | `~/.pi/agent/skills/{docx,xlsx,pptx}/LICENSE.txt` | 随包分发 = 侵权；**复制到用户目录 = 同样越界**。故「播种到 `agentDir`」对这三者直接关闭 |
| F2 | pi 的 skill 规范**没有依赖声明能力**：frontmatter 只解析 `name` / `description` / `disable-model-invocation`，无 `dependencies` / `requires` 字段 | `dist/core/skills.js:220-262` | 无法在清单里声明「需 `pip install Pillow`」，也无法在加载前校验依赖 |
| F3 | 依赖只以**命令式自然语言**写在 SKILL.md 正文里 | `docx/SKILL.md:58` → `Install: npm install -g docx`（主路径是 **JavaScript 的 `docx` npm 包**，`scripts/office/` 里的 python 只是辅助）；`pptx/SKILL.md:228-230` → `pip install "markitdown[pptx]"` / `pip install Pillow` / `npm install -g pptxgenjs` | 模型读到「Install: …」会**自主尝试执行安装命令**，可能在用户不知情时污染其全局 Python/Node 环境（见 §5 R13） |

**四条处理语义（必须逐条对应，不得合并化简）**：

1. **发现：只读扫描，绝不写入。** 复用 `skill-catalog` 现有的 `<agentDir>/skills/**` 扫描即可（用户自己装的 `docx` 就在那里），新增的 `origin` 标注只用于展示。**任何情况下都不在 `<agentDir>` 下为可选技能创建目录、写标记文件或改写其内容。**
2. **展示：设置页给「检测到已安装 / 未安装」+ 引导入口，不给一键下载。** 「内置技能」区块旁新增「可选技能」区块：已安装 → 显示「已安装（来自你本机的 pi 技能）」并可跳详情；未安装 → 给官方来源链接 + 手动安装说明（可复制的完整命令 + 「这会修改你的全局环境」提示）。**应用内不提供下载/安装按钮**——一旦由我们下载，我们就成了再分发者。
3. **tombstone 只作用于我们播种过的技能。** 用户删掉我们播种的 `foo` → 打 tombstone；用户从未安装或自己删掉 `docx` → **绝不打 tombstone**，也不因其「不在清单里」而报异常。反向亦然：`restore()` 只恢复 `manifest.json` 中列出的技能，不能顺手把可选技能加进来。
4. **绝不覆盖、绝不删除用户自己装的同名技能，也绝不代替用户装依赖。** `plan()` 命中「目标名已存在且无 `.pi-desktop-seed.json`」→ 记 `skippedUserOwned`（沿用 §3.3(b) 判定矩阵）；可选技能区块此时只显示「已安装」，不显示「更新 / 修复 / 重装」。依赖安装始终由用户执行，UI 只给命令文本与来源链接。

---

## 4. 测试矩阵 / 验收标准

命名沿用项目风格：单元 `U48-*`、集成 `I48-*`、E2E `E48-*`，验收 `A48-*`。
新增测试环境变量（仅测试用）：`PI_DESKTOP_ONBOARDING_NODE_URL`、`PI_DESKTOP_ONBOARDING_PI_PACKAGE`、`PI_DESKTOP_SEED_ROOT`。真实网络/真实 npm 一律用既有 `PI_DESKTOP_REAL_PI=1` 门控。

### 4.1 单元（`tests/unit/onboarding.test.ts` / `seed-skills.test.ts` / `node-provisioner.test.ts` / `maintenance-lock.test.ts`）

| ID | 场景 | 断言 |
|---|---|---|
| U48-1 | 状态机穷举：6 个态 × 6 个事件 | 非法转移保持原态；`failed` 不出现「自动重装」 |
| U48-2 | (i) 有 node 有 pi | `state==='ready'`，`canAutoInstall===false`，**零 spawn** |
| U48-3 | (ii) 有 node 无 pi | `missingPi`；`start()` 只 spawn 一次 `npm.cmd`，argv 含 `i -g --ignore-scripts` 与 pin 版本，**argv 为数组**（不拼串） |
| U48-4 | (iii) 无 node 无 pi | `missingNode`；`start()` 先 node 后 pi（顺序断言），pi 那步的 `env.PATH` 最前面是私有 node 目录 |
| U48-5 | 单飞 | 并发两次 `start()` → 第二次 busy，spawn 计数仍为 1 |
| U48-6 | 取消 | `cancel()` → 进程树被杀（注入的 `killTree` 被调）、状态回 `missingPi`、message 含「可能不完整」 |
| U48-7 | 安装超时 | 注入时钟推进 > 10 min → `failed` + 进程被杀 |
| U48-8 | 网络失败 | 下载 404 / 半途断流 → `failed`，临时文件被删，**目标目录未被创建** |
| U48-9 | sha256 不匹配 | 校验失败 → 拒绝解压、`nodeDir` 不存在、错误信息含「校验失败」 |
| U48-10 | 日志清洗 | `npm` 输出含 ANSI / `token=xxx` → 推送前已 `stripAnsi` + `[redacted]` |
| U48-11 | 播种：全空 | 全部播种，标记文件存在且 sha256 与清单一致 |
| U48-12 | 播种幂等 | 连跑 2 次 → 第二次全为「无操作」，`mtime` 不变 |
| U48-13 | 播种：用户改过 | 手工改 `SKILL.md` → 升级版时跳过，`skippedUserModified` 含该名，磁盘内容仍是用户版本 |
| U48-14 | 播种：用户自建同名（无标记） | 跳过，目录未被触碰（逐文件 sha256 不变） |
| U48-15 | 播种：tombstone | 删除目录 + 有 tombstone → 不再播种；`restore(name)` 后恢复 |
| U48-16 | 播种：升级 | 内置 version 升高、用户未改 → 原子替换，旧文件消失，标记 version 更新 |
| U48-17 | 播种：写入中断 | 注入 rename 失败 → 回滚到旧目录，无 `.pi-desktop-tmp-*` 残留 |
| U48-18 | `PI_CODING_AGENT_DIR` 覆盖 | 播种目标改为该目录；状态按归一化路径分桶，不串桶 |
| U48-19 | 构建脚本 | `build-skill-bundle.mjs` 对「无 LICENSE 的第三方技能 / 超体积 / 夹带 `.exe` / name 与目录名不符」四种坏输入 exit 1 |
| U48-20 | 维护锁 | 三方两两组合：任一持有 → 其他 `tryAcquire` 返回 false；release 后可获取 |

### 4.2 集成（真实 `electron.exe`，`tests/integration/onboarding-chain.test.ts`）

| ID | 场景 |
|---|---|
| I48-1 | 用假 `npm.cmd`（fixture 脚本，写完 `<prefix>/pi.cmd` 即退出 0）+ 假 HOME → 走完 `missingPi → installing → verifying → seeding → ready`，且**播种产物真的落在假 HOME 的 `.pi/agent/skills`** |
| I48-2 | `missingPi` 但假 npm 退出 1 → `failed`，`evt:onboarding` 出现 `phase:'log'` 行且不含 ANSI/密钥 |
| I48-3 | 无 Node 路径：假下载服务器给一个自制 zip（含 `node.exe`+`npm.cmd` 桩）→ 解压、校验、`PATH` 注入生效（assert 子进程 `cmd /c where node` 命中私有目录） |
| I48-4 | 安装期间 `session:create` → busy 错误码（新建 `MAINTENANCE_BUSY` 或复用 `PI_UPDATE_BUSY`，二选一并写进契约） |
| I48-5 | 安装期间退出应用 → `before-quit` 走现有「作业进行中」确认分支（**复用 A34 的弹窗逻辑**，不新写） |
| I48-6 | 已存在用户自建同名技能 → 启动播种不覆盖，`skills:list` 该项 `origin==='user'` |

### 4.3 E2E（Playwright + 打包产物 `release/win-unpacked`）

| ID | 场景 |
|---|---|
| E48-1 | 打包产物 + 空 HOME → 首屏出现引导面板（不是「新建任务」死路），点「一键安装」→ 进度日志滚动 → 状态变「已就绪」→ 能新建任务（用假 pi 桩） |
| E48-2 | 引导面板「以后再说」→ 本次会话不再弹；重启后仍能手动打开（`dismissed` 持久化生效但不挡路） |
| E48-3 | 安装中点「取消」→ 面板回可重试态，按钮恢复可点 |
| E48-4 | 预置一个改过的技能到假 HOME → 装完后面板/设置页显示「内置 N 个，跳过 M 个（你改过）」 |
| E48-5 | 卸载后（NSIS 静默卸载）→ `<userData>` 与 `<agentDir>/skills` **都还在**（`deleteAppDataOnUninstall:false` 语义） |

### 4.4 验收标准

| ID | 通过条件（可验证） |
|---|---|
| **A48-1** | 干净目录 + 空 HOME 启动：**不产生任何网络请求**、不写 `<agentDir>`（除播种）、面板显示 `missingNode` 与两个按钮（一键安装 / 手动） |
| **A48-2** | (ii) 路径下点一次按钮，`npm i -g --ignore-scripts @earendil-works/pi-coding-agent@<pin>` 成功执行，全程日志可见、可取消；装完 `piLocator.locate()` 返回 `ok` 且版本可读 |
| **A48-3** | (iii) 路径下点一次按钮，在**不出现 UAC 提示**的前提下可用；`<userData>/node/node.exe --version` 与 `<userData>/node/npm.cmd --version` 均可执行 |
| **A48-4** | 装出来的 pi 能被 A34 的 `pi:updateCheck` 识别（`currentVersion` 非空）；`pi update` 不被我们破坏 |
| **A48-5** | 播种后 `<agentDir>/skills/<name>/` 完整（含 `scripts/`、`references/`、`assets/`、`LICENSE.txt`），`skills:list` 能列出且 `origin==='bundled'` |
| **A48-6** | 用户改过的技能在下次发版后**内容逐字节不变**，且 UI 明确告知「未更新」 |
| **A48-7** | 用户删掉的内置技能**不会**在重启/升级后复活；设置页「恢复内置技能」可手动恢复 |
| **A48-8** | 播种失败（如 `PI_CODING_AGENT_DIR` 指向只读目录）**不阻断**会话创建与对话，只显示一条可关闭的提示 |
| **A48-9** | 重复启动 10 次：技能目录无变化（`mtime` 不变）、无 tmp 残留、无重复日志刷屏 |
| **A48-10** | 并发：连点按钮 5 次 → 只跑 1 个作业，其余立即 busy；取消再点可正常重跑 |
| **A48-11** | `npm run package` / `package:dist` 在 `build-skill-bundle.mjs` 断言失败时**中止构建**（不能产出夹带超大/无许可技能的安装包） |
| **A48-12** | A34 / A37 / A43 无回归：`npm run test:unit`、`test:integration`、`test:e2e` 全绿 |

---

## 5. 风险与必须实测定论的点

> 每条都写成「怎么测 → 影响什么」，实现者不能凭直觉跳过。

| # | 风险 / 未知 | 实测方法 | 影响 |
|---|---|---|---|
| **R1** | **Node MSI 的权限模型**：官方 MSI 是 per-machine（`ALLUSERS=1`），静默 `/qn` 仍需 UAC；是否支持 `ALLUSERS=2 MSIINSTALLPERUSER=1` 未证实 | 干净 VM 跑 `msiexec /i node.msi /qn ALLUSERS=2 MSIINSTALLPERUSER=1`，看是否弹 UAC / 是否装到 `%LOCALAPPDATA%\Programs\nodejs` | 决定 N2 是否还是候选（不支持 → 只保留 N1） |
| **R2** | **`npm i -g` 的 global prefix 与 PATH 可见性**：per-user 下 prefix 通常是 `%APPDATA%\npm`，但受 `npmrc` / `NPM_CONFIG_PREFIX` 影响，企业常改到 `D:\npm-global` | 干净用户下执行后打印 `npm config get prefix`，确认 `commonPiPaths()` 能否覆盖 | 决定「装完能不能找到 pi」；**不能只依赖 `commonPiPaths`**，S2 必须把 `npm prefix -g` 的结果也作为候选路径喂给 locator |
| **R3** | **我们进程的 PATH 是启动时的快照**：安装 Node 后当次会话里 `process.env.PATH` 不含新目录 | 集成测试 I48-3 覆盖 | S4 必须全程用**绝对路径**调 `node.exe`/`npm.cmd`，且 spawn pi 时显式注入 `env.PATH`；禁止 `shell:true` 依赖 PATH 查找 |
| **R4** | **pi 的 `bash` 工具需要 Git Bash**（`%ProgramFiles%\Git\bin\bash.exe`）。无 Node 的干净机器通常也没有 Git → pi 装好了但 `bash` 工具报错（官方 `install.ps1` 会自动拉 PortableGit，我们不走它） | 干净 VM 全流程后让模型跑一条 `bash` 命令 | 决定 S4 末尾是否加「检测 Git，缺失则提示/可选安装 PortableGit」。**不进 S1–S3**，但 UI 必须明说，否则用户以为装完就好 |
| **R5** | **企业内网 / 代理 / 无外网**：npm registry 走代理、nodejs.org 不可达 | 用 `npm config get registry` / `proxy` 复现；公司镜像替换 URL | 所有下载 URL 必须可被 `resources/onboarding.json` 覆盖（内网镜像）；失败文案要指明「可改为手动安装」并给离线安装说明 |
| **R6** | **SmartScreen / AV**：我们下载 zip 并解压执行 `node.exe`、并让 `npm.cmd` 联网；我们自身**未签名**（A11 现状） | 干净 VM + Defender 实时防护跑全流程 | 若被拦截：退化为「只给引导 + 用户自己下载」（N4 上升为主路径），或先做代码签名。**不得**为了绕过拦截去加排除项（那是在教用户关防护） |
| **R7** | **内置技能的许可证合规**：本机 `docx`/`pdf`/`pptx`/`xlsx` 来自 Anthropic skills 集合，目录内有 `LICENSE.txt` 但条款不是 MIT；其余为个人/社区技能 | 逐个读 `LICENSE.txt` 与上游仓库条款 | 初始清单只能收「明确允许再分发」的技能；每个第三方技能必须带 `LICENSE.txt` + `NOTICE.md` 登记。**清单要过法务口径**，不是工程自行判断 |
| **R8** | **`PI_CODING_AGENT_DIR` 被改过**：播种目标是它，而不是 `~/.pi/agent` | 单元 U48-18 | 指向网络盘/只读 → 播种必须 fail-soft（A48-8）；状态必须按归一化路径分桶，否则用户来回切目录会互相覆盖 tombstone |
| **R9** | **同名技能的优先级**：pi 文档写「name collisions keep the **first discovered** skill and warn」，而 `skill-catalog.ts` 里是 project 覆盖 global（`byName.set` 顺序）。两者**可能不一致** | 临时 HOME 放同名 global + project 技能，看 pi 实际加载哪个（`/skill:name` 后看正文） | 若 pi 实际是 global 优先，则「内置技能会遮住用户项目级同名技能」→ 清单里避开高频通用名（如 `review`、`test`），或在文档明确告知 |
| **R10** | 技能目录里的 `scripts/*.py` 依赖 python 包 | 抽 2 个含脚本的技能实跑 | 决定「初始清单不收带运行时依赖的技能」（§3.3 已建议），否则用起来必报错 |
| **R11** | `pi install ./本地包` 能否替代目录拷贝（pi 支持 local package + `pi` 清单里的 `skills`，加载时不复制） | 试 `pi install ./resources/skills-pkg`，看 `~/.pi/agent/settings.json` 与加载效果 | 若可行可作**备选实现**（不占用户目录、随应用卸载即消失），但会改用户 `settings.json` 且依赖 pi 可用 → 仅备选，不作主方案 |
| **R12** | rename 语义：Windows 上目标存在时 `rename` 失败、跨卷 `EXDEV` | 单元 U48-17 + 手动在另一块盘上设 `PI_CODING_AGENT_DIR` | 已在 §3.3(b) 给出回滚/退化路径；实现必须真的走这两条分支，而不是「理论上支持」 |
| **R13** | **模型自主安装依赖**：SKILL.md 里的 `Install: npm install -g docx` / `pip install …` 是写给模型的命令式指令，模型会自己执行（F3）。带安装段落的技能一旦进包并播种，模型可能在用户毫不知情时改动其全局 Python/Node 环境——不是「装了但用不了」，而是「悄悄改了机器」 | 临时 HOME 播种一个含 `Install:` 段落的测试技能，让模型完成一个需要它的任务，观察是否真的跑起 `npm i -g` | ① 准入清单优先选无安装指令的提示词型技能；② 必须保留时**构建期改写或剔除该段落**（扫描 `Install:` / `npm install -g` / `pip install`，命中且不在 `scripts/skill-directives.allow.json` 显式豁免 → fail），统一改成「请告知用户需自行安装，并指向 §3.4 引导文案」；③ 改写 diff 必须进 review，防止被替换成看不出问题的空话 |
| **R14** | **用户环境已有 pi 并自带同名技能**：用户可能已按官方方式装过 `docx`，或自带与我们清单同名的技能；pi 的同名冲突是「keep first discovered + warn」（见 R9），我们既无法保证谁生效，也不该去争 | 临时 HOME 预置同名用户技能 + 我们的播种技能，看 pi 实际加载哪个、`/skill:` 补全显示什么 | ① 清单**避开高频通用名**（`review`、`test`、`docx` 一类），内置技能加前缀（如 `pidesk-writing`）；② `plan()` 必须把同名用户技能报 `skippedUserOwned` 且 UI 明说「你已有同名技能，我们用你的」；③ **不得**为让内置技能生效去改名或删除用户技能 |

---

## 6. 分阶段落地（S1–S4）

每期独立可验收、可单独合并；标注可复用的现成能力。

### S1 — 作业框架抽取 + 只读状态机（无任何安装行为）

- 抽 `job-runner.ts`（从 `pi-update.ts` 搬 spawn/流/超时/取消/taskkill/脱敏），`pi-update` + `pi-package-installer` 改用它。
- 新增 `maintenance-lock.ts`；`handlers.assertNotUpdating()` → `assertNoMaintenance()`。
- 新增 `onboarding.ts` 的**只读**部分（`state()` 现算）+ `evt:onboarding` 通道 + 引导面板（只显示状态与「手动安装说明」，**没有安装按钮**）。
- **复用**：`pi-update` 的全部日志/超时/取消实现（零新逻辑）；`pi-locator.resolveNodeExecutable`（node 探测）；现有三态自检。
- 验收：A48-1、A48-12、U48-1/2/7/10/20。A34/A37 测试断言零变化。

### S2 — (ii) 有 Node 无 pi：一键 `npm i -g`

- `resolveNpmExecutable`（`dirname(node.exe)/npm.cmd`）+ `npm config get prefix` 结果入候选路径。
- `onboarding.start({kind:'pi'})` → `runJob` → re-`locate()` → 视图 `ready`。
- `PiLaunchSpec.env`（为 S4 铺路，本期只透传不填）。
- UI：引导面板「一键安装 pi」+ 日志抽屉（复用 A34 组件）+ 取消。
- **复用**：S1 框架；A34 的 busy / quit 保护、`extractManualCommand` 的手动兜底风格。
- 验收：A48-2、A48-4、A48-10、U48-3/5/6/8、I48-1/2/4/5。

### S3 — 内置技能播种（可与 S2 并行，改动面几乎不重叠）

- `resources/skills/**`（**先落地机制，不凑数量**：2–4 个自研 / MIT 的提示词型技能，用来验证「构建断言 → 播种 → tombstone → 升级」整条链路）+ `scripts/build-skill-bundle.mjs`（含 §3.3(a) 第 6/7 条许可与 NOTICE 断言）+ `resources/onboarding.json` + `extraResources`。
- 可选技能（`docx`/`xlsx`/`pptx`）的**引导 UI 属 S3 的观察项**：可只做「只读展示 + 链接」，也可整块留到 S3.1，**不阻塞 S3 验收**。S3 验收以 §3.4 第 1/3/4 条为准（只读、tombstone 作用域、不覆盖用户技能），第 2 条只要求「不出现任何一键安装/下载入口」。
- `skill-seeder.ts`（plan/run/suppress/restore）+ `.pi-desktop-seed.json` 标记 + tombstone。
- `skill-catalog.ts` 的 `origin` 标注；设置页「内置技能」区块（已装 N / 跳过 M / 恢复）。
- **复用**：`skill-catalog` 的 agentDir 解析与扫描（不新写目录规则）；`skill-installer` 的「名字白名单 + 临时目录 + rename」**约束**（不复用代码，它只处理单文件）。
- 验收：A48-5/6/7/8/9/11、U48-11..19、I48-6、E48-4。

### S4 — (iii) 无 Node：私有运行时

- `node-provisioner.ts`（下载 / 构建期固化 sha256 / `tar.exe` 解压 / `Expand-Archive` 回落 / 原子落位 / uninstall）。
- `PiLaunchSpec.env` 真正生效：`local-connection` spawn pi 时注入 `PATH=<userData>/node;…`；同时注入 `npm_config_cache=<userData>/npm-cache`。
- 可选：Git Bash 缺失检测（R4）→ 只提示，不自动装（把 PortableGit 留给 S5）。
- **复用**：S1 框架（日志/进度/取消/杀树）+ S2 的 npm 安装链路（只换 npm 路径）。
- 验收：A48-3、U48-4/9、I48-3、E48-1/2/3，R1–R4 有明确结论。

### 6.1 A47 与 A48 的关系（明确建议）

- **A47 本轮搁置，不删除、不实施。** 建议在 `docs/A47-embed-pi-agent.md` 顶部标注 `状态：deferred（A48 采用引导自装路线）`（该标注属 A47 的文档维护，不在本轮写操作范围）。
- **A48 不与之并存实现**：A48 不 `vendor/pi`、不打包 `node.exe`、安装包体积只 +4 MB 内的技能。
- **两者共用同一组前置改造**，将来切 A47 不会推翻 A48：
  1. `PiLaunchSpec.env`（A47 用它传 `ELECTRON_RUN_AS_NODE`，A48 用它传私有 Node 的 `PATH`）；
  2. 发现顺序 + `extraCandidatePaths`（A47 加 `resources/pi`，A48 加 `<userData>/node/pi.cmd`）；
  3. `maintenanceLock`（A47 的基线更新也要接同一把锁）。
- **A47 的正确落点**是 A48 的兜底分支：当 `missingNode` 且用户明确拒绝/无法安装（无外网、企业托管、AV 拦截，即 R5/R6 成立）时，未来的「S5：内置基线」成为第三条路。**在那之前不要写任何 `vendor/` 脚手架**，否则会变成两套并行的供给逻辑（最容易出的 bug：两套发现顺序互相打架）。
- 一句话：**A48 是主线，A47 是 `missingNode` 且自装失败时的 Plan B，二者共享 env 注入 + 候选路径 + 维护锁三件套。**

---

## 7. 给实现者的最小 diff 清单（按提交顺序）

1. `job-runner.ts` + `pi-update.ts` / `pi-package-installer.ts` 改为调用它（**测试断言不变**）。
2. `maintenance-lock.ts` + `handlers.assertNoMaintenance()`。
3. `contracts/onboarding.ts` + `ipc-channels.ts`（4 个 invoke + 1 个 event）+ `handlers` 只读 `onboardingState`。
4. `onboarding.ts` 状态机 + `OnboardingPanel`（S1 无安装按钮）。
5. `npm` 路径解析 + `start({kind:'pi'})` + `PiLaunchSpec.env` 透传。
6. `resources/skills/**` + `build-skill-bundle.mjs` + `extraResources` + `skill-seeder.ts` + 设置页区块。
7. `node-provisioner.ts` + `local-connection` 注入 `env.PATH` + 卸载/清理入口。

每步一个可回滚的提交；第 1、2 步是纯重构，必须单独成 PR（它们改动的是**已经在跑的更新/安装链路**）。
````
