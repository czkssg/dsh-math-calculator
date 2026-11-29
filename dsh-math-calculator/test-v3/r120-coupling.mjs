/** 耦合层（M13 S4）：编排规划 / 引用替换 / 融合校验分级容差。
 *
 * 独立锚点为方案 §3.4 与 §3.6 的明文规则，不是本实现的输出回抄：
 * - DAG 必须拓扑有序，有环/重名/缺依赖/空流程一律报错（不静默降级）；
 * - 整串占位符取原值并保留类型，混在文本里才拼字符串；
 * - 容差按量级分级：>1e6 只看相对误差、<1e-8 只看绝对误差、含奇异点不判。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-coupling-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const tool = (await import(pathToFileURL(join(root, 'lib/tool.js')).href)).mathExecuteTool
const base = pathToFileURL(join(root, 'lib/features/coupling/')).href
const { planPipeline, readPath, resolveRefs, referencedSteps } = await import(base + 'pipeline.js')
const { toleranceFor, verifyPair } = await import(base + 'verifier.js')

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail === undefined ? '' : ' :: ' + String(detail))); console.log('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
function throws(fn) {
  try { fn(); return null } catch (error) { return error instanceof Error ? error.message : String(error) }
}

try {
  console.log('-- 编排规划 --')
  {
    const plan = planPipeline([
      { as: 'a', op: 'evaluate', args: { expression: '2+3' } },
      { as: 'b', op: 'evaluate', args: { expression: '{{a.value}}*10' } },
    ])
    assert('线性流程顺序正确', plan.order.join(',') === 'a,b', plan.order.join(','))
    assert('引用推断出依赖边', plan.edges.some((edge) => edge[0] === 'b' && edge[1] === 'a'), JSON.stringify(plan.edges))
  }
  {
    const plan = planPipeline([
      { as: 'b', op: 'x' },
      { as: 'a', op: 'y' },
    ])
    assert('无引用时按声明顺序串行', plan.order.join(',') === 'b,a', plan.order.join(','))
  }
  {
    const plan = planPipeline([
      { as: 'c', op: 'x', needs: ['a'] },
      { as: 'a', op: 'y' },
      { as: 'b', op: 'z' },
    ])
    const at = (name) => plan.order.indexOf(name)
    assert('needs 指定依赖后先跑被依赖者', at('a') < at('c'), plan.order.join(','))
  }
  {
    const plan = planPipeline([
      { as: 'a', op: 'x' },
      { as: 'b', op: 'y', needs: ['a'] },
      { as: 'c', op: 'z', needs: ['a', 'b'] },
    ])
    assert('多依赖同时满足才执行', plan.order.join(',') === 'a,b,c', plan.order.join(','))
    assert('依赖边数量与声明一致', plan.edges.length === 3, plan.edges.length)
  }
  {
    assert('空流程报错', throws(() => planPipeline([])) !== null, 'no throw')
    assert('重名步骤报错', /重复/.test(throws(() => planPipeline([{ as: 'a', op: 'x' }, { as: 'a', op: 'y' }])) ?? ''), throws(() => planPipeline([{ as: 'a', op: 'x' }, { as: 'a', op: 'y' }])))
    assert('依赖不存在报错', /不存在/.test(throws(() => planPipeline([{ as: 'a', op: 'x', needs: ['zz'] }])) ?? ''), throws(() => planPipeline([{ as: 'a', op: 'x', needs: ['zz'] }])))
    assert('成环报错', /环/.test(throws(() => planPipeline([{ as: 'a', op: 'x', needs: ['b'] }, { as: 'b', op: 'y', needs: ['a'] }])) ?? ''), throws(() => planPipeline([{ as: 'a', op: 'x', needs: ['b'] }, { as: 'b', op: 'y', needs: ['a'] }])))
  }

  console.log('-- 路径读取 --')
  {
    const source = { value: 5, nested: { list: [10, 20] } }
    assert('空路径返回原对象', readPath(source, '') === source)
    assert('取一层字段', readPath(source, 'value') === 5, readPath(source, 'value'))
    assert('取嵌套字段', readPath(source, 'nested.list') !== undefined)
    assert('取数组下标', readPath(source, 'nested.list.1') === 20, readPath(source, 'nested.list.1'))
    assert('路径不存在返回 undefined', readPath(source, 'nope') === undefined)
    assert('穿过非对象返回 undefined', readPath(source, 'value.deep') === undefined)
  }

  console.log('-- 引用替换 --')
  {
    const outputs = new Map([
      ['s1', { value: 5, result: '5' }],
      ['s2', { value: { list: [1, 2] }, result: '' }],
    ])
    const whole = resolveRefs('{{s1.value}}', outputs)
    assert('整串占位符保留数值类型', whole === 5 && typeof whole === 'number', typeof whole + ':' + whole)
    const arr = resolveRefs('{{s2.value.list}}', outputs)
    assert('整串占位符可取出数组', Array.isArray(arr) && arr.length === 2, JSON.stringify(arr))
    assert('混合文本按字符串拼接', resolveRefs('{{s1.value}}*10', outputs) === '5*10', resolveRefs('{{s1.value}}*10', outputs))
    assert('未找到的引用保留原文', resolveRefs('{{zz.value}}', outputs) === '{{zz.value}}', resolveRefs('{{zz.value}}', outputs))
    const nested = resolveRefs({ a: ['{{s1.value}}', 'x'], b: { c: '{{s1.result}}' } }, outputs)
    assert('对象里的引用递归替换', nested.a[0] === 5 && nested.b.c === '5', JSON.stringify(nested))
    assert('占位符允许空白', resolveRefs('{{  s1.value  }}', outputs) === 5, resolveRefs('{{  s1.value  }}', outputs))
  }

  console.log('-- 引用扫描 --')
  {
    const found = referencedSteps({ a: '{{s1.value}}', b: ['{{s2.x}}', 'plain'], c: { d: '{{s1.y}}' } })
    assert('扫出全部被引用步骤', found.has('s1') && found.has('s2'), JSON.stringify([...found]))
    assert('集合去重', [...found].filter((name) => name === 's1').length === 1)
    assert('无引用返回空集', referencedSteps({ a: '2+3' }).size === 0)
    assert('同串多次引用都扫到', referencedSteps('{{a.x}}+{{b.y}}').size === 2, JSON.stringify([...referencedSteps('{{a.x}}+{{b.y}}')]))
  }

  console.log('-- 分级容差 --')
  {
    const one = toleranceFor(1)
    assert('O(1) 用 abs 1e-10 / rel 1e-9', one.abs === 1e-10 && one.rel === 1e-9, JSON.stringify(one))
    const big = toleranceFor(1e7)
    assert('大量级只看相对误差', big.rel === 1e-12 && big.abs === undefined, JSON.stringify(big))
    const small = toleranceFor(1e-10)
    assert('小量级只看绝对误差', small.abs === 1e-15 && small.rel === undefined, JSON.stringify(small))
    const ill = toleranceFor(1, 1e9)
    assert('病态放开相对容差', ill.rel !== undefined && ill.rel > 1e-9, JSON.stringify(ill))
    assert('病态档位有说明', /病态/.test(ill.band), ill.band)
  }

  console.log('-- 融合校验 --')
  {
    const agree = verifyPair(0.4596976941, 0.45969769413)
    assert('符号解与数值解一致判 pass', agree.verdict === 'pass', agree.verdict)
    assert('一致时不篡改主值', agree.ok === true)
    const disagree = verifyPair(1, 2)
    assert('差异明显判 fail', disagree.verdict === 'fail', disagree.verdict)
    assert('fail 时 ok 为 false', disagree.ok === false)
    const singular = verifyPair(1, 1.0000001, { singular: true })
    assert('含奇异点判不可互验', singular.verdict === 'unverifiable', singular.verdict)
    assert('不可互验不算失败', singular.ok === true)
    const bigAgree = verifyPair(1e7, 1e7 + 1e-6)
    assert('大量级只看相对误差故判 pass', bigAgree.verdict === 'pass', bigAgree.verdict + ' ' + bigAgree.relDiff)
    assert('该差异放 O(1) 档会 fail，证明档位真的切换了', verifyPair(1, 1.0 + 1e-6).verdict === 'fail', String(verifyPair(1, 1.000001).verdict))
    const bigDisagree = verifyPair(1e7, 1e7 + 1e-3)
    assert('大量级相对差超 1e-12 判 fail', bigDisagree.verdict === 'fail', String(bigDisagree.relDiff))
    const smallDisagree = verifyPair(1e-10, 3e-10)
    assert('小量级只看绝对误差故判 fail', smallDisagree.verdict === 'fail', smallDisagree.relDiff)
  }

  console.log('-- 端到端 verify --')
  {
    const r = await tool.execute({ operation: 'verify', symbolic: 0.4596976941, numeric: 0.45969769413 }, {})
    assert('verify 返回 ok', r.ok === true)
    assert('verify 报 pass', r.value?.verdict === 'pass', String(r.value?.verdict))
    assert('verify 报出容差档', typeof r.value?.tolerance?.band === 'string', String(r.value?.tolerance?.band))
    const bad = await tool.execute({ operation: 'verify', symbolic: 1 }, {})
    assert('缺数值应拒绝', bad.ok === false)
  }
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { console.log('失败：\n' + fails.join('\n')); process.exit(1) }
  process.exit(0)
}
