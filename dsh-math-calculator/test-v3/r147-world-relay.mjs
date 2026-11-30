/**
 * r147 —— 世界参数接力（world → derivation）。
 *
 * 修的断点：以前先跑 world{planetMass:1.4} 再跑 derivation，后者直接按默认地球算（速比 22.5），
 * 且没有任何提示；作者以为「上一次的设定会被沿用」。
 *
 * 现在的契约（三条）：
 *   1. world 的 value.inputs 回显「作者真的写了的键」（不含默认填充值）；
 *   2. world 成功后把 inputs 记进当前工作区（WorkspaceData.world），并给提示；
 *   3. derivation 未显式传 world 时沿用工作区那份，并在 notice 声明来源；显式传参优先。
 *
 * 锚点取独立关系：行星大气逃逸速度 v = sqrt(2GM/R) ∝ sqrt(planetMass)，
 * 所以同一半径下「逃逸速度/热速度」随 sqrt(planetMass) 走——不用抄内核里的常数。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const home = mkdtempSync(join(tmpdir(), 'dsh-e2e-relay-'))
process.env.DSH_MATH_CALC_HOME = home
const root = 'D:/0cengxu/5/dsh-math-calculator'
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const run = (a) => tool.execute(a, {})
const rows = []
let pass = 0, fail = 0
function check(name, cond, detail) {
  if (cond) { pass++; rows.push('PASS ' + name) }
  else { fail++; rows.push('FAIL ' + name + ' :: ' + String(detail)) }
}
/** 从 derivation pipeline 的文本里取「逃逸速度/热速度」。 */
const ratio = (s) => {
  const m = String(s ?? '').match(/逃逸速度\/热速度\s*([0-9.]+)/)
  return m ? Number(m[1]) : null
}
const wsFile = (name) => join(home, 'workspaces', name + '.json')
const readWorld = (name) => {
  const p = wsFile(name)
  if (!existsSync(p)) return null
  try { return JSON.parse(readFileSync(p, 'utf8')).world } catch { return null }
}

// ── 1. inputs 回显 ──
let r = await run({ operation: 'world', planetMass: 1.4 })
check('world ok', r.ok === true, r.error && r.error.message)
const inputs = r.value && r.value.inputs
check('inputs 回显 planetMass=1.4', inputs && inputs.planetMass === 1.4, JSON.stringify(inputs))
check('inputs 不含未传的键', inputs && Object.keys(inputs).length === 1, JSON.stringify(inputs && Object.keys(inputs)))
check('notice 说明已记进工作区', typeof r.notice === 'string' && r.notice.includes('已记进工作区'), r.notice)

// ── 2. 落盘（独立证据：直接读工作区文件） ──
const saved = readWorld('default')
check('工作区文件记住 planetMass=1.4', saved && saved.planetMass === 1.4, JSON.stringify(saved))

// ── 3. 继承：derivation 未传 world 时用工作区那份 ──
r = await run({ operation: 'derivation', derivation: 'pipeline' })
const inherited = ratio(r.result)
check('继承后速比不再是地球默认 22.5', inherited !== null && Math.abs(inherited - 22.5) > 0.2, inherited)
check('继承后 notice 声明来源', typeof r.notice === 'string' && r.notice.includes('沿用工作区') && r.notice.includes('planetMass'), r.notice)

// ── 4. 独立关系：速比 ∝ sqrt(planetMass) ──
const earthRun = await run({ operation: 'derivation', derivation: 'pipeline', world: { planetMass: 1 } })
const base = ratio(earthRun.result)
check('显式 world{planetMass:1} 得到地球基准', base !== null && Math.abs(base - 22.5) < 0.3, base)
check('继承结果 = 基准 × sqrt(1.4)', inherited !== null && base !== null && Math.abs(inherited - base * Math.sqrt(1.4)) < 0.2, JSON.stringify([inherited, base * Math.sqrt(1.4)]))

// ── 5. 显式传参优先（不被工作区覆盖） ──
r = await run({ operation: 'derivation', derivation: 'pipeline', world: { planetMass: 2 } })
const explicit2 = ratio(r.result)
check('显式 planetMass=2 覆盖工作区', explicit2 !== null && base !== null && Math.abs(explicit2 - base * Math.sqrt(2)) < 0.25, JSON.stringify([explicit2, base && base * Math.sqrt(2)]))
check('显式传参时不出现「沿用工作区」', !(typeof r.notice === 'string' && r.notice.includes('沿用工作区')), r.notice)

// ── 6. 显式传 world:{} = 明确要地球，不继承 ──
r = await run({ operation: 'derivation', derivation: 'pipeline', world: {} })
check('world:{} 回到地球基准', Math.abs(ratio(r.result) - 22.5) < 0.3, ratio(r.result))
check('world:{} 不出现「沿用工作区」', !(typeof r.notice === 'string' && r.notice.includes('沿用工作区')), r.notice)

