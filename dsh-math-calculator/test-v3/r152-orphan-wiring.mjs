/**
 * r152：四个「写了却没人调」的模块接上入口。
 *
 * 背景：`solar-validation`（模型外推自证）、`units-default-policy`（有争议的裸单位名口径）、
 * `routing/cache`（路由结果缓存）、`unit-custom-op`（自设单位增删查）四份完整实现，
 * 此前零产品调用 —— 只有测试直接 import，等于没有。本套件守护它们真的接上了。
 *
 * 同时守护修掉的两个真实缺陷：
 *   ① `add` 之后再 `check` 同一份定义会报「自设单位不能覆盖标准单位」—— 撞标准单位
 *      与覆盖自己没分开，语义自相矛盾；
 *   ② 校验放行了「改了 factor 重来」，但 `createUnit` 对同名默认抛错，那条路根本走不通。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.DSH_MATH_CALC_ROOT ?? process.cwd()
/** 自设单位会落盘到 DSH_MATH_CALC_HOME，用独立临时目录，避免污染开发机。 */
const home = mkdtempSync(join(tmpdir(), 'dsh-r152-'))
process.env.DSH_MATH_CALC_HOME = home

const { mathExecuteTool } = await import(pathToFileURL(join(root, 'lib', 'tool.js')).href)
const { routeCacheStats, clearRouteCache } = await import(
  pathToFileURL(join(root, 'lib', 'features', 'routing', 'domain.js')).href,
)

let pass = 0
const fails = []
function ok(name, detail) {
  pass++
  console.log('PASS ' + name + (detail === undefined ? '' : ' — ' + detail))
}
function bad(name, detail) {
  fails.push(name)
  console.log('FAIL ' + name + ' — ' + detail)
}
function assert(name, cond, detail) {
  if (cond) ok(name, detail)
  else bad(name, String(detail === undefined ? '(undefined)' : typeof detail === 'string' ? detail : JSON.stringify(detail)))
}
async function call(args) {
  return await mathExecuteTool.execute(args)
}
function warnText(v) {
  return Array.isArray(v) ? v.join(' | ') : String(v ?? '(无)')
}

console.log('-- 1. astro 接上 solar-validation：模型外推能力自证 --')
{
  const r = await call({ operation: 'astro', action: 'solar-validation' })
  const v = r.value ?? {}
  assert('调用成功', r.ok !== false, r.error && r.error.message)
  assert('四个天体都算到', Array.isArray(v.checks) && v.checks.length === 4, v.checks && v.checks.length)
  const byName = new Map((v.checks ?? []).map((c) => [c.name, c]))
  const earth = byName.get('地球')
  assert('地球判定 good', earth && earth.verdict === 'good', earth && earth.verdict)
  assert('地球误差 <15 K', Math.abs((earth && earth.errorK) ?? 999) < 15, earth && earth.errorK)
  const venus = byName.get('金星')
  assert('金星被判适用范围外', venus && venus.verdict === 'out-of-domain', venus && venus.verdict)
  assert('金星误差 >100 K', Math.abs((venus && venus.errorK) ?? 0) > 100, venus && venus.errorK)
  assert('goodCount = 3', v.goodCount === 3, v.goodCount)
  assert('maxErrorK 约 118.9', Math.abs((v.maxErrorK ?? 0) - 118.9054) < 0.01, v.maxErrorK)
  assert('notes 说是类地拟合', Array.isArray(v.notes) && v.notes.some((n) => n.includes('类地')), warnText(v.notes))
  const text = String(r.result ?? '')
  assert('正文标题写明外推验证', text.includes('太阳系外推验证'))
  assert('正文逐天体列出结论', text.includes('地球') && text.includes('金星') && text.includes('out-of-domain'))
}

console.log('-- 2. units 接上默认口径提示：有争议的裸名要说清按哪个标准 --')
{
  const imp = await call({ operation: 'units', unitFrom: 'gallon', unitTo: 'L' })
  assert('裸 gallon 按国际加仑 4.54609', Math.abs((imp.value && imp.value.result) - 4.54609) < 1e-6, imp.value && imp.value.result)
  assert('并给出默认口径提示', String(imp.notice ?? '').includes('国际'), imp.notice)
  const us = await call({ operation: 'units', unitFrom: 'gallonus', unitTo: 'L' })
  assert('gallonus 是美制 3.78541', Math.abs((us.value && us.value.result) - 3.785411784) < 1e-6, us.value && us.value.result)
  assert('写明美制就不再提示（成对）', (us.notice ?? '') === '', us.notice)
  const plain = await call({ operation: 'units', unitFrom: 'm', unitTo: 'cm' })
  assert('普通单位不塞提示', (plain.notice ?? '') === '', plain.notice)
  assert('普通换算结果不变', (plain.value && plain.value.result) === 100, plain.value && plain.value.result)
}

