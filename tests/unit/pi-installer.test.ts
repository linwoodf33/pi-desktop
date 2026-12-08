import { describe, expect, it } from 'vitest'

import type { JobChild, JobExitInfo } from '../../src/main/services/job-runner'
import {
  PINNED_PI_PACKAGE,
  PINNED_PI_VERSION,
  PI_INSTALL_ARGS_PREFIX,
  buildNpmCommandSpec,
  piCandidatesForPrefix,
  piInstallArgs,
  readNpmGlobalPrefix,
  resolveNpmExecutable
} from '../../src/main/services/pi-installer'

/**
 * A48 S2：npm 定位 / argv / prefix 探测的纯函数层。
 *
 * 这里**不 spawn 任何真实进程**：spawn 由 `FakeChild` 承担，文件系统由注入的
 * `fileExists` / `listDir` / `readText` 承担。真实 npm 一律不跑（开发机上已装好 pi，
 * 真装一遍会污染 `%APPDATA%\\npm`）。
 */

/* ------------------------------------------------------------------ *
 * 假子进程（与 job-runner 的订阅式契约对齐）
 * ------------------------------------------------------------------ */

interface FakeChild extends JobChild {
  stdout(text: string): void
  exit(code: number | null): void
}

function createFakeChild(): FakeChild {
  const out: ((chunk: string) => void)[] = []
  const exits: ((info: JobExitInfo) => void)[] = []
  let done = false
  return {
    pid: 4242,
    onStdout: (listener) => {
      out.push(listener)
    },
    onStderr: () => {},
    onError: () => {},
    onExit: (listener) => {
      exits.push(listener)
    },
    kill: () => {},
    stdout: (text) => {
      for (const listener of out) listener(text)
    },
    exit: (code) => {
      if (done) return
      done = true
      for (const listener of exits) listener({ code, signal: null })
    }
  }
}

/* ------------------------------------------------------------------ *
 * resolveNpmExecutable
 * ------------------------------------------------------------------ */

describe('resolveNpmExecutable', () => {
  it('Windows：优先取 node.exe 旁边的 npm.cmd（绝对路径，不依赖 PATH）', () => {
    const nodePath = 'C:\\Program Files\\nodejs\\node.exe'
    const npmPath = 'C:\\Program Files\\nodejs\\npm.cmd'
    const resolved = resolveNpmExecutable(
      'win32',
      nodePath,
      { PATH: '' },
      (path) => path === npmPath,
      () => []
    )
    expect(resolved).toBe(npmPath)
  })

  it('Windows：目录里是 NPM.CMD（大小写不同）也能命中', () => {
    const dir = 'C:\\nodejs'
    // 只让 listDir 暴露实际大小写（模拟 fileExists 大小写敏感的实现也能被兜底救回来）
    const resolved = resolveNpmExecutable(
      'win32',
      `${dir}\\node.exe`,
      { PATH: '' },
      (path) => path === `${dir}\\NPM.CMD`,
      (path) => (path === dir ? ['NPM.CMD'] : [])
    )
    expect(resolved).toBe(`${dir}\\NPM.CMD`)
  })

  it('Windows：node 目录不存在时退回 PATH', () => {
    const resolved = resolveNpmExecutable(
      'win32',
      'C:\\gone\\node.exe',
      { PATH: 'D:\\tools' },
      (path) => path === 'D:\\tools\\npm.cmd',
      () => []
    )
    expect(resolved).toBe('D:\\tools\\npm.cmd')
  })

  it('路径与 PATH 都没有 → undefined（不猜）', () => {
    expect(
      resolveNpmExecutable(
        'win32',
        'C:\\gone\\node.exe',
        { PATH: 'D:\\empty' },
        () => false,
        () => []
      )
    ).toBeUndefined()
  })

  it('POSIX：取 node 旁边的无扩展名 npm', () => {
    const resolved = resolveNpmExecutable(
      'linux',
      '/usr/local/bin/node',
      { PATH: '' },
      (path) => path === '/usr/local/bin/npm',
      () => []
    )
    expect(resolved).toBe('/usr/local/bin/npm')
  })
})

/* ------------------------------------------------------------------ *
 * argv（防注入的构造层）
 * ------------------------------------------------------------------ */