// ── 7. 工作区隔离：新工作区没有记忆 ──
r = await run({ operation: 'workspace', action2: 'create', workspace: 'w2' })
check('建空工作区 w2', r.ok === true, r.error && r.error.message)
r = await run({ operation: 'derivation', derivation: 'pipeline' })
check('空工作区不继承 → 地球基准', Math.abs(ratio(r.result) - 22.5) < 0.3, ratio(r.result))
check('空工作区不出现「沿用工作区」', !(typeof r.notice === 'string' && r.notice.includes('沿用工作区')), r.notice)

// ── 8. 工作区列表显示记住的世界参数 ──
r = await run({ operation: 'workspace', action2: 'list' })
check('list 显示 default 的世界参数 1', /default .*世界参数 1/.test(String(r.result)), r.result)

// ── 9. 切回 default：跑地球默认 world 时必须提醒旧记忆还在 ──
r = await run({ operation: 'workspace', action2: 'switch', workspace: 'default' })
check('切回 default', r.ok === true, r.error && r.error.message)
r = await run({ operation: 'world' })
check('默认 world 的 inputs 为空对象', r.value && r.value.inputs && Object.keys(r.value.inputs).length === 0, JSON.stringify(r.value && r.value.inputs))
check('默认 world 提醒旧记忆仍在', typeof r.notice === 'string' && r.notice.includes('还记着上次') && r.notice.includes('planetMass'), r.notice)

// ── 11. 另外四个吃世界参数的 op 也继承（feasibility / quick_feasible / topology / derivation:impact） ──
r = await run({ operation: 'world', planetMass: 2 })
check('重置记忆为 planetMass=2', r.ok === true && r.value && r.value.inputs && r.value.inputs.planetMass === 2, JSON.stringify(r.value && r.value.inputs))

// 11a. feasibility：表面重力倍数 ∝ planetMass（独立锚点，不抄内核算出的 m/s²）
r = await run({ operation: 'feasibility', feasibility: { claim: '在这个星球上跳 3 米高' } })
check('feasibility 继承世界参数', r.ok === true && typeof r.notice === 'string' && r.notice.includes('沿用工作区'), r.notice)
const gravityRatio = (t) => { const m = String(t ?? '').match(/地球的\s*([0-9.]+)\s*倍/); return m ? Number(m[1]) : null }
check('feasibility 报告重力为地球 2 倍', Math.abs((gravityRatio(r.result) ?? 0) - 2) < 0.05, String(r.result).slice(0, 160))

// 11b. quick_feasible：同一继承口径
r = await run({ operation: 'quick_feasible', quickFeasible: { claim: '这里能飞吗' } })
check('quick_feasible 继承世界参数', r.ok === true && typeof r.notice === 'string' && r.notice.includes('沿用工作区'), r.notice)

// 11c. topology：建物限高 ∝ 1/重力，故质量 2 倍时限高正好减半
const limitOf = (t) => { const m = String(t ?? '').match(/限高\s*([0-9.]+)\s*m/); return m ? Number(m[1]) : null }
const building = { action: 'structure', kind: 'building', floors: 3, footprintM2: 200 }
r = await run({ operation: 'topology', topology: building, world: {} })
const limitEarth = limitOf(r.result)
check('topology 显式 world:{} 不继承', r.ok === true && !(typeof r.notice === 'string' && r.notice.includes('沿用工作区')), r.notice)
r = await run({ operation: 'topology', topology: building })
const limitHeavy = limitOf(r.result)
check('topology 继承世界参数', r.ok === true && typeof r.notice === 'string' && r.notice.includes('沿用工作区'), r.notice)
check('重力 2 倍时限高减半', limitEarth !== null && limitHeavy !== null && Math.abs(limitHeavy / limitEarth - 0.5) < 0.005, JSON.stringify([limitEarth, limitHeavy]))

// 11d. derivation:impact（dispatch 的 impact 必须给 traceTarget，子命令形态可以不传）
r = await run({ operation: 'derivation', derivation: 'impact' })
check('derivation:impact 继承世界参数', r.ok === true && typeof r.notice === 'string' && r.notice.includes('沿用工作区'), r.notice)
check('derivation:impact 给出可查量清单', Array.isArray(r.value && r.value.nodes) && r.value.nodes.length > 10, r.value && r.value.nodes && r.value.nodes.length)

// ── 10. pipeline 内自动接力（world → derivation 同一批） ──
r = await run({
  operation: 'pipeline',
  workflow: [
    { as: 'w', op: 'world', args: { planetMass: 4 } },
    { as: 'd', op: 'derivation', args: { derivation: 'pipeline' } },
  ],
})
check('pipeline 两步骤 ok', r.ok === true, r.error && r.error.message)
const piped = ratio(r.result)
check('pipeline 内 world→derivation 自动接力 (planetMass=4)', piped !== null && base !== null && Math.abs(piped - base * 2) < 0.5, JSON.stringify([piped, base && base * 2]))

console.log(rows.join('\n'))
console.log('')
console.log('通过 ' + pass + '，失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)