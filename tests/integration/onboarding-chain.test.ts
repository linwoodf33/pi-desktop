import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createOnboardingService } from '../../src/main/services/onboarding'
import type { OnboardingDeps } from '../../src/main/services/onboarding'
import { PINNED_PI_PACKAGE, piInstallArgs } from '../../src/main/services/pi-installer'
import type { OnboardingEvent } from '../../src/shared/contracts/onboarding'

/**
 * A48 S2 集成：`onboarding.start({kind:'pi'})` 全链路（真实 `job-runner` + 真实 spawn）。
 *
 * 真实要素：
 * - 服务本体（状态机 / 单飞 / 事件映射 / 装后复检）全跑真实现；
 * - `npm i -g ...` 是**真实子进程** —— 但跑的是本文件写的**假 npm**（一个 node 脚本），
 *   它只把 `<fake prefix>/pi.cmd` 写出来，不会碰 `%APPDATA%\npm`，也不联网：
 *   这是「验证链路」与「污染开发机」的分界线。
 *
 * 只 fake 三处边界：`probeNode`（指向 `process.execPath`）、`resolveNpm`（指到假 npm）、
 * `locatePi`（按假 prefix 里有没有 pi 文件回答）。其余都是真的。
 */

const ESC = String.fromCharCode(27)
const NL = String.fromCharCode(10)

/** 假 npm 的行为开关（通过进程环境传给子进程） */
const ENV_MODE = 'MOCK_NPM_MODE'
const ENV_PREFIX = 'MOCK_NPM_PREFIX'
const ENV_ARGV = 'MOCK_NPM_ARGV_FILE'

let tempDir = ''
let npmCommand = ''
let prefixDir = ''
let piPath = ''
let argvFile = ''

const savedEnv = new Map<string, string | undefined>()

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name])
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

/** 假 npm：`config get prefix` 打印 prefix；`i -g` 写一个 pi 桩并回显「带 ANSI + token」的日志 */
const FAKE_NPM_SOURCE = [
  "const fs = require('node:fs')",
  "const path = require('node:path')",
  'const args = process.argv.slice(2)',
  'const esc = String.fromCharCode(27)',
  "const argvFile = process.env['MOCK_NPM_ARGV_FILE']",
  'if (typeof argvFile === "string" && argvFile.length > 0) {',
  '  fs.writeFileSync(argvFile, JSON.stringify(args))',
  '}',
  'if (args[0] === "config" && args[1] === "get") {',
  "  process.stdout.write(String(process.env['MOCK_NPM_PREFIX'] || '') + String.fromCharCode(10))",
  '  process.exit(0)',
  '}',
  "process.stdout.write(esc + '[32madded 1 package' + esc + '[0m' + String.fromCharCode(10))",
  'process.stdout.write("token=supersecrettoken" + String.fromCharCode(10))',
  'if (process.env["MOCK_NPM_MODE"] === "fail") {',
  '  process.stderr.write(esc + "[31mnpm ERR! network unreachable" + esc + "[0m" + String.fromCharCode(10))',
  '  process.exit(1)',
  '}',
  "const prefix = String(process.env['MOCK_NPM_PREFIX'] || '')",
  'fs.mkdirSync(prefix, { recursive: true })',
  'const piName = process.platform === "win32" ? "pi.cmd" : "pi"',
  'fs.writeFileSync(path.join(prefix, piName), "stub" + String.fromCharCode(10))',
  'process.exit(0)'
].join(NL)

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'pi-desktop-onboarding-'))
  prefixDir = join(tempDir, 'npm-prefix')
  piPath = join(prefixDir, process.platform === 'win32' ? 'pi.cmd' : 'pi')
  argvFile = join(tempDir, 'argv.json')
  const scriptPath = join(tempDir, 'npm-cli.cjs')
  await writeFile(scriptPath, `${FAKE_NPM_SOURCE}${NL}`, 'utf8')

  if (process.platform === 'win32') {
    npmCommand = join(tempDir, 'npm.cmd')
    // 官方 npm.cmd 的形态：解析出 JS 入口 → node <入口> <args...>（零 shell 解析面）
    await writeFile(npmCommand, `@ECHO off${NL}"%_prog%"  "%dp0%npm-cli.cjs" %*${NL}`, 'utf8')
  } else {
    npmCommand = join(tempDir, 'npm')
    await writeFile(npmCommand, `#!/usr/bin/env node${NL}${FAKE_NPM_SOURCE}${NL}`, 'utf8')
    await chmod(npmCommand, 0o755)
  }
})

