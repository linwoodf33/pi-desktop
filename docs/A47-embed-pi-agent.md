# A47：把 pi agent 随安装包分发（免装 Node、免装 pi）

> **状态：deferred** —— 用户已选择 A48 的「引导自装」路线（见 `docs/A48-onboarding-and-seed-skills.md`）。A47 保留为 `missingNode` 且自装失败场景（无外网 / 企业托管 / AV 拦截）的 Plan B，不删除、不实施。两者共用前置改造：`PiLaunchSpec.env`、候选路径、`maintenanceLock`。

> 状态：设计稿（architect 产出，不含任何 `src/**` 改动）
> 基线：pi-desktop 0.20.1 · Electron 37.10.3 · `@earendil-works/pi-coding-agent` 1.7.0
> 相关：`docs/architecture.md` §3.3 / §5.2 / §10 A11、A34、A37；`docs/A42-*`、`docs/A43`

---

## 1. 背景与目标

用户提问：能否把 pi agent 连同它需要的 Node 运行时一起打进安装包，让终端用户不再自己装 Node.js、也不再 `npm i -g @earendil-works/pi-coding-agent`。

当前事实（A11 定下的约束）：安装包**不要求预装 Node**（Electron 自带 Node 只跑主进程），但**要求用户自装 pi**，并通过设置项指定可执行文件路径。这把「能不能用」变成了用户的前置门槛。

### 1.1 目标

1. 全新 Windows 10/11 x64 机器：装完 pi-desktop 即能对话，**零前置安装**。
2. 用户已有的 pi（含其 `~/.pi/agent` 配置、扩展、模型、会话）**继续可用**，不被内置版本破坏。
3. 内置 pi 的升级路径明确、可回滚，不依赖 `npm i -g`。
4. 体积/启动预算可接受（见 §5）。

### 1.2 非目标

- 不实现「跨平台（mac/linux）打包内置 pi」，本阶段只做 win32-x64。
- 不接管 pi 的会话/认证存储（仍在 `~/.pi/agent`，行为不变）。
- 不在本阶段做代码签名/公证（沿用 A11 的「不签名」现状）。

---

## 2. 现状复核（含本次实测证据）

所有实测都在本机用**已打包的 Electron 37.10.3 二进制**（`node_modules/electron/dist/electron.exe`，`ELECTRON_RUN_AS_NODE=1`）执行，pi 用 `%USERPROFILE%\.pi\agent\install\releases\1.7.0` 的真实产物。

| 事实                                                  | 结论                                                                                                                                                                                                                                                                                                              | 证据                                                        |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Electron 37.10.3 的 Node                              | **22.21.1**（`modules` ABI 136、`napi` 10、`v8 13.8.258.32-electron.0`）                                                                                                                                                                                                                                          | `electron.exe -e "process.versions"`                        |
| pi 的 engines 要求                                    | `node >= 22.19.0` → **Electron 自带 Node 满足**                                                                                                                                                                                                                                                                   | `node_modules/@earendil-works/pi-coding-agent/package.json` |
| `dist/bundle` 规模                                    | 89 个文件 / **9.66 MB**（`dist` 全量 19.19 MB，含 `*.map`/`*.d.ts`/`bun`/`extensions`）                                                                                                                                                                                                                           | 目录统计                                                    |
| `dist/bundle/cli.js`                                  | 160 字节：`enableCompileCache()` + `createRequire(import.meta.url)("./cli-runtime.js")`，其余全是**相对路径 ESM chunk**                                                                                                                                                                                           | 源码                                                        |
| 只带 `dist/`（无 node_modules）跑 `--version`         | **通过**（`1.7.0`）                                                                                                                                                                                                                                                                                               | 实测                                                        |
| 只带 `dist/` 跑 `--mode rpc` + `get_state`            | **通过**（拿到 `success:true` 的 response）                                                                                                                                                                                                                                                                       | 实测                                                        |
| 只带 `dist/` 做一次真实模型对话                       | **通过**                                                                                                                                                                                                                                                                                                          | 实测                                                        |
| 加载 `.ts` 扩展                                       | **失败**：`Cannot find module 'jiti'`（`jiti-static-loader-*.js` 里 `createRequire`）                                                                                                                                                                                                                             | 实测 stderr                                                 |
| 加上 `node_modules/jiti` 后                           | 扩展加载恢复正常                                                                                                                                                                                                                                                                                                  | 实测                                                        |
| `quickjs-wasi`                                        | **运行期按包名解析**：`createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm")`（1.45 MB）                                                                                                                                                                                                            | chunk 源码                                                  |
| `@silvia-odwyer/photon-node`                          | 动态 `import()` 且 `try/catch` → 失败降级为 `null`（图片编码能力退化）；它是 **WASM**（`photon_rs_bg.wasm`），**不是 native .node**                                                                                                                                                                               | chunk 源码 + 包内容                                         |
| 原生 `.node`                                          | 仅 6 个，全部属 `@earendil-works/pi-tui/native/**`（各平台 TUI 平台助手，如 `native/win32/prebuilds/win32-x64/win32-platform.node`）；**不带它们时 RPC 与对话均正常**                                                                                                                                             | 目录扫描 + 实测                                             |
| `ELECTRON_RUN_AS_NODE` 跑 bundle                      | **通过**：`--version` → `1.7.0`；`--mode rpc` → `get_state` 正常                                                                                                                                                                                                                                                  | 实测                                                        |
| **asar 内**（`@electron/asar` 打的归档）跑 ESM bundle | **通过**：`--version` 与 `--mode rpc` 都正常（Windows/Electron 37）                                                                                                                                                                                                                                               | 实测                                                        |
| 冷启动（`--version`）                                 | 松散目录 **233–295 ms**；asar 内 **268–293 ms** → asar 额外开销 ≈ 30–40 ms                                                                                                                                                                                                                                        | 各 3 次实测                                                 |
| 体积（最小集合）                                      | bundle 9.66 + jiti 1.67 + quickjs-wasi 1.45 + photon 2.16 = **14.94 MB 原始 / 3.79 MB gzip**                                                                                                                                                                                                                      | gzip -9 实测                                                |
| 现有安装包                                            | `release/pi-desktop-0.20.1-x64.exe` **98.5 MB**，`app.asar` 23.7 MB                                                                                                                                                                                                                                               | 目录                                                        |
| pi 自更新                                             | 通过 `detectInstallMethod()`（看 `__dirname`/`process.execPath` 是否含 `/npm/`、`/node_modules/`、`/pnpm/`）推断；非受管安装 → 打印 **`pi cannot self-update this installation`**（已被 `pi-update.ts` 的 `SELF_UPDATE_UNAVAILABLE_RE` 识别），并支持 **`PI_SELF_UPDATE_COMMAND` / `selfUpdateCommand` 设置**覆盖 | chunk 源码                                                  |
| pi 内部跑外部命令                                     | `spawnProcess("npm", ["ci", ...])`（managed release 安装/校验）、`spawn("node", ["dist/cli.js","--mode","rpc"])`（`RpcClient`）→ **依赖 PATH 上的 node/npm**                                                                                                                                                      | chunk 源码                                                  |
| 许可证                                                | pi / jiti / quickjs-wasi / typebox / undici **均 MIT**（photon Apache-2.0）                                                                                                                                                                                                                                       | package.json                                                |

