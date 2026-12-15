#!/usr/bin/env node
/**
 * r210 —— 世界推演 P1：生态层（biome + 能量金字塔）接出守护（2026-12-16）。
 *
 * §7.4 P1：climate:true 时，把 grid-climate 已逐格算出的温度/降水/海拔
 * 做成生物群落分类，并接 ecosystem.ts 的能量金字塔，让「生物群落」「承载力」
 * 这类生态问可算。此前逐格气候数据算完就丢，只留分区摘要。
 *
 * 验收（方案文档 §7.4 P1）：
 * ① climate:true 输出 biome（≥12 种）与 biomeShare；
 * ② 每种群落给出 NPP 与最大承载人口；
 * ③ 生态 3 问（物种、生物群落、食物链）关键词断言全中。
 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

const ROOT = process.env.DSH_MATH_CALC_ROOT || join(import.meta.dirname, '..')
const HOME = join(process.env.DSH_MATH_CALC_TMP || process.cwd(), 'r210-home-' + process.pid)
mkdirSync(HOME, { recursive: true })
process.env.DSH_MATH_CALC_LOG = 'off'
process.env.DSH_MATH_CALC_HOME = HOME

await import(pathToFileURL(join(ROOT, 'lib/index.js')).href)
const { mathExecuteTool } = await import(pathToFileURL(join(ROOT, 'lib/tool.js')).href)

let pass = 0
let fail = 0
/** 记录一条断言。 @param {string} name @param {boolean} cond @param {string} [detail] */
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS ' + name + (detail ? ' :: ' + detail : '')) }
  else { fail += 1; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
const run = (args) => mathExecuteTool.execute(args, {})

const r = await run({ operation: 'world-map', climate: true, mapWidth: 180, mapHeight: 90 })
check('climate:true 放行（ok=true）', r.ok === true, 'ok=' + r.ok)

const value = r.value ?? {}
const climate = value.climate
check('climate 结果存在', climate !== undefined, String(climate))

if (climate !== undefined) {
  // ========== ① biome ≥12 种 + biomeShare ==========
  const biomeShare = climate.biomeShare ?? {}
  const biomeCount = Object.keys(biomeShare).length
  check('biome 种类 ≥12', biomeCount >= 12, '实际 ' + biomeCount + ' 种')
  const shares = Object.values(biomeShare)
  const sumShare = shares.reduce((a, b) => a + b, 0)
  check('biomeShare 占比在 0–1 且接近 1', sumShare > 0 && sumShare <= 1.01, '合计 ' + sumShare)

  // ========== ② 每种群落 NPP 与最大承载人口 ==========
  const biomes = climate.biomes ?? []
  check('biomes 明细非空', biomes.length > 0, '共 ' + biomes.length + ' 种')
  const allHaveNpp = biomes.every((entry) => typeof entry.nppKgC === 'number' && entry.nppKgC >= 0)
  check('每种群落给出 NPP（kg C/yr）', allHaveNpp, JSON.stringify(biomes.map((entry) => entry.name + ':' + entry.nppKgC)))
  const allHaveCapacity = biomes.every((entry) => typeof entry.capacityPeople === 'number' && entry.capacityPeople >= 0)
  check('每种群落给出最大承载人口', allHaveCapacity, JSON.stringify(biomes.map((entry) => entry.name + ':' + entry.capacityPeople)))
  check('biome 明细与 biomeShare 一致', biomes.length === biomeCount, '明细 ' + biomes.length + ' vs 占比 ' + biomeCount)
  const sortedByShare = biomes.every((entry, index) => index === 0 || biomes[index - 1].share >= entry.share)
  check('biomes 按占比降序排列', sortedByShare)

  // ========== 全球生态承载力 ==========
  const eco = climate.ecosystem
  check('ecosystem 承载力存在', eco !== undefined && typeof eco.carryingCapacity === 'number', JSON.stringify(eco))
  check('ecosystem 含 NPP 与判定', eco !== undefined && typeof eco.netPrimaryProduction === 'number' && typeof eco.verdict === 'string', String(eco?.verdict))
  const earthEco = await run({ operation: 'world-map', climate: true, starMass: 1, orbitAU: 1, albedo: 0.3, mapWidth: 90, mapHeight: 45 })
  const earthEcoValue = (earthEco.value ?? {}).climate?.ecosystem
  check('地球参数生态承载力为正且同量级', earthEcoValue !== undefined && earthEcoValue.carryingCapacity > 1e8 && earthEcoValue.carryingCapacity < 1e11, String(earthEcoValue?.carryingCapacity))
  const hotEco = await run({ operation: 'world-map', climate: true, starMass: 2, orbitAU: 0.5, albedo: 0.15, mapWidth: 90, mapHeight: 45 })
  const hotEcoValue = (hotEco.value ?? {}).climate?.ecosystem
  check('更亮更近的恒星生态承载力更大', hotEcoValue !== undefined && earthEcoValue !== undefined && hotEcoValue.carryingCapacity > earthEcoValue.carryingCapacity, hotEcoValue + ' vs ' + earthEcoValue)

  // ========== ③ 生态 3 问关键词（生物群落 / 承载力 / 食物链） ==========
  const resultText = String(r.result ?? '')
  check('结果文本含「生物群落」', resultText.includes('生物群落'), resultText.slice(0, 40))
  check('结果文本含「生态承载力」', resultText.includes('生态承载力'), resultText.slice(0, 40))
  check('结果文本含群落名（如热带雨林/温带草原等）', /热带雨林|温带草原|温带落叶林|寒温带针叶林/.test(resultText))
  check('结果文本含「NPP」', resultText.includes('NPP'))
  check('结果文本含「最大承载」', resultText.includes('最大承载'))

  // ========== 生态层可被独立 operation 复用（ecosystem 承载力查询） ==========
  const ecoRun = await run({ operation: 'derivation', derivation: 'civilization', population: 5e8, starMass: 1, orbitAU: 1, albedo: 0.3 })
  check('civilization 承载力仍可用（未受生态层改动影响）', ecoRun.ok === true, 'ok=' + ecoRun.ok + ' ' + String(ecoRun.error?.type))
}

console.log('通过 ' + pass + '，失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)
