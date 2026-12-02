#!/usr/bin/env node
/**
 * r170：内置 Python 内核 runtime 守护
 * - 静态：manifest 常量自洽、下载校验/sha校验/staging 原子替换存在、index.ts 提醒接线、client 优先内置
 * - 行为：平台标签映射、runtimePythonPath 定位、ensureKernelRuntime 的 disabled/present、resolveKernelLaunch 优先级
 */
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const src = (p) => readFileSync(join(root, 'src', p), 'utf8')
let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log('FAIL ' + msg) } }
const eq = (a, b, msg) => ok(a === b, msg + '（实际 ' + String(a) + ' ≠ 期望 ' + String(b) + '）')

const runtimeTs = src('features/kernel/runtime.ts')
const clientTs = src('features/kernel/client.ts')
const indexTs = src('index.ts')
const manifestTs = src('features/kernel/runtime-manifest.ts')

// ── 静态 ──
ok(runtimeTs.includes('actualSha !== KERNEL_RUNTIME.sha256'), 'A1 sha256 校验存在')
ok(runtimeTs.includes('actualSize !== KERNEL_RUNTIME.size'), 'A2 字节数校验存在')
ok(runtimeTs.includes('renameSync(staging, root)'), 'A3 staging 原子替换存在')
ok(runtimeTs.includes("=== 'win32' ? 'win'"), 'A4 平台标签有 win32→win 映射')
ok(runtimeTs.includes("=== '0'"), 'A5 AUTO_FETCH=0 开关存在')

const shaMatch = manifestTs.match(/sha256:\s*'([0-9a-f]{64})'/)
ok(shaMatch !== null, 'A6 manifest sha256 是 64 位 hex')
ok(/platform:\s*'win-x64'/.test(manifestTs) || manifestTs.includes("platform: 'win-x64'"), 'A7 manifest platform 为 win-x64')
ok(/size:\s*\d{6,}/.test(manifestTs), 'A8 manifest size 为具体字节数')
ok(manifestTs.includes('github.com'), 'A9 urls 含 GitHub Releases')
ok(manifestTs.includes('ghproxy'), 'A10 urls 含 ghproxy 镜像回退')

ok(indexTs.includes('正在后台下载内置 Python 内核'), 'A11 index 含下载开始提醒')
ok(indexTs.includes('内置 Python 内核已就绪'), 'A12 index 含下载成功提醒')
ok(indexTs.includes('内置内核下载失败'), 'A13 index 含下载失败提醒')
ok(indexTs.includes('DSH_MATH_CALC_AUTO_FETCH'), 'A14 index 检查关闭开关')
ok(indexTs.includes('ensureKernelRuntime()'), 'A15 index 调用 ensureKernelRuntime')

ok(clientTs.includes("from './runtime.js'"), 'A16 client 引用 runtime')
ok(/resolveKernelLaunch[\s\S]{0,400}runtimePythonPath\(\)/.test(clientTs), 'A17 resolveKernelLaunch 优先内置 runtime')

// ── 行为 ──
const runtimeMod = await import(pathToFileURL(join(root, 'lib', 'features', 'kernel', 'runtime.js')).href)
const clientMod = await import(pathToFileURL(join(root, 'lib', 'features', 'kernel', 'client.js')).href)

eq(runtimeMod.runtimePlatform(), 'win-x64', 'B1 平台标签映射为 win-x64')

const tmp = join(tmpdir(), 'dsh-mc-r170-' + String(process.pid))
const rtDir = join(tmp, 'rt')
const savedDir = process.env['DSH_MATH_CALC_RUNTIME_DIR']
const savedAuto = process.env['DSH_MATH_CALC_AUTO_FETCH']
const savedPy = process.env['LOCALMATH_PYTHON']
process.env['DSH_MATH_CALC_RUNTIME_DIR'] = rtDir
delete process.env['DSH_MATH_CALC_AUTO_FETCH']
delete process.env['LOCALMATH_PYTHON']

try {
  eq(runtimeMod.runtimePythonPath(), null, 'B2 无 runtime 目录时 runtimePythonPath 为 null')

  mkdirSync(join(rtDir, 'py'), { recursive: true })
  writeFileSync(join(rtDir, 'py', 'python.exe'), '')
  eq(runtimeMod.runtimePythonPath(), join(rtDir, 'py', 'python.exe'), 'B3 有 python.exe 时返回该路径')

  // 已就绪时 ensureKernelRuntime 直接 present
  const present = await runtimeMod.ensureKernelRuntime()
  eq(present.status, 'present', 'B4 已就绪时 status=present')
  eq(present.python, join(rtDir, 'py', 'python.exe'), 'B5 present 返回 python 路径')

  // 内置就绪时启动命令用内置
  eq(clientMod.resolveKernelLaunch().command, join(rtDir, 'py', 'python.exe'), 'B6 内置就绪时启动命令用内置 python')

  // 清掉 runtime + 设关闭开关 → disabled
  rmSync(rtDir, { recursive: true, force: true })
  process.env['DSH_MATH_CALC_AUTO_FETCH'] = '0'
  const disabled = await runtimeMod.ensureKernelRuntime()
  eq(disabled.status, 'disabled', 'B7 AUTO_FETCH=0 时 status=disabled')
  eq(disabled.python, null, 'B8 disabled 时无 python')

  // 无内置 + 有 LOCALMATH_PYTHON → 用环境变量
  delete process.env['DSH_MATH_CALC_AUTO_FETCH']
  process.env['LOCALMATH_PYTHON'] = 'C:\\fake\\python.exe'
  eq(clientMod.resolveKernelLaunch().command, 'C:\\fake\\python.exe', 'B9 无内置时用 LOCALMATH_PYTHON')
} finally {
  if (savedDir === undefined) delete process.env['DSH_MATH_CALC_RUNTIME_DIR']
  else process.env['DSH_MATH_CALC_RUNTIME_DIR'] = savedDir
  if (savedAuto === undefined) delete process.env['DSH_MATH_CALC_AUTO_FETCH']
  else process.env['DSH_MATH_CALC_AUTO_FETCH'] = savedAuto
  if (savedPy === undefined) delete process.env['LOCALMATH_PYTHON']
  else process.env['LOCALMATH_PYTHON'] = savedPy
  rmSync(tmp, { recursive: true, force: true })
}

console.log('通过 ' + String(pass) + '，失败 ' + String(fail))
process.exit(fail === 0 ? 0 : 1)