> 前提说明：以上 asar 实验用的是**独立的 `*.asar` 文件**；在 `app.asar` 内运行属同一机制，但仍列入 §11 的必测项。

---

## 3. 可行性结论

### (a) 免装 Node：**可行（已实测通过，推荐采用）**

- 用 `process.execPath`（打包后即 `pi-desktop.exe`）+ `ELECTRON_RUN_AS_NODE=1` + `prefixArgs=[<bundle>/cli.js]` 即可运行 pi 的 ESM bundle。实测 `--version`、`--mode rpc get_state`、真实模型对话全部正常。
- **Node 版本达标**：Electron 37.10.3 内含 Node 22.21.1 ≥ pi 要求的 22.19。`enableCompileCache()` 在该版本可用（实测无告警）。
- **无需 `--experimental-*` flag**：bundle 只用稳定的 `node:module` / ESM / WebAssembly；`quickjs-wasi` 走 `WebAssembly.compile`，Electron 的 Node 支持标准 wasm 无问题。
- **native ABI 不构成阻塞**：pi 运行路径上的「原生」只有两块，且都不是 ABI 敏感项——
  - `photon-node` 是 **WASM**（`photon_rs_bg.wasm`），与 Node ABI 无关；
  - `pi-tui/native/*.node` 是 TUI 平台助手，`loadNativePlatformHelper()` 失败即返回 `undefined`（不抛错），且我们跑的是 `--mode rpc`，**不装这些 .node 已验证不影响**。
  - 结论：**不需要 node-gyp / electron-rebuild**。
- **代价**：`spawn("node")` / `spawn("npm")` 这类「pi 自己去找外部 node/npm」的路径在无 Node 机器上会失败（扩展安装、自更新、`RpcClient` 相关特性）。详见 §11 风险 1。

### (b) 免装 pi：**可行，但不能只丢一个 `dist/bundle`**

- `dist/bundle` **不是完全自包含**：它是 chunked ESM（相对 import 全在包内），但仍有 3 个运行期「按包名解析」的外部依赖：
  1. `jiti`（**必需**）：所有 `.ts` 扩展加载器，缺了它连 pi-desktop 自己的审批扩展 `pi-desktop-permission` 都加载失败。
  2. `quickjs-wasi`（**建议必需**）：codemode 工具按包名 `resolve("quickjs-wasi/quickjs.wasm")`；本机 MCP 配置就是 `exposure: codemode`，不装会掉能力。
  3. `@silvia-odwyer/photon-node`（**可选**）：图片编解码，缺失时 `try/catch` 降级为 `null`。
     最小集合 **≈14.9 MB 原始 / 3.8 MB 压缩**。
