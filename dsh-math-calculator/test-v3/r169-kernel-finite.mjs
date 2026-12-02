// r169：内核 linalg 非有限结果（行列式/范数/奇异值溢出）必须报错而非吐裸 inf
// 背景：一次性大压测发现 500×500 随机矩阵 det 直接返回字符串 "inf"（数值正确但不可用，
// 且 inf 作为 value 会误导调用方）。修复后 det/norm/svd 结果非有限时抛 DOMAIN_ERROR 并给建议。
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r169-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const K = (c, e) => ({ operation: 'kernel', capability: c, ...e })
function mat(n) { const a = []; let s = 12345; const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff }; for (let i = 0; i < n; i++) { const row = []; for (let j = 0; j < n; j++) row.push(+(rnd() * 10 - 5).toFixed(4)); a.push(row) } return a }
let pass = 0, fail = 0
function assert(name, cond) { if (cond) { pass++; console.log('  ok   ' + name) } else { fail++; console.log('  FAIL ' + name) } }
async function run(args) { try { return await tool.execute(args, {}) } catch (e) { return { ok: false, error: { message: String(e && e.message) } } } }

// 静态：源码含三处非有限检查与报错文案
const src = readFileSync(join(root, 'kernel', 'localmath_kernel.py'), 'utf8')
assert('源码 det 溢出检查', /行列式数值溢出/.test(src) && /np\.isfinite\(value\)/.test(src))
assert('源码 norm 溢出检查', /范数数值溢出/.test(src))
assert('源码 svd 溢出检查', /奇异值数值溢出/.test(src))

// 行为：小矩阵正常返回
const det2 = await run(K('linalg', { op: 'det', matrix: [[1, 2], [3, 4]] }))
assert('det 2x2 正常且为 -2 附近', det2.ok === true && /-2\.0/.test(String(det2.result)))
const norm = await run(K('linalg', { op: 'norm', matrix: [[3, 4], [0, 0]] }))
assert('norm 2x2 正常且为 5', norm.ok === true && /\b5(\.0)?\b/.test(String(norm.result)))
const svd = await run(K('linalg', { op: 'svd', matrix: [[1, 0], [0, 2]] }))
assert('svd 2x2 正常且含 2 与 1', svd.ok === true && /2/.test(String(svd.result)) && /1/.test(String(svd.result)))

// 行为：500×500 det 溢出必须报错且提示溢出，不再返回裸 inf
const det500 = await run(K('linalg', { op: 'det', matrix: mat(500) }))
assert('det 500x500 报 ok=false', det500.ok === false)
assert('det 500x500 错误含「溢出」', /溢出/.test(String(det500.error && det500.error.message)))
assert('det 500x500 不再返回裸 inf 字符串', !/^\s*inf\s*$/i.test(String(det500.result == null ? '' : det500.result)))

console.log('\n通过 ' + pass + '，失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)
