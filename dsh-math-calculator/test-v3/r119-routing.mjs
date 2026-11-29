/** 路由层（M13 S1–S3）：能力注册表 / 选择策略 / 域路由 / 类型分派 / 符号路由 / 上下文摘要。
 *
 * 独立锚点全部来自 LocalMath 方案 §3.2–3.3 的明文要求，不是拿本实现的输出当标准答案：
 * editDistance 取 Levenshtein 定义值（integrat 与 integrate 差 1）；
 * exact_first 选 tier 最高的、fast_first 选 cost 最低的、numeric_only 排除 tier 2；
 * routeKey 对 (domain, revision, digest) 任一变化都必须换键；
 * 域路由对空串与解析失败必须落到兜底域且不抛。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-routing-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const tool = (await import(pathToFileURL(join(root, 'lib/tool.js')).href)).mathExecuteTool
const base = pathToFileURL(join(root, 'lib/features/')).href
const { editDistance, suggestNames, selectCapability, CapabilityRegistry } = await import(base + 'registry/capabilities.js')
const { ctxDigest, routeKey, RouteCache } = await import(base + 'routing/cache.js')
const { routeDomain } = await import(base + 'routing/domain.js')
const { dispatchType, promote } = await import(base + 'routing/type-dispatch.js')
const { resolveSymbolic } = await import(base + 'routing/symbolic.js')

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail === undefined ? '' : ' :: ' + String(detail))); console.log('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const cap = (engine, tier, cost, extra) => ({ name: 'integrate', engine, tier, cost, domains: ['symbolic'], version: '1', ...(extra ?? {}) })
const available = (engine) => engine !== 'mathjs'

try {
  console.log('-- 编辑距离与建议 --')
  {
    assert('integrat 与 integrate 距离为 1', editDistance('integrat', 'integrate') === 1, editDistance('integrat', 'integrate'))
    assert('相同字符串距离为 0', editDistance('solve', 'solve') === 0, editDistance('solve', 'solve'))
    assert('空串与非空串距离等于长度', editDistance('', 'abc') === 3, editDistance('', 'abc'))
    const near = suggestNames('integrat', ['integrate', 'differentiate', 'solve'], 3)
    assert('最接近的名字排第一', near[0] === 'integrate', JSON.stringify(near))
    assert('最多给三个', suggestNames('x', ['a', 'b', 'c', 'd', 'e'], 3).length === 3)
    assert('空池返回空数组', suggestNames('x', [], 3).length === 0)
  }

  console.log('-- 四策略选择 --')
  {
    const entries = [cap('kernel', 2, 3), cap('builtin', 1, 1), cap('mathjs', 0, 1, { reqs: ['python'] })]
    assert('exact_first 选精确档最高的内核', selectCapability(entries, 'exact_first', available)?.engine === 'kernel')
    assert('fast_first 选成本最低的实现', selectCapability(entries, 'fast_first', available)?.engine === 'builtin')
    assert('numeric_only 排除 tier 2', selectCapability(entries, 'numeric_only', available)?.engine === 'builtin')
    assert('pinned 命中指定引擎', selectCapability(entries, 'pinned', () => true, 'mathjs')?.engine === 'mathjs')
    assert('全部不可用时返回 null', selectCapability(entries, 'exact_first', () => false) === null)
    assert('缺 reqs 字段不抛异常（容错）', selectCapability([cap('kernel', 2, 3)], 'exact_first', available)?.engine === 'kernel')
  }
  {
    const entries = [cap('builtin', 1, 2), cap('kernel', 1, 1)]
    const ties = selectCapability(entries, 'exact_first', () => true)
    assert('同 tier 同时取成本更低者', ties?.engine === 'kernel', ties?.engine)
  }

  console.log('-- 注册表 --')
  {
    const reg = new CapabilityRegistry()
    const before = reg.revision
    reg.register(cap('builtin', 1, 1))
    assert('登记后版本递增', reg.revision > before, reg.revision)
    reg.register(cap('kernel', 2, 3))
    assert('同名实现聚在一条能力下', reg.get('integrate').length === 2, reg.get('integrate').length)
    assert('注册表按策略选出内核', reg.select('integrate', 'exact_first', available)?.engine === 'kernel')
    assert('能力名清单可读', reg.names().includes('integrate'), JSON.stringify(reg.names()))
    assert('未登记的能力返回 null', reg.select('bogus', 'exact_first', available) === null)
    assert('建议包含相近名', reg.suggest('integrat', 3).length > 0, JSON.stringify(reg.suggest('integrat', 3)))
  }

  console.log('-- 上下文摘要与缓存键 --')
  {
    assert('空上下文摘要为 0', ctxDigest() === 0, ctxDigest())
    const a = ctxDigest({ assumptions: [{ symbol: 'x', predicate: '>0' }, { symbol: 'y', predicate: '<1' }] })
    const b = ctxDigest({ assumptions: [{ symbol: 'y', predicate: '<1' }, { symbol: 'x', predicate: '>0' }] })
    assert('假设书写顺序不影响摘要', a === b, a + ' vs ' + b)
    const c = ctxDigest({ assumptions: [{ symbol: 'x', predicate: '<0' }] })
    const d = ctxDigest({ assumptions: [{ symbol: 'x', predicate: '>0' }] })
    assert('x>0 与 x<0 摘要不同', c !== d, c + ' vs ' + d)
    assert('精度档位进入摘要', ctxDigest({ precisionProfile: 'fast' }) !== 0)
    assert('域不同则缓存键不同', routeKey('x', 'units', 1, 0) !== routeKey('x', 'symbolic', 1, 0))
    assert('注册表版本不同则缓存键不同', routeKey('x', 'units', 1, 0) !== routeKey('x', 'units', 2, 0))
    assert('上下文摘要不同则缓存键不同', routeKey('x', 'units', 1, 0) !== routeKey('x', 'units', 1, 7))
    const cache = new RouteCache(2)
    cache.set('a', 1)
    cache.set('b', 2)
    cache.set('c', 3)
    assert('容量固定', cache.size === 2, cache.size)
    assert('最久未用被淘汰', cache.get('a') === undefined)
    assert('最新写入留存', cache.get('c') === 3, cache.get('c'))
  }

  console.log('-- 域路由 --')
  {
    const cases = [
      ['2+3', 'exact_arith'],
      ['3 m + 2 m', 'units'],
      ['1/2+1/3', 'rat_poly'],
      ['1.5*2', 'numeric'],
      ['x^2+1', 'int_poly'],
      ['sin(x)', 'symbolic'],
      ['(3+4i)*(1-i)', 'complex'],
      ['', 'fallback'],
    ]
    for (const [source, expected] of cases) {
      const got = routeDomain(source)
      assert('域判定 ' + JSON.stringify(source) + ' → ' + expected, got.domain === expected, got.domain + '（' + got.reason + '）')
    }
    const bad = routeDomain('x + * 2')
    assert('语法错误也落兜底且不抛', bad.domain === 'fallback', bad.domain)
    assert('语法错误写进判定步骤', bad.trace.some((line) => line.includes('parse:failed')), JSON.stringify(bad.trace))
  }

  console.log('-- 类型分派 --')
  {
    assert('整数走整数路径', dispatchType('2+3').coefficient === 'int' && dispatchType('2+3').path === 'int')
    assert('分数走有理路径', dispatchType('1/2').coefficient === 'rational' && dispatchType('1/2').path === 'rational')
    assert('小数标记为实数且不走整数路', dispatchType('1.5').coefficient === 'real' && dispatchType('1.5').path === 'symbolic',
      dispatchType('1.5').path)
    assert('虚数标记为复数且走通用路', dispatchType('3+4i').coefficient === 'complex' && dispatchType('3+4i').path === 'symbolic',
      dispatchType('3+4i').path)
    assert('含符号走符号路径', dispatchType('x').path === 'symbolic')
    assert('提升取更宽者：int+complex=complex', promote('int', 'complex') === 'complex')
    assert('提升取更宽者：rational+int=rational', promote('rational', 'int') === 'rational')
    assert('提升不会降级', promote('real', 'rational') === 'real')
  }

  console.log('-- 符号路由 --')
  {
    const route = resolveSymbolic('diff')
    assert('diff 映射到 differentiate', route?.capability === 'differentiate', String(route?.capability))
    assert('diff 有内置回退', route?.fallback === 'derivative', String(route?.fallback))
    assert('未登记动词返回 null', resolveSymbolic('nope') === null)
  }

  console.log('-- 端到端 route --')
  {
    const r = await tool.execute({ operation: 'route', expression: 'x^2-5x+6' }, {})
    assert('route 返回 ok', r.ok === true)
    assert('route 报出多项式域', r.value?.domain?.domain === 'int_poly', String(r.value?.domain?.domain))
    assert('route 报出代数路径', r.value?.type?.path === 'symbolic', String(r.value?.type?.path))
    const withVerb = await tool.execute({ operation: 'route', expression: 'sin(x)', verb: 'integrate' }, {})
    assert('route 能给出符号路由', withVerb.value?.symbolic?.capability === 'integrate', String(withVerb.value?.symbolic?.capability))
    const unknownVerb = await tool.execute({ operation: 'route', expression: 'x', verb: 'integrat' }, {})
    assert('未知动词给相近建议', /相近/.test(String(unknownVerb.result)), String(unknownVerb.result).slice(-60))
    const missing = await tool.execute({ operation: 'route' }, {})
    assert('缺表达式应拒绝', missing.ok === false)
  }
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { console.log('失败：\n' + fails.join('\n')); process.exit(1) }
  process.exit(0)
}