- **三种分发形态评估**：
  - `files`（进 `app.asar`）：ESM 在 asar 内实测可跑；但基线包被封进 `app.asar` 后**无法单独替换**，等于把 pi 升级绑死在桌面端发版上。
  - `asarUnpack`：仅在包含 `.node` 时才需要（我们的最小集合不含 .node）→ 本方案不必用。
  - **`extraResources`（推荐）**：落在 `resources/pi/`，可读、可被后续「下载新基线」覆盖、不入 asar 免去 ESM/asar 不确定性，也让 `detectInstallMethod()` 推断为未知安装（走 `cannot self-update` 分支，与现有 `pi-update.ts` 语义一致）。
- 目录命名注意：内置路径**不要**包含 `node_modules` 段（否则 pi 会把自己误判为 npm 全局安装并尝试 `npm --prefix` 自更新）。`resources/pi/{dist,package.json,node_modules/{jiti,...}}` 里只有依赖在 `node_modules` 下，包根路径本身不含该段，安全。

---

## 4. 方案对比

| 维度                  | **A：内置 bundle + 复用 Electron Node**（`ELECTRON_RUN_AS_NODE`）           | **B：内置完整 node_modules + 随包 node.exe**                                         | **C：保持现状 + 引导安装**                   | **D（推荐）：A 的加强版——内置只读基线 + 外部 pi 可覆盖 + 自建基线更新**                                           |
| --------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 安装包增量            | **+3.5–4.5 MB**（14.9 MB 原始，实测 gzip 3.79 MB）                          | +60–110 MB（`node.exe` 单文件 ≈95 MB；完整 `node_modules` 117 MB，可裁剪到 ~40 MB）  | 0                                            | 同 A（+3.5–4.5 MB）                                                                                               |
| 安装后磁盘            | +15 MB                                                                      | +130–210 MB                                                                          | 0                                            | +15 MB                                                                                                            |
| 冷启动（`--version`） | 实测 **~0.27–0.29 s**（asar 内 +30–40 ms；extraResources 内与松散目录相同） | node.exe 冷启约 0.15 s，但完整依赖树解析更慢，净收益不确定                           | 取决于用户环境（`pi.cmd` 经 cmd.exe 更慢）   | 同 A                                                                                                              |
| 升级 / 自更新         | `pi update` 不再可行 → 需自建通道（桌面端换基线）                           | 同样不可行（Program Files 只读）                                                     | 用户自己 `pi update`（现状可用，A34 已覆盖） | **自建通道**：下载基线到 `<userData>/pi-baseline/<ver>/`，原子切换 + 回滚；`pi:updateApply` 在 bundled 分支转交它 |
| 离线可用              | **是**（内置版即完整功能，除模型 API 本身）                                 | 是                                                                                   | 否（需联网装 Node + pi）                     | 是                                                                                                                |
| 原生依赖风险          | **低**：pi 运行路径无 ABI 敏感模块（photon=WASM，tui native 可选且不装）    | 低（独立 node.exe 是官方 Node，ABI 天然匹配）                                        | 无                                           | 低                                                                                                                |
| 对 `pi-locator` 改动  | 中：新增 `bundled` 形态 + `PiLaunchSpec.env` + 发现顺序                     | 中：新增 `bundled` 形态（node.exe 路径注入）                                         | **零**                                       | 中（同 A，多一层 userData 基线查找）                                                                              |
| 签名 / 合规           | 不新增可执行文件；MIT 组件需附 LICENSE 文本                                 | 新增 `node.exe`（Electron 分发 Node 允许，MIT），但未签名进程更易触发 AV/SmartScreen | —                                            | 同 A + 基线包需 sha256 校验（签名可选，见 §11）                                                                   |
| 维护成本              | 中：跟随上游版本需重新 `npm pack` 并跑测试矩阵                              | 高：node 与 pi 双版本节奏                                                            | 低但用户门槛高                               | 中（+ 一个基线更新服务）                                                                                          |
| 关键缺陷              | 无 Node 时 `pi install` / 自更新 / `RpcClient` 特性受限                     | 体积失控                                                                             | 不解决用户诉求                               | 需自己实现基线更新（一次性成本）                                                                                  |

**选择理由**：A 是唯一在「体积 + 免装 + 启动」三项同时达标且已被实测证明的形态；B 的 95 MB `node.exe` 为「少数边缘特性」付出全部用户的主安装体积，不划算；C 不解决需求。D = A + 修复 A 的两处硬伤（自更新断链、外部 pi 被抢），因此**推荐 D**。

若 §11 必测项 1 证明扩展安装（A37）在无 npm 环境下**完全不可用**且无法用「桌面端直接装 tarball」绕过，则退化为 **A + 可选 node.exe 补丁包**（单独下载的补丁组件，不进主安装包）。

---

## 5. 推荐方案（D）概要

三条原则：

1. **内置只读基线**：`resources/pi/` 只读，随桌面端版本走；升级不碰它。
2. **运行用 Electron 的 Node**：`command = process.execPath`，`prefixArgs = [<baseline>/dist/bundle/cli.js]`，`env.ELECTRON_RUN_AS_NODE = '1'`；绝不把该变量写进主进程 `process.env`。
3. **双轨可覆盖**：发现顺序 = 设置显式路径 → 用户可写基线（`<userData>/pi-baseline/current`）→ 内置基线 → PATH → 常见路径；设置页提供「优先使用我自己安装的 pi」开关（翻转内置与 PATH 的优先级）。