console.log('-- 3. unit_custom：自设单位增删查真的能用 --')
{
  const def = { display: '维尔', dimension: 'length', factor: 1200, note: '1 维尔 = 1.2 km' }
  const add = await call({ operation: 'unit_custom', action2: 'add', unit: def })
  assert('add 成功', add.ok !== false, add.error && add.error.message)
  assert('注册名是 u 前缀', /^u[A-Za-z0-9]+$/.test(String((add.value && add.value.registered && add.value.registered.name) ?? '')), add.value && add.value.registered && add.value.registered.name)
  assert('count = 1', add.value && add.value.count === 1, add.value && add.value.count)
  assert('换算自检通过', String(add.result ?? '').includes('1200 m'))
  const list = await call({ operation: 'unit_custom', action2: 'list' })
  assert('list 列出它', list.value && list.value.count === 1, list.value && list.value.count)
  assert('list 正文含显示名', String(list.result ?? '').includes('维尔'))

  const check = await call({ operation: 'unit_custom', action2: 'check', unit: { display: '维尔', dimension: 'length', factor: 1200 } })
  assert('★ 同定义再 check 放行（缺陷①）', check.ok !== false, check.error && check.error.message)
  assert('check 是干跑', check.value && check.value.dryRun === true, check.value && check.value.dryRun)
  assert('提示会覆盖自己', (check.value && check.value.warnings || []).some((w) => w.includes('覆盖')), warnText(check.value && check.value.warnings))

  const over = await call({ operation: 'unit_custom', action2: 'add', unit: { display: '维尔', dimension: 'length', factor: 1500 } })
  assert('★ 改 factor 覆盖成功（缺陷②）', over.ok !== false, over.error && over.error.message)
  assert('覆盖后仍只有 1 个', over.value && over.value.count === 1, over.value && over.value.count)
  assert('factor 已更新为 1500', over.value && over.value.registered && over.value.registered.factor === 1500, over.value && over.value.registered && over.value.registered.factor)
  const list2 = await call({ operation: 'unit_custom', action2: 'list' })
  assert('list 显示的是新值', String(list2.result ?? '').includes('1500 m'), String(list2.result ?? '').split('\n').slice(0, 6).join(' / '))

  const rm = await call({ operation: 'unit_custom', action2: 'remove', unitName: '维尔' })
  assert('remove 成功', rm.ok !== false, rm.error && rm.error.message)
  assert('删后 0 个', rm.value && rm.value.count === 0, rm.value && rm.value.count)
}

console.log('-- 4. unit_custom：该拒的必须拒（成对）--')
{
  const kg = await call({ operation: 'unit_custom', action2: 'add', unit: { display: 'kg', dimension: 'mass', factor: 1 } })
  assert('占标准单位名被拒', kg.ok === false)
  assert('错误类型 invalid_argument', kg.error && kg.error.type === 'invalid_argument', kg.error && kg.error.type)
  assert('理由指向标准单位', String((kg.error && kg.error.message) ?? '').includes('标准单位'))
  const bogus = await call({ operation: 'unit_custom', action2: 'nope' })
  assert('未知 action2 报错', bogus.ok === false)
  const noDim = await call({ operation: 'unit_custom', action2: 'check', unit: { display: '怪单位', factor: 2 } })
  assert('缺量纲被拒', noDim.ok === false)
}

console.log('-- 5. route 接上 RouteCache：同表达式第二次命中 --')
{
  clearRouteCache()
  const a1 = await call({ operation: 'route', expression: 'x^2-5x+6' })
  const a2 = await call({ operation: 'route', expression: 'x^2-5x+6' })
  assert('route 输出带 cache 统计', a1.value && a1.value.cache !== undefined, a1.value && a1.value.cache)
  assert('第一次未命中', a1.value && a1.value.cache && a1.value.cache.hits === 0, a1.value && a1.value.cache)
  assert('第二次命中', a2.value && a2.value.cache && a2.value.cache.hits === 1, a2.value && a2.value.cache)
  assert('缓存里只有 1 条', a2.value && a2.value.cache && a2.value.cache.size === 1, a2.value && a2.value.cache)
  assert('命中不改变结论', a1.value && a1.value.domain && a2.value && a2.value.domain && a1.value.domain.domain === a2.value.domain.domain, a2.value && a2.value.domain && a2.value.domain.domain)
  const other = await call({ operation: 'route', expression: 'sin(x)+1' })
  assert('不同表达式新增一条', other.value && other.value.cache && other.value.cache.size === 2, other.value && other.value.cache)
  const stats = routeCacheStats()
  assert('stats 与调用一致', stats.size === 2 && stats.hits === 1, JSON.stringify(stats))
  clearRouteCache()
  assert('clear 后归零', routeCacheStats().size === 0, JSON.stringify(routeCacheStats()))
}

console.log('')
rmSync(home, { recursive: true, force: true })
if (fails.length === 0) {
  console.log('通过 ' + pass + '，失败 0')
} else {
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  for (const f of fails) console.log('  - ' + f)
}
process.exit(fails.length === 0 ? 0 : 1)
