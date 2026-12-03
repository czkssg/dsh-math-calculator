/**
 * 内核环境自检：Python 版本、numpy/scipy/sympy 是否可导入、能否跑通一次 health 握手。
 *
 * 内核以源码分发（kernel/localmath_kernel.py），**不打包成可执行文件**。
 * PyInstaller 单文件在真实机器上会被杀毒软件拦截——实测同一个 exe 有时能建临时目录、
 * 有时直接报 Could not create temporary directory，60 MB 的自解压执行文件特征也太可疑。
 * 所以这里只检查环境，不产物件。
 *
 * 用法：npm run kernel:setup（加 --json 输出机器可读结果）
 *
 * @module dsh-math-calculator/scripts/setup-kernel
 */

import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

/** 内核脚本位置。 */
export const KERNEL_SCRIPT = join(root, 'kernel', 'localmath_kernel.py')

/** 一次调用同时拿到 Python 版本与三个包的版本，避免三次进程启动。 */
const PROBE_CODE = [
  'import json, sys',
  'info = {"python": sys.version.split()[0], "packages": {}}',
  'for name in ("numpy", "scipy", "sympy", "networkx"):',
  '    try:',
  '        module = __import__(name)',
  '        info["packages"][name] = str(getattr(module, "__version__", "?"))',
  '    except Exception:',
  '        info["packages"][name] = None',
  'print(json.dumps(info))',
].join('\n')

/** 内核必需的第三方包。 */
const REQUIRED = ['numpy', 'scipy', 'sympy', 'networkx']

/** 解释器命令：LOCALMATH_PYTHON 可覆盖（多版本共存时指定 3.10+ 的那个）。 */
function pythonCommand() {
  return process.env['LOCALMATH_PYTHON'] ?? 'python'
}

/** 取主次版本号；不认识时返回 null。 */
function parseVersion(version) {
  const matched = /^(\d+)\.(\d+)/.exec(String(version ?? '').trim())
  return matched === null ? null : { major: Number(matched[1]), minor: Number(matched[2]) }
}

/**
 * 探测本机内核环境。
 *
 * @returns 解释器名、版本、三个包的版本、缺哪些包、总体是否可用
 */
export function probeKernelEnvironment() {
  const python = pythonCommand()
  const base = {
    python,
    found: false,
    version: null,
    packages: { numpy: null, scipy: null, sympy: null, networkx: null },
    missing: REQUIRED.slice(),
    ok: false,
    error: null,
  }
  const result = spawnSync(python, ['-c', PROBE_CODE], { encoding: 'utf8', timeout: 30000 })
  if (result.error !== undefined) {
    return { ...base, error: '启动 ' + python + ' 失败：' + result.error.message }
  }
  if (result.status !== 0) {
    const lines = String(result.stderr ?? '').trim().split('\n')
    const detail = lines.length === 0 ? '' : lines[lines.length - 1]
    return { ...base, error: '解释器退出码 ' + String(result.status) + (detail === '' ? '' : '：' + detail) }
  }
  let parsed
  try {
    parsed = JSON.parse(String(result.stdout ?? '').trim())
  } catch {
    return { ...base, error: '探测脚本的输出不是 JSON' }
  }
  const rawPackages = parsed.packages ?? {}
  const packages = {
    numpy: rawPackages.numpy ?? null,
    scipy: rawPackages.scipy ?? null,
    sympy: rawPackages.sympy ?? null,
    networkx: rawPackages.networkx ?? null,
  }
  const missing = REQUIRED.filter((name) => packages[name] === null)
  const version = typeof parsed.python === 'string' ? parsed.python : null
  const number = parseVersion(version)
  const versionOk = number !== null && (number.major > 3 || (number.major === 3 && number.minor >= 10))
  return {
    python,
    found: true,
    version,
    packages,
    missing,
    ok: versionOk && missing.length === 0,
    error: versionOk ? null : '内核需要 Python 3.10 及以上，当前 ' + String(version),
  }
}

/**
 * 直接给内核发一条 health，验证脚本本身能跑通（不只是依赖装好了）。
 *
 * @returns 内核自报的 ok、契约版本、Python 版本
 */
export function probeKernelHealth() {
  const python = pythonCommand()
  const request = '{"jsonrpc":"2.0","id":1,"method":"kernel.health"}\n'
  const result = spawnSync(python, [KERNEL_SCRIPT], { input: request, encoding: 'utf8', timeout: 60000 })
  if (result.error !== undefined) {
    return { ok: false, contract: null, python: null, error: result.error.message }
  }
  const lines = String(result.stdout ?? '').trim().split('\n').filter((line) => line !== '')
  const line = lines.length === 0 ? '' : lines[lines.length - 1]
  let parsed
  try {
    parsed = JSON.parse(line)
  } catch {
    const detail = String(result.stderr ?? '').trim().split('\n').slice(-2).join(' ')
    return { ok: false, contract: null, python: null, error: '内核没有返回可解析的 JSON' + (detail === '' ? '' : '：' + detail) }
  }
  const body = parsed.result ?? {}
  return {
    ok: body.ok === true,
    contract: typeof body.contract === 'string' ? body.contract : null,
    python: typeof body.python === 'string' ? body.python : null,
    error: null,
  }
}

/** 给人看的诊断报告。 */
function formatReport(env, health) {
  const lines = ['[setup-kernel] 解释器：' + env.python]
  if (!env.found) {
    lines.push('  ✗ ' + String(env.error))
    lines.push('  装 Python 3.10+：winget install -e --id Python.Python.3.12（或 python.org 下载）')
    lines.push('  不装也能用插件内置的 914 条公式，只是内核类能力（55 个）不可用。')
    return lines
  }
  lines.push('  ✓ Python ' + String(env.version))
  for (const name of REQUIRED) {
    const version = env.packages[name]
    lines.push((version === null ? '  ✗ ' : '  ✓ ') + name + (version === null ? '（未安装）' : ' ' + version))
  }
  if (env.missing.length > 0) {
    lines.push('  安装缺的包：' + env.python + ' -m pip install ' + env.missing.join(' '))
  }
  if (env.error !== null && env.missing.length === 0) lines.push('  ✗ ' + String(env.error))
  if (health.ok) {
    lines.push('  ✓ 内核握手成功，契约 ' + String(health.contract) + '，Python ' + String(health.python))
  } else {
    lines.push('  ✗ 内核握手失败：' + String(health.error))
  }
  if (!env.ok || !health.ok) lines.push('  内核不可用时插件会回退内置能力，并在结果里说明。')
  return lines
}

/** 直接执行时的入口。 */
function main() {
  const json = process.argv.includes('--json')
  const env = probeKernelEnvironment()
  const health = env.found ? probeKernelHealth() : { ok: false, contract: null, python: null, error: '解释器不可用' }
  if (json) {
    console.log(JSON.stringify({ env, health }, null, 2))
  } else {
    console.log(formatReport(env, health).join('\n'))
  }
  process.exitCode = env.ok && health.ok ? 0 : 1
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