体积预估：**安装包 +3.5–4.5 MB（98.5 → ~102–103 MB）**，安装后 **+14.9 MB**。

---

## 6. 模块 / 接口划分

### 6.1 新增：`src/main/services/bundled-pi.ts`（S1）

```ts
export interface BundledPi {
  /** 包根（含 dist/bundle/cli.js、package.json、node_modules/） */
  root: string
  version: string
  /** 来源：随包内置 / 用户可写基线 */
  source: 'builtin' | 'userdata'
  /** jiti / quickjs-wasi 等缺失清单（诊断用，不静默降级） */
  missingDeps: string[]
}

export interface BundledPiDeps {
  /** 打包后 process.resourcesPath/pi；dev 用 <repo>/vendor/pi 或 env PI_DESKTOP_BUNDLED_PI */
  builtinRoot?: string
  /** <userData>/pi-baseline（S4 才用） */
  userDataRoot?: string
  fileExists?: (p: string) => boolean
  readText?: (p: string) => string | undefined
}

export function resolveBundledPi(deps?: BundledPiDeps): BundledPi | undefined
```

- 只做「找 + 校验」：`dist/bundle/cli.js` 与 `package.json.version` 都在才算命中；不做网络/写入。

### 6.2 改：`src/main/transport/types.ts`（`PiLaunchSpec`，约 :82）

```ts
export type PiLaunchKind = 'direct' | 'node-shim' | 'cmd-shim' | 'bundled-electron'

export interface PiLaunchSpec {
  // ...既有字段不变
  /** 该形态必需的环境变量（当前仅 bundled：ELECTRON_RUN_AS_NODE=1） */
  env?: Record<string, string>
  /** 形态来源，供设置页与更新分支判定；displayPath 仍是人读路径 */
  source?: 'external' | 'bundled'
}
```

**契约**：`env` 只在「启动 pi 子进程」时合并（`process.env < spec.env < extraEnv`），**不进主进程环境**；`windowsVerbatimArguments` / `commandLine` 与 `bundled-electron` 互斥（后者永远 `shell:false` + 参数数组）。

### 6.3 改：`pi-locator.ts`

- 新增 deps：`bundledPi?: () => BundledPi | undefined`、`preferExternal?: boolean`。
- `buildLaunchSpec` 不动（「路径 → 命令」纯函数）；新增独立纯函数：

```ts
export function buildBundledLaunchSpec(
  cliJsPath: string,
  electronExecPath: string,
  displayPath: string
): PiLaunchSpec
// { command: electronExecPath, prefixArgs: [cliJsPath], launchKind: 'bundled-electron',
//   env: { ELECTRON_RUN_AS_NODE: '1' }, source: 'bundled' }
```

- `locate()` 候选顺序：`explicitPath` →（`preferExternal ? PATH : bundled`）→ 另一个 → `commonPiPaths()`。
- 自检三步语义不变；**注意**内置形态下 `get_state` 之前可能先来 `extension_ui_request`（实测存在），现有 `firstResponse` 已按 `type === 'response'` 过滤，**无需改**。
- `PiSelfCheckStatus` 增加可选 `source?: 'external' | 'bundled'`（设置页显示「内置 1.7.0」/「自装 1.8.2」）。

### 6.4 改：`pi-update.ts`

分支化（保持「只读检测 + 显式执行」的 A34 形状）：

| 场景                                     | 行为                                                                                                                                                                  |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.launchKind !== 'bundled-electron'` | **完全不变**（spawn `pi update`，A34 八条验收全保留）                                                                                                                 |
| `bundled-electron`，S2 阶段              | 不 spawn；`apply` 直接返回 `{ accepted:false, reason:'unavailable', message:'内置 pi 随桌面端更新，请升级 pi-desktop' }`（复用现有 `unavailable` 语义与 UI 文案通道） |
| `bundled-electron`，S4 阶段              | 转交 `baseline-updater`：下载 manifest → 校验 → 落 `<userData>/pi-baseline/<ver>/` → 写 `current` 指针 → 重新自检；失败自动回滚                                       |

检测（`pi:updateCheck`）不变（仍是 `pi.dev/api/latest-version`），只加文案分层：「内置 1.7.0 / 最新 1.8.0 → 可下载新基线」或「→ 需升级桌面端」（manifest 里没有对应基线时）。

### 6.5 改：`pi-package-installer.ts` / `agent-catalog.ts` / `mcp-probe.ts` / `mcp-handshake.ts`

- 四处 spawn 点统一走「`spec.env` 合并」helper（建议 `transport/spawn-env.ts`，避免四份重复）。
- `pi-package-installer`：`pi install` 仍由 pi 自己执行；**S2 只做失败映射**（stderr 命中 npm ENOENT / `spawn npm` → 新错误码 `PACKAGE_INSTALL_NO_NODE`，提示「内置版暂不支持安装扩展，请安装 Node.js 或改用自装 pi」）。S3 视 §11-1 结论决定是否改为「桌面端直接下载 tarball 到 `<agentDir>/npm/node_modules`」（`pi-package-catalog` 已有读该目录的能力，可复用）。
- `agent-catalog`：不改代码；只复核探测预算（实测内置冷启 0.29 s，25 s 超时充裕）。
- `mcp-handshake`：**必须清理**继承到的 `ELECTRON_RUN_AS_NODE`（它 spawn 的是 MCP 服务器而非 pi；若服务器某天启动 electron 二进制会被误当 Node）→ 握手 spawn 时显式剔除该键。

### 6.6 构建侧

`electron-builder.yml` 增：

```yaml
extraResources:
  - from: vendor/pi
    to: pi
    filter:
      - '**/*'
      - '!**/*.map'
      - '!**/*.d.ts'
