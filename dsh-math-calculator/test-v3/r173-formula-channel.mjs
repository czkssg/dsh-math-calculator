/**
 * r173 — 公式通道的矩阵出口 + help 里的 formula→formula 模板
 *
 * 背景：leontief_inverse 是全库唯一返回矩阵的公式，而公式通道只回标量；
 * 以前只报一句「请用 operation:matrix」，没人说得清矩阵从哪来。
 * 另外 algebrite 求逆会把浮点截到 6 位并以省略号收尾，剥掉后静默丢精度。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_MATH_CALC_LOG = 'off'
const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r173-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const run = (args) => tool.execute(args, {})

let pass = 0
const fails = []
const check = (name, cond, detail) => {
  if (cond) { pass += 1; return }
  fails.push(name + (detail === undefined ? '' : ' — ' + String(detail)))
}

// ── 1. 矩阵通道：默认系数就是 leontief 的 (I-A) ──
const m = await run({ operation: 'matrix', matrix: [[0.8, -0.1], [-0.15, 0.75]] })
check('matrix 调用成功', m.ok === true, m.ok)
const inv = m.value && m.value.inverse
check('value.inverse 是 2×2', Array.isArray(inv) && inv.length === 2 && inv[0].length === 2)
check('逆矩阵 [0][0] ≈ 1.282051282051282', Math.abs(inv[0][0] - 1.282051282051282) < 1e-12, inv[0][0])
check('逆矩阵 [0][1] ≈ 0.170940170940171', Math.abs(inv[0][1] - 0.1709401709401709) < 1e-12, inv[0][1])
check('逆矩阵 [1][0] ≈ 0.256410256410256', Math.abs(inv[1][0] - 0.2564102564102564) < 1e-12, inv[1][0])
check('逆矩阵 [1][1] ≈ 1.367521367521367', Math.abs(inv[1][1] - 1.3675213675213675) < 1e-12, inv[1][1])

// ── 2. 符号精确情形仍保留（整数逆不该退化成浮点近似） ──
const mi = await run({ operation: 'matrix', matrix: [[1, 2], [3, 4]] })
const invi = mi.value && mi.value.inverse
check('整数矩阵逆精确', JSON.stringify(invi) === JSON.stringify([[-2, 1], [1.5, -0.5]]), JSON.stringify(invi))

// ── 3. 公式通道报错要把出口说清楚 ──
const f = await run({ operation: 'formula', formula: 'leontief_inverse' })
check('leontief_inverse 仍拒绝返回矩阵', f.ok === false && f.error && f.error.type === 'invalid_argument')
const hint = String((f.error && f.error.hint) || '')
check('hint 点名 value.inverse', hint.includes('value.inverse'), hint)
check('hint 给出 operation:matrix 写法', hint.includes('operation:"matrix"'), hint)

// ── 4. help 里的 pipeline 模板要真的能跑 ──
const helpText = (await import('node:fs')).readFileSync(join(root, 'src/data/help.json'), 'utf8')
check('help 有「公式串公式（pipeline）」小节', helpText.includes('公式串公式（pipeline）'))
check('help 声明只认 value.result', helpText.includes('只认 value.result'))
check('help 声明不会代为除 100', helpText.includes('不会替你除 100'))

const pipe = await run({
  operation: 'pipeline',
  workflow: [
    { as: 'i1', op: 'formula', args: { formula: 'inflation_from_money_growth', params: { money_growth: 0.15, output_growth: 0.03 } } },
    { as: 'pp', op: 'formula', args: { formula: 'purchasing_power', params: { P: 1000, inflation: '{{i1.value.result}}', years: 10 } } },
  ],
})
const steps = pipe.value && pipe.value.steps
check('模板链路可执行', pipe.ok === true, pipe.ok ? '' : JSON.stringify(pipe.error))
const stepList = Array.isArray(steps) ? steps : []
const first = stepList.find((s) => s && s.step === 'i1')
const second = stepList.find((s) => s && s.step === 'pp')
const inflation = first && first.value && first.value.result
check('第一步给出 12（百分数口径）', Math.abs(Number(inflation) - 12) < 1e-9, inflation)
const pp = second && second.value && second.value.result
check('第二步按原样接会得到极小值（口径没被自动修正）', Number(pp) < 1e-6, pp)
check('模板链路给出 100 倍口径警告', Array.isArray(pipe.value.warnings) && pipe.value.warnings.length === 1 && String(pipe.value.warnings[0]).includes('口径不一致'), JSON.stringify(pipe.value && pipe.value.warnings))

// 换成小数口径则恢复正常量级
const pipeOk = await run({
  operation: 'pipeline',
  workflow: [
    { as: 'p', op: 'evaluate', args: { expression: '0.12' } },
    { as: 'pp', op: 'formula', args: { formula: 'purchasing_power', params: { P: 1000, inflation: '{{p.value}}', years: 10 } } },
  ],
})
const okStep = pipeOk.value && (pipeOk.value.steps || []).find((s) => s && s.step === 'pp')
check('小数口径串联无警告', Array.isArray(pipeOk.value.warnings) && pipeOk.value.warnings.length === 0)
check('小数口径结果 ≈ 321.97', Math.abs(Number(okStep.value.result) - 321.9732365906962) < 1e-6, okStep && okStep.value && okStep.value.result)

console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f2 of fails) console.log('  FAIL: ' + f2) }
process.exit(0)