afterAll(async () => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  if (tempDir.length > 0) await rm(tempDir, { recursive: true, force: true })
})

beforeEach(async () => {
  setEnv(ENV_MODE, 'ok')
  setEnv(ENV_PREFIX, prefixDir)
  setEnv(ENV_ARGV, argvFile)
  await rm(prefixDir, { recursive: true, force: true })
  await rm(argvFile, { force: true })
})

/** 用真实服务 + 真实 job-runner 组装（只替换三个「外部事实」注入点） */
function createHarness(): { deps: OnboardingDeps; events: OnboardingEvent[] } {
  const events: OnboardingEvent[] = []
  const deps: OnboardingDeps = {
    platform: process.platform,
    env: process.env,
    // 假 prefix 里有 pi 文件就算装好（真实 locator 会跑 --version / RPC，这里不需要）
    locatePi: () =>
      Promise.resolve(
        existsSync(piPath)
          ? { state: 'ok', version: '1.7.0', path: piPath }
          : { state: 'missing', message: '找不到 pi' }
      ),
    probeNode: () => Promise.resolve({ path: process.execPath, source: 'path' }),
    resolveNpm: () => Promise.resolve(npmCommand),
    readNpmPrefix: () => Promise.resolve(prefixDir),
    readState: () => Promise.resolve(undefined),
    writeState: () => Promise.resolve(),
    emit: (event) => {
      events.push(event)
    }
  }
  return { deps, events }
}

function logLines(events: OnboardingEvent[]): string[] {
  return events.flatMap((event) => (event.phase === 'log' ? [event.line] : []))
}

describe('onboarding 安装链路（I48-1 / I48-2）', () => {
  it('I48-1：missingPi → 真实 npm 子进程 → 复检 → ready，且 argv 逐项等于 [i, -g, --ignore-scripts, <pin>]', async () => {
    const { deps, events } = createHarness()
    const service = createOnboardingService(deps)

    const result = await service.start({ kind: 'pi' })

    expect(result.accepted).toBe(true)
    expect(result.state).toBe('ready')
    expect(result.message).toContain('已安装')

    // 「装上了」的唯一证据：假 npm 真的被 spawn 并把 pi 写到了 prefix 目录
    expect(existsSync(piPath)).toBe(true)
    const argv = JSON.parse(await readFile(argvFile, 'utf8')) as string[]
    expect(argv).toEqual(piInstallArgs())
    expect(argv).toEqual(['i', '-g', '--ignore-scripts', PINNED_PI_PACKAGE])

    // 事件：started → 若干 log → step-done → done
    const phases = events.map((event) => event.phase)
    expect(phases).toContain('started')
    expect(phases).toContain('done')
    expect(phases).not.toContain('failed')

    // 日志已剥 ANSI + 脱敏（npm 输出里那条 `token=...` 必须变成 [redacted]）
    const lines = logLines(events)
    expect(lines).toContain('added 1 package')
    expect(lines).toContain('[redacted]')
    expect(JSON.stringify(events)).not.toContain(ESC)
    expect(JSON.stringify(events)).not.toContain('supersecrettoken')

    // 装完不忙（会话创建的门禁随之解除）
    expect(service.isRunning()).toBe(false)
  })

  it('I48-2：假 npm 退出 1 → failed，日志行存在且不含 ANSI / 密钥', async () => {
    setEnv(ENV_MODE, 'fail')
    const { deps, events } = createHarness()
    const service = createOnboardingService(deps)

    const result = await service.start({ kind: 'pi' })

    expect(result.accepted).toBe(true)
    expect(result.state).toBe('failed')
    expect(result.message).toContain('退出码 1')
    expect(result.manualCommand).toBe(`npm i -g --ignore-scripts ${PINNED_PI_PACKAGE}`)

    // 日志尾部带出去的是清洗后的内容
    expect(result.logTail).toContain('npm ERR! network unreachable')
    expect(result.logTail).not.toContain(ESC)
    expect(result.logTail).not.toContain('supersecrettoken')

    const lines = logLines(events)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.some((line) => line.includes('npm ERR!'))).toBe(true)
    expect(events.map((event) => event.phase)).toContain('failed')

    // 失败不得把 pi 当成装好了
    expect(existsSync(piPath)).toBe(false)
  })
})
