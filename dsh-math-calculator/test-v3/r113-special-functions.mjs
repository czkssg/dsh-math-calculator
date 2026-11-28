/** 特殊函数：非整数 Gamma 的浮点回退（2026-11-29）。
 *
 * 背景：引擎固定 BigNumber 64 位，mathjs 的 gamma/factorial 在 BigNumber 下
 * 只接受整数 —— `gamma(0.5)` 报「Integer BigNumber expected」，但数学上 Γ(0.5)=√π。
 *
 * 修法：捕获这条错误 → 用浮点实例重算 → notice 标注「双精度，约 15 位」。
 * 这一套同时守护两条不能退化的性质：整数 Gamma 仍精确、大数精度不受影响。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-gamma-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const tool = toolMod.mathExecuteTool

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
const run = (expression) => tool.execute({ operation: 'evaluate', expression }, {})
const near = (r, expected, tol) => {
  const text = String(r.result ?? '')
  const value = Number.parseFloat(text.replace(/,/g, ''))
  return Number.isFinite(value) && Math.abs(value - expected) <= tol
}

try {
  console.log('-- 1. 非整数 Gamma（此前直接报内部错误）--')
  {
    const half = await run('gamma(0.5)')
    assert('Γ(0.5) 可算', half.ok === true, JSON.stringify(half.error || '').slice(0, 100))
    assert('Γ(0.5) ≈ √π', near(half, Math.sqrt(Math.PI), 1e-7), String(half.result).slice(0, 40))
    assert('notice 交代精度', /双精度|15 位/.test(String(half.notice || '')), String(half.notice || '').slice(0, 60))
    const threeHalves = await run('gamma(1.5)')
    assert('Γ(1.5) ≈ √π/2', threeHalves.ok === true && near(threeHalves, Math.sqrt(Math.PI) / 2, 1e-7), String(threeHalves.result).slice(0, 40))
    const neg = await run('gamma(-0.5)')
    assert('Γ(-0.5) ≈ -2√π', neg.ok === true && near(neg, -2 * Math.sqrt(Math.PI), 1e-6), String(neg.result).slice(0, 40))
  }

  console.log('-- 2. 整数 Gamma 仍走精确路径（不能退化）--')
  {
    const five = await run('gamma(5)')
    assert('Γ(5) = 24', five.ok === true && /^24/.test(String(five.result)), String(five.result).slice(0, 30))
    assert('整数路径不弹浮点提示', !/双精度/.test(String(five.notice || '')), String(five.notice || '').slice(0, 40))
  }

  console.log('-- 3. 大数精度与错误语义不受影响（回归）--')
  {
    const big = await run('10^20+5')
    assert('10^20+5 仍精确到个位', big.ok === true && /0000000005/.test(String(big.result).replace(/,/g, '')), String(big.result).slice(0, 50))
    const inf = await run('1/0')
    assert('1/0 仍报 non_finite', inf.ok === false && inf.error && inf.error.type === 'non_finite', JSON.stringify(inf.error || '').slice(0, 80))
  }
} catch (e) {
  fails.push('套件异常: ' + e.message)
  console.log('  FAIL 套件异常 :: ' + e.message)
}

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  · ' + f); process.exitCode = 1 }
process.exit(fails.length > 0 ? 1 : 0)
