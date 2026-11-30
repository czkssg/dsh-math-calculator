/**
 * r149 —— P3 体感层由 world 的重力算出来（不再「缺输入 → pending」）。
 *
 * 修的断点：derivation pipeline 的 P3 层里，「骨骼强度体重比」一直写着
 * 「world 没有骨骼强度与体重输入，本层不判」—— 但 world 明明算出了表面重力，
 * 而 observer 子命令早就有 boneRatio = 5 / (重力倍数 × 体型比) 这套模型。
 * 同一件事两处各写各的：pipeline 说算不了，observer 算得好好的。
 *
 * 现在 P3 三张卡统一走 perceive()（与 observer 同源）：
 *   骨骼强度体重比 = 5 / (g/g⊕ × 体型比)，体型比取人类标准 = 1
 *   身高大气标高比 = 1.7 m / 大气标高
 *   反应时间重力比 = (体长/神经速度) / √(2·体长/g)
 * 于是「4 倍重力下大型陆生生物撑不住自己」是算出来的，不是写死的。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const home = mkdtempSync(join(tmpdir(), 'dsh-e2e-p3-'))
process.env.DSH_MATH_CALC_HOME = home
const root = 'D:/0cengxu/5/dsh-math-calculator'
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const run = (a) => tool.execute(a, {})
let pass = 0, fail = 0
const rows = []
function check(name, cond, detail) {
  if (cond) { pass++; rows.push('PASS ' + name) }
  else { fail++; rows.push('FAIL ' + name + ' :: ' + String(detail)) }
}
const near = (a, b, tol) => typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) <= tol

/** 跑一次 world，拿重力倍数与大气标高（期望值从世界里取，不写死）。 */
async function gravityOf(planetMass) {
  const out = await run({ operation: 'world', planetMass })
  return {
    gravityRel: out.value.planet.surfaceGravityEarth,
    gravity: out.value.planet.surfaceGravity,
    scaleHeight: out.value.atmosphere.scaleHeightM,
  }
}
async function p3Of(world) {
  const out = await run({ operation: 'derivation', derivation: 'pipeline', world })
  const layers = out.value && out.value.pipeline && out.value.pipeline.layers
  if (!Array.isArray(layers)) return { out, p3: null }
  return { out, p3: layers.find((l) => l.layer === 'P3') }
}
const item = (p3, card) => (p3 && Array.isArray(p3.items) ? p3.items.find((i) => i.card === card) : undefined)

// ── 1. 地球基准：三张卡都算得出来 ──
const earthG = await gravityOf(1)
const earth = await p3Of({ planetMass: 1 })
const p3e = earth.p3
check('P3 有三张卡', p3e && p3e.items.length === 3, p3e && p3e.items.length)
check('不再有 pending 卡', p3e && !p3e.items.some((i) => i.verdict === 'pending'), p3e && JSON.stringify(p3e.items.map((i) => i.verdict)))
const boneE = item(p3e, '骨骼强度体重比')
check('地球骨骼比 = 5 / 重力倍数', boneE && near(boneE.value, 5 / earthG.gravityRel, 1e-6), boneE && boneE.value)
check('地球骨骼比判为 allowed', boneE && boneE.verdict === 'allowed', boneE && boneE.verdict)
const heightE = item(p3e, '身高大气标高比')
check('身高标高比 = 1.7 / 标高', heightE && near(heightE.value, 1.7 / earthG.scaleHeight, 1e-9), String(heightE && heightE.value) + ' vs ' + (1.7 / earthG.scaleHeight))
const reactionE = item(p3e, '反应时间重力比')
const expectReaction = (1.7 / 100) / Math.sqrt((2 * 1.7) / earthG.gravity)
check('反应时间比 = 神经反应/自由落体时间', reactionE && near(reactionE.value, expectReaction, 1e-9), String(reactionE && reactionE.value) + ' vs ' + expectReaction)

// ── 2. 与 observer 子命令同源（同一 world 同一数）──
const obs = await run({ operation: 'derivation', derivation: 'observer', observerKind: 'human', world: { planetMass: 1 } })
const obsMetrics = obs.value && obs.value.observer && obs.value.observer.metrics
check('observer 的 boneRatio 与 P3 同一数', obsMetrics && near(obsMetrics.boneRatio, boneE && boneE.value, 1e-12), String(obsMetrics && obsMetrics.boneRatio))
check('observer 的 reactionRatio 与 P3 同一数', obsMetrics && near(obsMetrics.reactionRatio, reactionE && reactionE.value, 1e-12), String(obsMetrics && obsMetrics.reactionRatio))

// ── 3. 重力变大 → 骨比按 1/g 掉，档位跟着掉 ──
const g14 = await gravityOf(1.4)
const bone14 = item((await p3Of({ planetMass: 1.4 })).p3, '骨骼强度体重比')
check('1.4 倍重力骨比 = 5 / 倍数', bone14 && near(bone14.value, 5 / g14.gravityRel, 1e-6), bone14 && bone14.value)
check('1.4 倍仍 allowed（>3）', bone14 && bone14.verdict === 'allowed', bone14 && bone14.verdict)
const g2 = await gravityOf(2)
const bone2 = item((await p3Of({ planetMass: 2 })).p3, '骨骼强度体重比')
check('2 倍重力骨比 = 5 / 倍数', bone2 && near(bone2.value, 5 / g2.gravityRel, 1e-6), bone2 && bone2.value)
check('2 倍落到 marginal（<3）', bone2 && bone2.verdict === 'marginal', bone2 && bone2.verdict)
const bone4 = item((await p3Of({ planetMass: 4 })).p3, '骨骼强度体重比')
check('4 倍重力骨比跌破 1.5', bone4 && bone4.value < 1.5, bone4 && bone4.value)
check('4 倍落到 forbidden（撑不住自己）', bone4 && bone4.verdict === 'forbidden', bone4 && bone4.verdict)
check('骨比随重力单调下降', boneE && bone14 && bone2 && bone4 && boneE.value > bone14.value && bone14.value > bone2.value && bone2.value > bone4.value, '')

// ── 4. 反应时间比随重力上升（下落更快，反应相对更慢）──
const reaction2 = item((await p3Of({ planetMass: 2 })).p3, '反应时间重力比')
check('2 倍重力反应比大于地球', reaction2 && reactionE && reaction2.value > reactionE.value, String(reaction2 && reaction2.value) + ' vs ' + String(reactionE && reactionE.value))

console.log(rows.join('\n'))
console.log('')
console.log('通过 ' + pass + '，失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)