describe('piInstallArgs / buildNpmCommandSpec', () => {
  it('argv 逐项等于 [i, -g, --ignore-scripts, <pin>]，且 pin 不是 latest', () => {
    expect(piInstallArgs()).toEqual([
      'i',
      '-g',
      '--ignore-scripts',
      `@earendil-works/pi-coding-agent@${PINNED_PI_VERSION}`
    ])
    expect(piInstallArgs()).toEqual([...PI_INSTALL_ARGS_PREFIX, PINNED_PI_PACKAGE])
    expect(PINNED_PI_PACKAGE).not.toContain('latest')
  })

  it('Windows 的 npm.cmd 走 node shim：command = node.exe，参数仍是数组', () => {
    const npmCommand = 'C:\\Program Files\\nodejs\\npm.cmd'
    const scriptPath = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
    const nodePath = 'C:\\Program Files\\nodejs\\node.exe'

    const spec = buildNpmCommandSpec({
      npmCommand,
      args: piInstallArgs(),
      platform: 'win32',
      nodePath,
      fileExists: (path) => path === scriptPath || path === nodePath,
      readText: () =>
        '@ECHO off\nendLocal & "%_prog%"  "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*\n'
    })

    expect(spec.command).toBe(nodePath)
    expect(spec.prefixArgs).toEqual([scriptPath])
    expect(spec.args).toEqual(piInstallArgs())
    // 关键：没有 commandLine —— 参数是数组，不经 shell 解析
    expect(spec.commandLine).toBeUndefined()
  })

  it('解析不到 shim 时退回 cmd.exe，但参数仍逐个校验（不拼串）', () => {
    const npmCommand = 'C:\\tools\\npm.cmd'
    const spec = buildNpmCommandSpec({
      npmCommand,
      args: piInstallArgs(),
      platform: 'win32',
      fileExists: () => false,
      readText: () => ': just a stub\n'
    })

    expect(spec.command).toBe('cmd.exe')
    expect(spec.prefixArgs).toEqual(['/d', '/s', '/c'])
    expect(spec.windowsVerbatimArguments).toBe(true)
    expect(spec.args).toEqual(piInstallArgs())
    const commandLine = spec.commandLine
    if (commandLine === undefined) throw new Error('应存在 commandLine')
    expect(commandLine(['i', '-g'])).toContain('npm.cmd')
    // 实参校验仍生效：引号 / % 直接拒绝，绝不拼接
    expect(() => commandLine(['i', 'a"b'])).toThrow()
    expect(() => commandLine(['i', '%PATH%'])).toThrow()
  })

  it('POSIX：直接执行 npm，参数是数组', () => {
    const spec = buildNpmCommandSpec({
      npmCommand: '/usr/local/bin/npm',
      args: piInstallArgs(),
      platform: 'linux'
    })
    expect(spec).toEqual({
      command: '/usr/local/bin/npm',
      args: piInstallArgs(),
      windowsHide: true
    })
  })
})

describe('piCandidatesForPrefix', () => {
  it('Windows 给 pi.cmd / pi.exe，POSIX 给 pi；空 prefix 给空数组', () => {
    expect(piCandidatesForPrefix('C:\\Users\\me\\AppData\\Roaming\\npm', 'win32')).toEqual([
      'C:\\Users\\me\\AppData\\Roaming\\npm\\pi.cmd',
      'C:\\Users\\me\\AppData\\Roaming\\npm\\pi.exe'
    ])
    expect(piCandidatesForPrefix('/usr/local', 'linux')).toEqual(['/usr/local/pi'])
    expect(piCandidatesForPrefix('   ', 'win32')).toEqual([])
  })
})

describe('readNpmGlobalPrefix', () => {
  it('读到绝对路径行就返回（忽略 npm 的警告行）', async () => {
    const child = createFakeChild()
    const promise = readNpmGlobalPrefix('C:\\nodejs\\npm.cmd', {
      platform: 'win32',
      nodePath: 'C:\\nodejs\\node.exe',
      fileExists: () => true,
      readText: () => '"%_prog%" "%dp0%\\npm-cli.js" %*',
      spawnImpl: () => child
    })
    child.stdout('npm WARN config foo\nC:\\Users\\me\\AppData\\Roaming\\npm\n')
    child.exit(0)
    await expect(promise).resolves.toBe('C:\\Users\\me\\AppData\\Roaming\\npm')
  })

  it('退出码非零 / 没有绝对路径 → undefined（这条探测失败不算安装失败）', async () => {
    const failing = createFakeChild()
    const first = readNpmGlobalPrefix('npm', {
      platform: 'linux',
      spawnImpl: () => failing
    })
    failing.exit(1)
    await expect(first).resolves.toBeUndefined()

    const relative = createFakeChild()
    const second = readNpmGlobalPrefix('npm', {
      platform: 'linux',
      spawnImpl: () => relative
    })
    relative.stdout('not-an-absolute-path\n')
    relative.exit(0)
    await expect(second).resolves.toBeUndefined()
  })
})
