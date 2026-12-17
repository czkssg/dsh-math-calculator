#!/usr/bin/env node
/**
 * r205 —— 第 1 批接线守护（gravity / calendar / astrotech / system 对外入口）。
 *
 * 背景：docs/完整世界推演_能力盘点与方案_2026-12-13.md 曾判定这四个模块「无对外入口」，
 * 实为 astro.ts 用动态 import 接入、静态扫描看不到。真正缺口是 tool.ts 的 schema 描述
 * 只列了 4 个 action。本测试把「入口可见 + 数值正确」两件事一起锁住。
 *
 * 覆盖：
 *  A1 relativity：史瓦西半径 / 光子球 / ISCO / 时间膨胀 / 红移
 *  A2 历法：太阳日口径（恒星日 → 太阳日）、朔望月与恒星月两行都对、两路入口同值
 *  A3 astrotech 六条精度链（含 pendulum 的 precision 真正接线）
 *  A4 多行星系统：希尔球 / 稳定性判定正反两向
 *  G2 可见性：action 与关键字段名在 schema 顶层键或 help args 文档里能被 AI 看到
 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

const ROOT = process.env.DSH_MATH_CALC_ROOT || join(import.meta.dirname, '..')
const HOME = join(process.env.DSH_MATH_CALC_TMP || process.cwd(), 'r205-home-' + process.pid)
mkdirSync(HOME, { recursive: true })
process.env.DSH_MATH_CALC_LOG = 'off'
process.env.DSH_MATH_CALC_HOME = HOME

await import(pathToFileURL(join(ROOT, 'lib/index.js')).href)
const { mathExecuteTool } = await import(pathToFileURL(join(ROOT, 'lib/tool.js')).href)

let pass = 0
let fail = 0
const results = []

/**
 * 记录一条断言。
 * @param {string} name 断言名
 * @param {boolean} cond 是否通过
 * @param {string} [detail] 现场数值
 */
