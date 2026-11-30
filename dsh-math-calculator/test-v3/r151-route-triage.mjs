/**
 * r151：`route` 接入任务分诊 —— 从「算什么域」补到「该走哪条路、下一步调什么」。
 *
 * 背景：`src/triage.ts` 早就写好了四条路（直答/对账/推演/查证）与可跳过步，
 * 但全项目零调用 —— 声明了却没入口，等于不存在。本套件守护它真的接上了，
 * 且**只在整句自然语言上**接（纯符号表达式不该被塞一句「走直答路线」）。
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.DSH_MATH_CALC_ROOT ?? process.cwd()
const { mathExecuteTool } = await import(pathToFileURL(join(root, 'lib', 'tool.js')).href)
const { looksLikeProse, triageTask, renderTriage } = await import(pathToFileURL(join(root, 'lib', 'triage.js')).href)

let pass = 0
const fails = []
function ok(name, detail) {
  pass++
  console.log('PASS ' + name + (detail ? ' — ' + detail : ''))
}
function bad(name, detail) {
  fails.push(name)
  console.log('FAIL ' + name + ' — ' + detail)
}
function assert(name, cond, detail) {
  if (cond) ok(name, detail)
  else bad(name, String(detail ?? ''))
}

async function routeOf(expression) {
  const r = await mathExecuteTool.execute({ operation: 'route', expression })
  return { result: String(r.result ?? ''), value: r.value ?? {} }
}

console.log('-- 1. 四条路都能认出来 --')
{
  const cases = [
    ['这批账对不对，收入 120 支出 85', 'reconcile', 'balance'],
    ['查一下历史上这个时期的地图', 'lookup', 'constants'],
    ['这个星球的重力是地球的 1.4 倍，气候会怎样', 'deduce', 'derivation'],
    ['把 100 km/h 换算成 m/s', 'direct', 'units'],
  ]
  for (const [text, route, entry] of cases) {
    const { result, value } = await routeOf(text)
    const t = value.triage
    assert('『' + text.slice(0, 16) + '』判为 ' + route, t !== null && t !== undefined && t.route === route, t === null ? 'triage=null' : String(t?.route))
    assert('  入口含 ' + entry, Array.isArray(t?.entry) && t.entry.includes(entry), JSON.stringify(t?.entry))
    assert('  正文出现分诊行', result.includes('【分诊】'), result.split('\n').find((l) => l.includes('分诊')) ?? '(无)')
    assert('  正文写明路线名', result.includes(route), route)
  }
}

console.log('-- 2. 纯符号表达式不做分诊（不塞噪音）--')
{
  const cases = [
    ['3 kg*m/s^2', 'units'],
    ['x^2-5x+6', 'int_poly'],
    ['integrate x^2', 'int_poly'],
    ['12*(3+4)', 'exact_arith'],
  ]
  for (const [text, domain] of cases) {
    const { result, value } = await routeOf(text)
    assert('『' + text + '』triage 为 null', value.triage === null, JSON.stringify(value.triage))
    assert('  正文不含分诊行', !result.includes('【分诊】'), '(出现了)')
    assert('  计算域仍是 ' + domain, value.domain?.domain === domain, String(value.domain?.domain))
  }
}

console.log('-- 3. 拿不准就不套流程 --')
{
  const { result, value } = await routeOf('今天天气不错，出去走走')
  assert('闲聊不套流程', value.triage === null, JSON.stringify(value.triage))
  assert('  正文不含分诊行', !result.includes('【分诊】'), '(出现了)')
  assert('  但计算域照常给（兜底必存在）', typeof value.domain?.domain === 'string' && value.domain.domain !== '', String(value.domain?.domain))
}

console.log('-- 4. looksLikeProse 的边界 --')
{
  assert('整句是 prose', looksLikeProse('算一下这个账对不对') === true)
  assert('两个汉字就算 prose（中文单位也命中）', looksLikeProse('3 千米') === true)
  assert('一个汉字不算 prose', looksLikeProse('1 个') === false, String(looksLikeProse('1 个')))
  assert('纯 ASCII 不算 prose', looksLikeProse('sqrt(2)*3') === false)
  assert('空串不算 prose', looksLikeProse('') === false)
}

console.log('-- 5. triageTask 的边界（直接调，不经 route）--')
{
  assert('空串返回 undefined（不强行套流程）', triageTask('   ') === undefined)
  assert('对账优先于直答', triageTask('算一下这批账对不对').route === 'reconcile', String(triageTask('算一下这批账对不对')?.route))
  assert('推演命中时 skip 为空（11 步都要走）', Array.isArray(triageTask('这个世界的气候会怎样').skip) && triageTask('这个世界的气候会怎样').skip.length === 0)
  assert('直答的 skip 覆盖 11 步', triageTask('2+2 等于多少').skip.length === 11, String(triageTask('2+2 等于多少').skip.length))
  const r = renderTriage(triageTask('2+2 等于多少'))
  assert('renderTriage 是一行', !r.includes('\n'), r)
  assert('renderTriage 写明入口', r.includes('evaluate'), r)
}

console.log('-- 6. 分诊不改变 route 既有契约 --')
{
  const { value } = await routeOf('3 kg*m/s^2')
  assert('仍有 domain', typeof value.domain?.domain === 'string')
  assert('仍有 type', typeof value.type?.coefficient === 'string', String(value.type?.coefficient))
  assert('symbolic 键仍存在', 'symbolic' in value)
  assert('新键 triage 也总在', 'triage' in value)
}

console.log('')
if (fails.length === 0) {
  console.log('通过 ' + pass + '，失败 0')
} else {
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  for (const f of fails) console.log('  - ' + f)
}
process.exit(fails.length === 0 ? 0 : 1)
