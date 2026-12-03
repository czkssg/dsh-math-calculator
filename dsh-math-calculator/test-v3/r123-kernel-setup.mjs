/**
 * r123：内核环境自检与启动方式。
 *
 * 内核走源码分发（不打包 exe），所以这里守护三件事：
 * 1. scripts/setup-kernel.mjs 的探测结果是否与真实环境一致（能区分「没装 Python」与「装了但缺包」）；
 * 2. 插件客户端只用 python + 脚本启动，且 LOCALMATH_PYTHON 能覆盖解释器；
 * 3. 契约版本握手（主版本相同即兼容）的边界。
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
process.env['DSH_MATH_CALC_HOME'] = mkdtempSync(join(tmpdir(), 'r123-'))

const setupMod = await import(pathToFileURL(join(root, 'scripts', 'setup-kernel.mjs')).href)
const clientMod = await import(pathToFileURL(join(root, 'lib', 'features', 'kernel', 'client.js')).href)

let passed = 0
const failures = []
function assert(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log('  ok   ' + name)
  } else {
    failures.push(name + (detail === undefined ? '' : ' :: ' + String(detail)))
    console.log('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail)))
  }
}

const env = setupMod.probeKernelEnvironment()
console.log('probe: ' + JSON.stringify(env))

if (!env.found) {
  console.log('  skip 本机没有可用的 python，跳过在线断言')
  console.log('\n通过 ' + passed + '，失败 ' + failures.length + '，跳过 1 组')
  process.exit(failures.length === 0 ? 0 : 1)
}

assert('探测到 Python 且版本可解析', /^\d+\.\d+/.test(String(env.version)), env.version)
assert('依赖齐全时 ok 为 true', env.ok === true && env.missing.length === 0, JSON.stringify(env.missing))
assert('四个包都报出版本号', ['numpy', 'scipy', 'sympy', 'networkx'].every((name) => typeof env.packages[name] === 'string'), JSON.stringify(env.packages))

const original = process.env['LOCALMATH_PYTHON']
process.env['LOCALMATH_PYTHON'] = 'definitely-missing-python-xyz-123'
const missingEnv = setupMod.probeKernelEnvironment()
assert('解释器不存在时报 found=false 而不是抛错', missingEnv.found === false && missingEnv.ok === false)
assert('解释器不存在时给出 error 说明', typeof missingEnv.error === 'string' && missingEnv.error.length > 0, String(missingEnv.error))
assert('解释器不存在时四个包都算缺', missingEnv.missing.length === 4, JSON.stringify(missingEnv.missing))

const missingLaunch = clientMod.resolveKernelLaunch()
assert('LOCALMATH_PYTHON 覆盖启动命令', missingLaunch.command === 'definitely-missing-python-xyz-123', missingLaunch.command)
assert('启动参数是内核脚本', missingLaunch.args.length === 1 && missingLaunch.args[0].endsWith('localmath_kernel.py'), JSON.stringify(missingLaunch.args))

if (original === undefined) delete process.env['LOCALMATH_PYTHON']
else process.env['LOCALMATH_PYTHON'] = original

// 内置运行时（本机若已下载）会压过系统 python，所以先把 runtime 目录指到空目录，
// 才能验证「三档（LOCALMATH_PYTHON / 内置 / 系统）都落空时回落到 python」这一档。
process.env['DSH_MATH_CALC_RUNTIME_DIR'] = mkdtempSync(join(tmpdir(), 'r123-no-runtime-'))
const launch = clientMod.resolveKernelLaunch()
assert('三档都落空时回落到系统 python', launch.command === 'python', launch.command)

const health = setupMod.probeKernelHealth()
assert('直接握手返回 ok', health.ok === true, JSON.stringify(health))
assert('握手报告契约 1.1', health.contract === '1.1', String(health.contract))
assert('握手报告 Python 版本', /^3\./.test(String(health.python)), String(health.python))

assert('契约 1.1 与插件兼容', clientMod.contractCompatible('1.1') === true)
assert('契约 1.0 主版本相同也算兼容', clientMod.contractCompatible('1.0') === true)
assert('契约 2.0 不兼容', clientMod.contractCompatible('2.0') === false)
assert('缺契约字段时不兼容', clientMod.contractCompatible(undefined) === false)
assert('主版本号解析 1.10 得 1', clientMod.contractMajor('1.10') === '1')
assert('带前缀 v 的版本解析为 null', clientMod.contractMajor('v1.1') === null)

const live = await clientMod.kernelHealth()
assert('客户端健康检查通过', live.ok === true, JSON.stringify(live).slice(0, 120))
clientMod.shutdownKernel()

console.log('\n通过 ' + passed + '，失败 ' + failures.length)
process.exit(failures.length === 0 ? 0 : 1)