function check(name, cond, detail) {
  if (cond) { pass += 1; results.push('PASS ' + name + (detail ? ' :: ' + detail : '')) }
  else { fail += 1; results.push('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

/**
 * 调用 math_execute。
 * @param {object} args 参数
 * @returns {Promise<any>} 结果
 */
const run = (args) => mathExecuteTool.execute(args, {})

/**
 * 取数值：astro 的 tech 把数值放在 value.value（与 formula 同构），其余在 value 直下。
 * @param {any} r 工具返回
 * @returns {any} 数值对象
 */
const num = (r) => (r && r.value && typeof r.value === 'object' && r.value.value ? r.value.value : r.value)

// ---------- A1 相对论 ----------
const rel = await run({ operation: 'astro', astro: { action: 'relativity', massKg: 1.98847e30 } })
check('A1 relativity 可调用', rel.ok === true)
check('A1 史瓦西半径 2953.3 m', Math.abs(rel.value.schwarzschildM - 2953.34) < 1, String(rel.value.schwarzschildM))
check('A1 光子球 4430 m', Math.abs(rel.value.photonSphereM - 4430.01) < 1, String(rel.value.photonSphereM))
check('A1 ISCO 8860 m', Math.abs(rel.value.iscoM - 8860.02) < 1, String(rel.value.iscoM))
check('A1 dtau 0.70711', Math.abs(rel.value.dtau - 0.70710678) < 1e-6, String(rel.value.dtau))
check('A1 红移 0.41421', Math.abs(rel.value.redshift - 0.41421356) < 1e-6, String(rel.value.redshift))

// ---------- A2 历法 ----------
const wc = await run({ operation: 'astro', astro: { action: 'world-calendar', orbitAU: 1, starMass: 1, rotationHours: 23.9344696 } })
const cal = await run({ operation: 'astro', astro: { action: 'calendar', rotationHours: 23.9344696, orbitDays: 365.2422 } })
check('A2 一年 365.2422', Math.abs(wc.value.yearDays - 365.2422) < 0.001, String(wc.value.yearDays))
check('A2 world 与 calendar 两路同值', Math.abs(wc.value.yearDays - cal.value.yearDays) < 1e-9, String(wc.value.yearDays - cal.value.yearDays))
check('A2 太阳日 24 h（不是恒星日 23.9345）', Math.abs(wc.value.dayHours - 24) < 1e-6, String(wc.value.dayHours))
check('A2 恒星日保留原值', Math.abs(wc.value.siderealDayHours - 23.9344696) < 1e-9, String(wc.value.siderealDayHours))
check('A2 小数 5.81 h（365 天 5 小时 49 分）', Math.abs(wc.value.yearDaysFraction * 24 - 5.81) < 0.02, String(wc.value.yearDaysFraction * 24))
check('A2 4 年一闰', String(wc.value.leapRule).includes('4 年一闰'), wc.value.leapRule)
check('A2 朔望月 29.53', Math.abs(wc.value.synodicMonthDays - 29.53) < 0.01, String(wc.value.synodicMonthDays))
check('A2 恒星月 27.32', Math.abs(wc.value.siderealMonthDays - 27.32) < 0.01, String(wc.value.siderealMonthDays))
check('A2 太阴月=输入周期 29.53', Math.abs(wc.value.lunarMonthDays - 29.53) < 0.01, String(wc.value.lunarMonthDays))
check('A2 一年 12.37 个月', Math.abs(wc.value.monthsPerYear - 12.37) < 0.02, String(wc.value.monthsPerYear))
check('A2 阴阳历判定', String(wc.value.calendarType).includes('阴阳历'), wc.value.calendarType)
// 类火星：旧口径 669.6，太阳日口径应为 668.68
const mars = await run({ operation: 'astro', astro: { action: 'calendar', rotationHours: 24.62, orbitDays: 686.98 } })
check('A2 类火星一年 668.68 本地日', Math.abs(mars.value.yearDays - 668.68) < 0.05, String(mars.value.yearDays))
const jup = await run({ operation: 'astro', astro: { action: 'calendar', rotationHours: 9.9, orbitDays: 4331.06 } })
check('A2 木星式一年 10498 本地日', Math.abs(jup.value.yearDays - 10498.54) < 2, String(jup.value.yearDays))

// ---------- A3 astrotech 六条链 ----------
const chains = [
  ['telescope', 100], ['sextant', 1], ['clock', 0.5],
  ['pendulum', 1], ['shadow', 15], ['calendar-drift', 0.0078],
]
for (const [device, precision] of chains) {
  const t = await run({ operation: 'astro', astro: { action: 'tech', device, precision } })
  const v = num(t)
  check('A3 ' + device + ' 出数值', t.ok === true && v && Object.keys(v).length > 0, JSON.stringify(v))
}
const tel = num(await run({ operation: 'astro', astro: { action: 'tech', device: 'telescope', precision: 100 } }))
check('A3 望远镜 100mm → 1.384 角秒', Math.abs(tel.resolutionArcsec - 1.384) < 0.002, String(tel.resolutionArcsec))
const sex = num(await run({ operation: 'astro', astro: { action: 'tech', device: 'sextant', precision: 1 } }))
check('A3 六分仪 1′ → 1.852 km', Math.abs(sex.latErrorKm - 1.852) < 0.001, String(sex.latErrorKm))
const clo = num(await run({ operation: 'astro', astro: { action: 'tech', device: 'clock', precision: 0.5 } }))
check('A3 航海钟 0.5 s/天 → 0.2319 km/天', Math.abs(clo.kmPerDay - 0.2319167) < 0.001, String(clo.kmPerDay))
const pen1 = num(await run({ operation: 'astro', astro: { action: 'tech', device: 'pendulum', precision: 1 } }))
const pen10 = num(await run({ operation: 'astro', astro: { action: 'tech', device: 'pendulum', precision: 10 } }))
check('A3 钟摆 1mm → 43.48 秒/天', Math.abs(pen1.dayErrorSec - 43.48) < 0.05, String(pen1.dayErrorSec))
check('A3 钟摆 10mm → 434.78 秒/天（precision 真接线）', Math.abs(pen10.dayErrorSec - 434.78) < 0.5, String(pen10.dayErrorSec))
check('A3 钟摆秒摆长 0.9936 m', Math.abs(pen1.secondsPendulumM - 0.9936) < 0.001, String(pen1.secondsPendulumM))
const sha = num(await run({ operation: 'astro', astro: { action: 'tech', device: 'shadow', precision: 15 } }))
check('A3 圭表 15mm → 1 天分辨率', Math.abs(sha.yearResolutionDays - 1) < 0.001, String(sha.yearResolutionDays))
const dri = num(await run({ operation: 'astro', astro: { action: 'tech', device: 'calendar-drift', precision: 0.0078 } }))
check('A3 历法漂移 → 128 年差 1 天', Math.abs(dri.yearsPerDay - 128.21) < 0.1, String(dri.yearsPerDay))

// ---------- A4 多行星系统 ----------
const sys = await run({ operation: 'astro', astro: { action: 'system', system: { starMass: 1, planets: [
  { name: 'A', a: 1, massEarth: 1 }, { name: 'B', a: 5.2, massEarth: 318 }, { name: 'C', a: 9.5, massEarth: 95 },
] } } })
const pl = sys.value.planets
check('A4 三行星各出希尔球', pl.length === 3 && pl.every((p) => p.hillAu > 0), pl.map((p) => p.name + '=' + p.hillAu.toFixed(5)).join(' '))
check('A4 希尔球 A≈0.01000', Math.abs(pl[0].hillAu - 0.01) < 0.0005, String(pl[0].hillAu))
check('A4 希尔球 B≈0.35507', Math.abs(pl[1].hillAu - 0.35507) < 0.001, String(pl[1].hillAu))
check('A4 希尔球 C≈0.43364', Math.abs(pl[2].hillAu - 0.43364) < 0.001, String(pl[2].hillAu))
check('A4 周期 1/11.85/29.28 年', Math.abs(pl[0].periodYears - 1) < 0.01 && Math.abs(pl[1].periodYears - 11.852) < 0.01 && Math.abs(pl[2].periodYears - 29.277) < 0.02,
  pl.map((p) => p.periodYears.toFixed(3)).join(' '))
check('A4 稳定系统不报警', sys.value.warnings.length === 0, JSON.stringify(sys.value.warnings))
// 反向：间距 0.005 < 希尔球 0.010 必须报警
const close = await run({ operation: 'astro', astro: { action: 'system', system: { starMass: 1, planets: [
  { name: 'P1', a: 1.0, massEarth: 1 }, { name: 'P2', a: 1.005, massEarth: 1 },
] } } })
check('A4 贴近轨道报警', close.value.warnings.length === 1 && String(close.value.warnings[0]).includes('轨道可能交叉'), JSON.stringify(close.value.warnings))
// 反向：a=1.03 间距 0.03 > 希尔球 0.01，必须不报警
const wide = await run({ operation: 'astro', astro: { action: 'system', system: { starMass: 1, planets: [
  { name: 'P1', a: 1.0, massEarth: 1 }, { name: 'P2', a: 1.03, massEarth: 1 },
] } } })
check('A4 间距 0.03 不报警（判定不过敏）', wide.value.warnings.length === 0, JSON.stringify(wide.value.warnings))
// 反向：越界卫星报警、正常卫星不报警
const moon = await run({ operation: 'astro', astro: { action: 'system', system: { starMass: 1, planets: [
  { name: '地', a: 1, massEarth: 1, moons: [{ name: '越界', a: 0.02 }, { name: '正常', a: 0.00257 }] },
] } } })
check('A4 越界卫星报警', moon.value.warnings.length === 1 && String(moon.value.warnings[0]).includes('希尔球'), JSON.stringify(moon.value.warnings))
check('A4 正常卫星不报警', moon.value.planets[0].moons[1].outsideHill === false, JSON.stringify(moon.value.planets[0].moons))

// ---------- G2 参数可见性（schema 常驻键 + help args 按需文档） ----------
// FR-1 描述瘦身后，astro 子字段的说明迁到 help args 节；schema 仍需保留 astro 顶层键。
const schemaProps = (mathExecuteTool.parameters && mathExecuteTool.parameters.properties) || {}
const helpArgs = await run({ operation: 'help', helpTopic: 'args' })
const helpArgsText = helpArgs && helpArgs.ok === true && typeof helpArgs.result === 'string' ? helpArgs.result : ''
const schemaText = JSON.stringify(mathExecuteTool.parameters || {})
const docText = schemaText + '\n' + helpArgsText
check('G2 schema 暴露 astro 顶层参数', !!schemaProps.astro && !!schemaProps.world)
for (const action of ['rise-set', 'orbit', 'binary', 'system', 'world-calendar', 'calendar-convert', 'gravity', 'relativity', 'tech']) {
  check('G2 可见性含 action ' + action, docText.includes(action))
}
for (const field of ['massKg', 'radiusM', 'device', 'precision', 'starMass', 'moonPeriodDays', 'moonSemiMajorAu']) {
  check('G2 可见性含字段 ' + field, docText.includes(field))
}

console.log(results.join('\n'))
console.log('\n通过 ' + pass + '，失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)
