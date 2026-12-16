#!/usr/bin/env node
/**
 * r213 —— 世界推演 P5：社会层·可算约束版守护（2026-12-17）。
 *
 * §7.4 P5：社会层没有物理第一性原理，只做「可算的约束」——粮食→最大城市规模→
 * 运输半径→非农人口比例。本守护验证：
 * A1 civilization 输出含 3 条社会层可算约束（最大城市人口、非农人口比例、贸易半径），
 *   每条带 value/unit/basis，basis 写明边界（不预测语言/宗教/战争）；
 * A2 给定产量与运输速度，输出随参数变化（成对断言：参数大→值大）；
 * A3 明确不输出语言/宗教/战争预测。
 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

const ROOT = process.env.DSH_MATH_CALC_ROOT || join(import.meta.dirname, '..')
const HOME = join(process.env.DSH_MATH_CALC_TMP || process.cwd(), 'r213-home-' + process.pid)
mkdirSync(HOME, { recursive: true })
process.env.DSH_MATH_CALC_LOG = 'off'
process.env.DSH_MATH_CALC_HOME = HOME

await import(pathToFileURL(join(ROOT, 'lib/index.js')).href)
const { mathExecuteTool } = await import(pathToFileURL(join(ROOT, 'lib/tool.js')).href)

let pass = 0
let fail = 0
/** @param {string} name @param {boolean} cond @param {string} [detail] */
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log("PASS " + name + (detail ? " :: " + detail : "")) }
  else { fail += 1; console.log("FAIL " + name + (detail ? " :: " + detail : "")) }
}
const run = (args) => mathExecuteTool.execute(args, {})

// ========== A1 3 条社会层可算约束 ==========
const r = await run({ operation: "derivation", derivation: "civilization" })
check("civilization 放行（ok=true）", r.ok === true, "ok=" + r.ok)
const civ = (r.value ?? {}).civilization
check("civilization 结果存在", civ !== undefined, String(civ))
if (civ !== undefined) {
  const society = (civ.limits ?? []).filter((item) => item.category === "society")
  check("社会层极限含 4 条（承载力 + 3 条可算约束）", society.length === 4, "共 " + society.length + " 条")
  const names = society.map((item) => item.name)
  check("含非农人口比例", names.includes("非农人口比例"), names.join("、"))
  check("含最大城市人口", names.includes("最大城市人口"), names.join("、"))
  check("含贸易半径", names.includes("贸易半径"), names.join("、"))
  const three = society.filter((item) => ["非农人口比例", "最大城市人口", "贸易半径"].includes(item.name))
  const allHaveFields = three.every((item) => typeof item.value === "number" && typeof item.unit === "string" && typeof item.basis === "string" && item.basis.length > 0)
  check("3 条可算约束都带 value/unit/basis", allHaveFields)
  const boundaryOk = three.every((item) => item.basis.includes("约束") || item.basis.includes("不预测") || item.basis.includes("上限"))
  check("basis 写明这是约束边界（非演化预测）", boundaryOk)
  const nonFarm = society.find((item) => item.name === "非农人口比例")
  const city = society.find((item) => item.name === "最大城市人口")
  const trade = society.find((item) => item.name === "贸易半径")
  check("非农人口比例在 0–0.9 且为正", typeof nonFarm?.value === "number" && nonFarm.value > 0 && nonFarm.value <= 0.9, String(nonFarm?.value))
  check("最大城市人口为正", typeof city?.value === "number" && city.value > 0, String(city?.value))
  check("贸易半径为正（km）", typeof trade?.value === "number" && trade.value > 0, String(trade?.value))
}

// ========== A2 参数响应（成对断言） ==========
if (civ !== undefined) {
  const society = (civ.limits ?? []).filter((item) => item.category === "society")
  const tradeBase = society.find((item) => item.name === "贸易半径")?.value
  const nonFarmBase = society.find((item) => item.name === "非农人口比例")?.value
  const r2 = await run({ operation: "derivation", derivation: "civilization", world: { transportSpeedKmh: 200, farmerSupport: 3, tradeTravelDays: 10 } })
  const civ2 = (r2.value ?? {}).civilization
  const society2 = (civ2?.limits ?? []).filter((item) => item.category === "society")
  const tradeFast = society2.find((item) => item.name === "贸易半径")?.value
  const nonFarmFast = society2.find((item) => item.name === "非农人口比例")?.value
  check("高运输速度→贸易半径变大（成对）", typeof tradeBase === "number" && typeof tradeFast === "number" && tradeFast > tradeBase, tradeBase + " → " + tradeFast)
  check("高农业效率→非农比例变大（成对）", typeof nonFarmBase === "number" && typeof nonFarmFast === "number" && nonFarmFast > nonFarmBase, nonFarmBase + " → " + nonFarmFast)
}

// ========== A3 明确不输出语言/宗教/战争预测 ==========
// basis 里「不是社会演化预测」是否定声明，属允许；这里查正面预测：作为输出项名或预测标签出现。
const r3 = await run({ operation: "derivation", derivation: "civilization" })
const text = JSON.stringify(r3.value ?? {})
const civ3 = (r3.value ?? {}).civilization
const limitNames = (civ3?.limits ?? []).map((item) => item.name)
const nameHits = ["语言", "宗教", "战争"].filter((word) => limitNames.some((name) => name.includes(word)))
const labelHits = ["语言：", "宗教：", "战争：", "语言预测", "宗教预测", "战争预测", "文明会", "社会会"].filter((word) => text.includes(word))
const hits = [...nameHits, ...labelHits]
check("社会层不输出语言/宗教/战争预测（无预测项/预测标签）", hits.length === 0, "命中：" + (hits.join("、") || "无"))

console.log("通过 " + pass + "，失败 " + fail)
if (fail > 0) process.exit(1)