# 若将来引入 .node，再补 asarUnpack: '**/*.node'（当前最小集合无 .node，不需要）
```

新增 `scripts/fetch-pi-bundle.mjs`：

1. 读 `vendor/pi/VERSION`（钉死上游版本）；
2. `npm pack @earendil-works/pi-coding-agent@<ver>` → 解包；
3. 只保留 `dist/bundle/**`、`package.json`、`LICENSE`，以及 `node_modules/{jiti,quickjs-wasi,@silvia-odwyer/photon-node}`（按 §2 证据裁剪）；
4. 生成 `vendor/pi/MANIFEST.json`：`{ version, files:[{path,sha256,size}], totalBytes }`；
5. `vendor/pi/` 进 `.gitignore`（构建机/CI 现取），`npm run fetch:pi` 暴露给开发与 CI，`package` / `package:dist` 前置依赖它。

---

## 7. 数据流

### 7.1 启动自检（改后）

```
main/index.ts
  └─ createPiLocator({ bundledPi: () => resolveBundledPi(...),
                       preferExternal: config.preferExternalPi })
       locate()
         ├─ 候选1 explicitPath ──(命中)→ buildLaunchSpec(external)
         ├─ 候选2 resolveBundledPi ─(命中)→ buildBundledLaunchSpec()
         │        spec = { command: <electron.exe>, prefixArgs: [<root>/dist/bundle/cli.js],
         │                 env: { ELECTRON_RUN_AS_NODE: '1' }, launchKind: 'bundled-electron' }
         ├─ 候选3 PATH / 候选4 commonPiPaths → buildLaunchSpec(external)
         └─ runCapture(spec, ['--version']) → parseVersion → 比对 minVersion
             probeRpc(spec) → LocalTransport.start({ env: spec.env }) → get_state
```

### 7.2 会话启动

`LocalTransport.start()`：`spawn(spec.command, [...prefixArgs, ...argv], { shell:false, env:{ ...process.env, ...spec.env, ...extraEnv } })` → `ELECTRON_RUN_AS_NODE=1` 只作用于该子进程树（其子进程继承，pi 内部再 spawn 亦一致）。

### 7.3 更新（S4）

```
渲染层「检查更新」→ pi:updateCheck（不变）
渲染层「执行更新」→ pi:updateApply
   spec.launchKind === 'bundled-electron'
     └─ baseline-updater.apply():
          GET <manifestUrl> → 选 target（win32-x64，minAppVersion 匹配）
          → 下 zip 到 <userData>/pi-baseline/.tmp/<ver>/ → 校验 sha256 与文件清单
          → 全量解到 <userData>/pi-baseline/<ver>/ → 原子写 current.json{version,path}
          → 自检（--version + RPC）→ 失败回滚 current.json 并报错
   否则 → 现有 pi update 分支（A34 不动）
```

---

## 8. 对现有代码的影响面清单

| 文件                                        | 改动                                                                                                                   | 风险                                                                          |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `src/main/transport/types.ts`               | `PiLaunchKind` 加 `'bundled-electron'`；`PiLaunchSpec` 加 `env?`、`source?`                                            | 类型扩散到所有构造 spec 的地方（编译器会点出来，改动小）                      |
| `src/main/services/pi-locator.ts`           | 新增 `buildBundledLaunchSpec` + `bundledPi`/`preferExternal` deps；`locate()` 顺序插入内置；`PiSelfCheckStatus.source` | **核心改动**：顺序错会让自装用户被降到旧内置版（U47-3 / A47-5 覆盖）          |
| `src/main/transport/local-connection.ts`    | spawn 时合并 `spec.env`（与 `extraEnv` 顺序固定）                                                                      | 漏合并 → 内置启动直接失败（E47-1 兜底）                                       |
| `src/main/services/pi-update.ts`            | bundled 分支：S2 返回 `unavailable`；S4 转交 baseline-updater                                                          | 不能破坏 A34 现有八条验收                                                     |
| `src/main/services/pi-package-installer.ts` | spawn env 合并；npm ENOENT → 新错误码 + 文案                                                                           | 需与 A37 的错误码表对齐                                                       |
| `src/main/services/mcp-probe.ts`            | spawn env 合并                                                                                                         | 低                                                                            |
| `src/main/services/mcp-handshake.ts`        | spawn 时**剔除** `ELECTRON_RUN_AS_NODE`                                                                                | 低（但错了会污染 MCP 服务器进程）                                             |
| `src/main/services/agent-catalog.ts`        | 无代码改动，仅回归                                                                                                     | 低                                                                            |
| `src/main/index.ts`                         | 注入 `bundledPi` 路径（`process.resourcesPath/pi` / dev `vendor/pi`）、`preferExternal` 来自 config-store              | 打包与 dev 两条路径都要有                                                     |
| `src/main/services/config-store.ts`         | 新增 `preferExternalPi`（默认 `false`）、可选 `piBaselineUrl`                                                          | zod 白名单 + 五处一致（沿用既有约束）                                         |
| `electron-builder.yml`                      | `extraResources: vendor/pi → resources/pi`                                                                             | 体积 +3.5–4.5 MB；`vendor/pi` 缺失时会打空目录 → `fetch:pi` 前置 + 构建期断言 |
| `scripts/fetch-pi-bundle.mjs`（新）         | 取包/裁剪/生成 MANIFEST                                                                                                | 上游目录结构变动即失效（版本钉死 + 失败即红）                                 |
| `tests/**`                                  | 新增 U47/I47/E47（见 §10）；`test:e2e` 加「无 Node 环境」用例                                                          | 沿用 `PI_DESKTOP_REAL_PI=1` 门控真实 pi 的既有约定                            |

**不需要改**：`session-*`、`ipc/handlers.ts` 主体、`permission-extension.ts`、`skill-*`、`pi-package-catalog.ts`（只在 S3 可能复用）。

---

## 9. 分阶段落地（每阶段独立可验收）

### S1 · 骨架：内置基线的发现 + 启动 + 自检（不改变默认行为）

1. `scripts/fetch-pi-bundle.mjs` + `vendor/pi` + `MANIFEST.json`。
2. `bundled-pi.ts` + `buildBundledLaunchSpec` + `PiLaunchSpec.env`（含四处 spawn 合并 + handshake 剔除）。
3. `electron-builder.yml` 加 `extraResources`。
4. 默认 `preferExternalPi = true`（**仅当找不到外部 pi 时才用内置**）→ 风险最小的落地形态。

**验收**：A47-1、A47-2、A47-6；U47-1..U47-5 全绿；老用户行为零变化。

### S2 · 默认内置 + 更新链路显式降级

1. `preferExternalPi` 默认改为 `false`，设置页给开关 + 显示「当前使用：内置 1.7.0 / 自装 1.8.2」。
2. `pi-update` bundled 分支返回 `unavailable` + 新文案（「内置 pi 随桌面端更新」）。
3. `pi install` 在无 npm 时映射为 `PACKAGE_INSTALL_NO_NODE`。

**验收**：A47-3、A47-4、A47-5；E47-2、E47-3。

### S3 · 无 Node 环境的扩展安装（按 §11-1 实测结论择一）

- 若 `pi install` 无需 npm → 只补文档与断言（S3 缩为「验证 + 回归」）。
- 若需要 npm → 桌面端直接下载 tarball 落到 `<agentDir>/npm/node_modules/<pkg>`，写 `settings.json#packages`（复用 `pi-package-catalog` 的路径模型与 `pi-package-installer` 的校验/日志/单飞/取消骨架）。

**验收**：A47-7。

### S4 · 基线自更新通道

1. `baseline-updater.ts`：manifest 拉取（host 白名单 + 逐跳校验，复用 `pi-update.ts` 的 `isAllowedCheckUrl` 风格）、sha256 校验、原子切换、失败回滚。
2. `resolveBundledPi` 增加 `<userData>/pi-baseline/current` 一层（优先级高于内置）。
3. `pi:updateApply` bundled 分支转交它；`pi:updateCheck` 结论文案区分「可下载基线 / 需升级桌面端」。

**验收**：A47-8、A47-9。

---

## 10. 测试矩阵 / 验收标准

### 10.1 单元（Vitest，`tests/unit/`）

| ID    | 覆盖                                                                                                                                                                          |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U47-1 | `resolveBundledPi`：有/无 `cli.js`、`package.json` 版本读不出、`node_modules/jiti` 缺失（返回 `missingDeps` 而非 undefined）                                                  |
| U47-2 | `buildBundledLaunchSpec`：`command === electronExecPath`、`prefixArgs === [cliJs]`、`env.ELECTRON_RUN_AS_NODE === '1'`、`launchKind === 'bundled-electron'`、无 `commandLine` |
| U47-3 | 发现顺序矩阵：explicit / bundled / PATH / common × `preferExternal` 开关                                                                                                      |
| U47-4 | env 合并顺序 `process.env < spec.env < extraEnv`；`mcp-handshake` 的 spawn 参数**不含** `ELECTRON_RUN_AS_NODE`                                                                |
| U47-5 | `pi-update`：bundled spec 时**零 spawn**（注入的 `spawnPi` 断言未被调用），返回 `reason:'unavailable'`                                                                        |
| U47-6 | `MANIFEST.json` 校验：版本与 pin 一致；任一文件 sha256 不符即拒用                                                                                                             |
| U47-7 | `baseline-updater`（S4）：校验失败 / 下载截断 / 解包半途 → `current.json` 保持旧值（回滚断言）                                                                                |

### 10.2 集成（真实 `electron.exe` + 真实内置 bundle，`tests/integration/`）

| ID    | 覆盖                                                                                                 |
| ----- | ---------------------------------------------------------------------------------------------------- |
| I47-1 | `ELECTRON_RUN_AS_NODE` + `--version` → 版本号可解析                                                  |
| I47-2 | `--mode rpc --no-session` + `get_state` → 首条 `response` 合法（容忍前置 `extension_ui_request`）    |
| I47-3 | 无 `jiti` 的裁剪包 → RPC 仍可用，但 stderr 出现 `Cannot find module 'jiti'`（锁定「jiti 必需」契约） |
| I47-4 | `pi mcp list --json` 在内置形态下可解析（A43 面板不回归）                                            |
| I47-5 | `pi install`（无 Node 环境）→ 明确错误码，不挂死、不误报成功                                         |

### 10.3 E2E（Playwright + 打包产物）

| ID    | 覆盖                                                                                                                                                                                    |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E47-1 | `win-unpacked` 冒烟：`PATH` 缩到只剩 `%SystemRoot%\system32`、临时 `USERPROFILE` 里没有 `~/.pi/agent/bin/pi.cmd` → 启动后自检 `ok`、能开一轮对话（mock 或 `PI_DESKTOP_REAL_PI=1` 真跑） |
| E47-2 | 设置页「当前使用」显示内置版本；勾选「优先使用我自己安装的 pi」后重启 → 显示自装版本且会话仍可用                                                                                        |
| E47-3 | 更新面板：内置形态点「执行更新」→ 显示「随桌面端更新」文案，无 npm 日志、无错误弹窗                                                                                                     |
| E47-4 | 内置形态下 A37/A43 面板不崩（列包 / 列 MCP 正常，安装/探测失败有可操作提示）                                                                                                            |

### 10.4 验收标准（沿用 A 编号风格）

- **A47-1 内置基线可选升级**：`release/win-unpacked/resources/pi/` 存在且含 `dist/bundle/cli.js` + `package.json` + `node_modules/{jiti,quickjs-wasi,@silvia-odwyer/photon-node}`；`MANIFEST.json.version` 与 `vendor/pi/VERSION` 一致。
- **A47-2 免装 Node 启动**：干净机器（无 Node、无 npm、无 pi）装完即可用；`pi` 子进程由 `pi-desktop.exe` + `ELECTRON_RUN_AS_NODE=1` 拉起；**不出现**任何 `cmd.exe /d /s /c` 启动 pi 的路径。
- **A47-3 体积预算**：安装包增量 ≤ **6 MB**（目标 4 MB）；`resources/pi` 原始 ≤ **16 MB**；`!**/*.map` 与 `!**/*.d.ts` 同样作用于 `vendor/pi`（无 `.map` 残留，可自证 A11）。
- **A47-4 启动预算**：内置形态 `--version` ≤ 1.5 s（实测 ~0.29 s，留 5× 余量）；三步自检端到端 ≤ 5 s；`--agent` 探测不因内置形态超时（沿用 25 s 首探预算）。
- **A47-5 双轨不抢用户**：`preferExternalPi=true` 时若 PATH 有 pi 则**必须**用外部版本；`false` 时用内置且设置页显示来源；用户 `~/.pi/agent` 内的会话/模型/扩展/技能/MCP 在两种形态下**完全一致**（同一 `agentDir`，无迁移、无复制）。
- **A47-6 只读基线**：内置 `resources/pi/**` 运行期零写入（断言文件清单 / mtime 不变）；pi 的 `sessions/`、`auth.json`、`npm/` 仍只落在 `~/.pi/agent`。
- **A47-7 扩展安装（A37）**：内置形态下 `pkg:install` 要么成功，要么返回可操作错误码（`PACKAGE_INSTALL_NO_NODE`，文案含「安装 Node.js 或改用自装 pi」）；**不得**出现「日志成功但 `settings.json` 无登记」。
- **A47-8 更新语义**：内置形态 `pi:updateApply` **不 spawn 任何进程**即返回（S2）；S4 后改走 `baseline-updater`，成功即 `pi --version` 反映新基线，失败回滚且旧基线仍可用；A34 对外部形态的八条验收逐条不回归。
- **A47-9 工程**：`typecheck` / `lint` / `test:unit` / `test:integration` / `test:e2e` 全绿；`pi:updateApply` 新分支与 `preferExternalPi` 在白名单 / zod / preload / `api.*` 类型 / handler 五处一致；`npm run fetch:pi` 在 CI 可复现（同一 pin → 同一 `MANIFEST.json` sha256）。

---

## 11. 风险与未解疑点（**必须实测才能定论**）

按影响从高到低。**1–3 是「方案能否成立」的门槛，不通过就要改设计。**

1. **pi 在无 Node 环境下会去找 PATH 上的 `node` / `npm`（代码已确认，影响面未验证）**
   - `spawnProcess("npm", ["ci", ...])`：managed-release 安装/校验路径；
   - `spawn("node", ["dist/cli.js","--mode","rpc"])`（`RpcClient`）：某个内部子进程特性；
   - 必测：干净机器上 (i) `pi install npm:<pkg>` 是否真的需要 npm；(ii) 哪个人体可见功能走 `RpcClient`（subagent？codemode worker？）；(iii) `mcp list` / `agents list` / 多轮对话是否都正常。
   - 影响：决定「A 就够」还是「A + 可选 node.exe 补丁包」，也决定 S3 是否必须做。

2. **自更新断链**：`detectInstallMethod()` 会把 `resources/pi` 判为未知/不可写 → `pi update` 打 `pi cannot self-update this installation`（现有 `SELF_UPDATE_UNAVAILABLE_RE` 能识别，但**产品上等于把 pi 升级绑死桌面端发版**）。必测：该文案在 1.7.0 的真实触发条件；`PI_SELF_UPDATE_COMMAND` 是否可注入我们自己的更新器（若可，S4 可大幅简化）。另测：路径若含 `node_modules` 段，pi 会误判为 npm 全局安装并尝试 `npm --prefix` —— 目录布局必须避开。

3. **asar 内 ESM 的普适性**：本机 Windows/Electron 37 实测通过，但官方文档对「asar + ESM + `ELECTRON_RUN_AS_NODE`」从未明确承诺。必测：真实 `app.asar`（不是独立 asar 文件）内跑 `--mode rpc`；`enableCompileCache()` 在只读 asar 内的行为。→ 这也是推荐 `extraResources` 而非塞 asar 的原因之一（绕开该风险）。

4. **native `.node` 的边界**：`pi-tui/native/win32/prebuilds/win32-x64/win32-platform.node` 的加载条件是 `loadNativePlatformHelper()`，无该文件时返回 `undefined`。必测：是否有非 TUI 路径依赖它（图片/剪贴板/终端尺寸）；若不得不带，必须 `asarUnpack`，或（extraResources 下）确认其 ABI 为 N-API（`napi 10` 可用）而非 V8 绑定。`photon-node` 已确认是 WASM，无此问题。

5. **上游目录结构漂移**：`fetch-pi-bundle.mjs` 依赖 `dist/bundle` 与 3 个外部包名。必测（每次跟版本）：`npm pack` 后 `dist/bundle` 是否仍在、外部 `createRequire` 目标是否新增（方法：对 bundle 里的 `createRequire(...).resolve("X")` 与动态 `import("X")` 做静态扫描 + 干净目录实跑，两者都要）。

6. **并发与 compile cache**：一个会话一个 pi 进程（D3），多开时 15 MB 资源反复读 + `enableCompileCache` 争用。必测：3–5 会话并发冷启的 P95 与内存（沿用 `test:perf:memory` 项目）。

7. **签名 / SmartScreen / AV**：内置 15 MB JS 资源本身不触发签名要求，但未签名 NSIS + 新文件集可能提高 SmartScreen 警告概率；S4 下载的基线包**没有签名**，仅 sha256 → 本地可被替换。缓解：S4 只接受「桌面端内置公钥签名」的 manifest（可放到正式发布阶段）。

8. **合规**：pi / jiti / quickjs-wasi / typebox / undici 均 MIT → 需随包附 LICENSE 文本（`resources/pi/LICENSE` + 第三方清单页）；photon Apache-2.0 需保留 NOTICE。**不能**只留 `package.json`。

9. **未解疑点（低优先，S1 顺手确认）**
   - pi 是否读 `~/.pi/agent` 之外的隐藏位置（`~/.pi/agent/install/**` 自愈安装、`PI_PACKAGE_DIR`、`PI_CODING_AGENT_DIR` 的优先级）；
   - `getPackageDir()` 在我们布局下解析到哪（影响 `theme/`、`schemas/`、`docs/` 是否被需要 —— 当前实测 RPC/对话不需要，但 `--help` 是否引用 docs 需确认）；
   - dev 模式（`electron-vite dev`）下 `process.execPath` 是 `node_modules/electron/dist/electron.exe`，内置基线从 `vendor/pi` 取 —— 需确认 `vendor` 不存在时干净回退到外部探测，不出现「dev 永久 missing」。

---

## 附：本次实测命令摘要（可复现）

```bash
# 1) Electron 的 Node 版本
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe -e "console.log(process.versions)"

# 2) 极简内置包（dist/bundle + package.json + node_modules/jiti）
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe <probe>/dist/bundle/cli.js --version
# → 1.7.0

# 3) RPC 自检（stdin 写一行 {"type":"get_state","id":"1"}）
# → {"id":"1","type":"response","command":"get_state","success":true,...}

# 4) asar 实验
npx @electron/asar pack <probe> pi-probe.asar
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe pi-probe.asar/dist/bundle/cli.js --version
# → 1.7.0（ESM + asar 在该组合下可用）

# 5) 缺 jiti 时的真实报错（锁定「jiti 必需」）
#    → Failed to load extension "...pi-desktop-permission\index.ts":
#      Cannot find module 'jiti'
```
