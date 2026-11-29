/** 编排端到端（M13 S4）：workflow 走 tool.execute 的真实链路。
 *
 * 关键断言都对准方案 §3.6 的显式 DAG 语义：拓扑排序、引用替换、错误传播，
 * 以及「每步可直接写内核能力名」这条提示承诺（AGENTS 记过的坑：承诺未验证）。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-pipeline-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const tool = (await import(pathToFileURL(join(root, 'lib/tool.js')).href)).mathExecuteTool

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail === undefined ? '' : ' :: ' + String(detail))); console.log('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}

async function main() {
  console.log('-- 两步编排 --')
  {
    const r = await tool.execute({ operation: 'pipeline', workflow: [
      { as: 's1', op: 'evaluate', args: { expression: '2+3' } },
      { as: 's2', op: 'evaluate', args: { expression: '{{s1.value}}*10' } },
    ] }, {})
    assert('两步编排成功', r.ok === true, String(r.error && r.error.message))
    assert('执行顺序正确', (r.value?.order ?? []).join(',') === 's1,s2', JSON.stringify(r.value?.order))
    assert('末步取到 50', r.value?.last === 50, String(r.value?.last))
    assert('首步输出被记录', r.value?.steps?.[0]?.value === 5, JSON.stringify(r.value?.steps?.[0]))
    assert('引用替换为数字而非字符串', typeof r.value?.steps?.[1]?.value === 'number', typeof r.value?.steps?.[1]?.value)
    assert('结果带编排标题', typeof r.result === 'string' && r.result.includes('编排（2 步）'), String(r.result).slice(0, 40))
  }

  console.log('-- 单步与三步 --')
  {
    const one = await tool.execute({ operation: 'pipeline', workflow: [{ as: 'only', op: 'evaluate', args: { expression: '7*6' } }] }, {})
    assert('单步可执行', one.ok === true && one.value?.last === 42, String(one.value?.last))
    assert('单步无依赖边', (one.value?.edges ?? ['x']).length === 0, JSON.stringify(one.value?.edges))
    const three = await tool.execute({ operation: 'pipeline', workflow: [
      { as: 'a', op: 'evaluate', args: { expression: '1+1' } },
      { as: 'b', op: 'evaluate', args: { expression: '{{a.value}}*3' } },
      { as: 'c', op: 'evaluate', args: { expression: '{{b.value}}+4' } },
    ] }, {})
    assert('三步链式求值', three.ok === true && three.value?.last === 10, String(three.value?.last))
    assert('三步顺序与边数正确', (three.value?.order ?? []).join(',') === 'a,b,c' && (three.value?.edges ?? []).length === 2, JSON.stringify(three.value?.order))
  }

  console.log('-- 引用取文本 --')
  {
    const r = await tool.execute({ operation: 'pipeline', workflow: [
      { as: 'a', op: 'evaluate', args: { expression: '2^10' } },
      { as: 'b', op: 'evaluate', args: { expression: '{{a.result}}/2' } },
    ] }, {})
    assert('引用 result 文本也能参与运算', r.ok === true && r.value?.last === 512, String(r.value?.last))
  }

  console.log('-- 内核能力直写 op --')
  {
    const r = await tool.execute({ operation: 'pipeline', workflow: [{ as: 'k', op: 'integrate', args: { expression: 'x^2', variable: 'x' } }] }, {})
    assert('op 可直接写内核能力名', r.ok === true, String(r.error && r.error.message))
    assert('内核结果进入编排记录', typeof r.value?.steps?.[0]?.result === 'string' && r.value.steps[0].result.includes('x**3/3'), String(r.value?.steps?.[0]?.result))
  }

  console.log('-- 拒绝路径 --')
  {
    const none = await tool.execute({ operation: 'pipeline' }, {})
    assert('缺 workflow 报 missing_params', none.ok === false && none.error?.type === 'missing_params', none.error?.type)
    const notArray = await tool.execute({ operation: 'pipeline', workflow: 'nope' }, {})
    assert('workflow 非数组被拒', notArray.ok === false && notArray.error?.type === 'invalid_argument', notArray.error?.type)
    const cycle = await tool.execute({ operation: 'pipeline', workflow: [
      { as: 'a', op: 'evaluate', args: {}, needs: ['b'] },
      { as: 'b', op: 'evaluate', args: {}, needs: ['a'] },
    ] }, {})
    assert('成环被拒', cycle.ok === false && String(cycle.error?.message).includes('环'), cycle.error?.message)
    const missing = await tool.execute({ operation: 'pipeline', workflow: [{ as: 'x', op: 'evaluate', args: { expression: '{{zz.value}}+1' } }] }, {})
    assert('引用未声明步骤被拒', missing.ok === false && String(missing.error?.message).includes('不存在的步骤'), missing.error?.message)
    const unknown = await tool.execute({ operation: 'pipeline', workflow: [{ as: 'u', op: 'no_such_op', args: {} }] }, {})
    assert('未知 op 被拒', unknown.ok === false && unknown.error?.type === 'unknown_subcommand', unknown.error?.type)
    const blank = await tool.execute({ operation: 'pipeline', workflow: [{ as: '  ', op: 'evaluate', args: { expression: '1' } }] }, {})
    assert('空白步骤名被拒', blank.ok === false && String(blank.error?.message).includes('步骤名不能为空'), blank.error?.message)
  }

  console.log('-- 步骤失败传播 --')
  {
    const r = await tool.execute({ operation: 'pipeline', workflow: [
      { as: 'a', op: 'evaluate', args: { expression: '2+3' } },
      { as: 'b', op: 'evaluate', args: { expression: '1/0*(' } },
    ] }, {})
    assert('中途语法错整条失败', r.ok === false, String(r.ok))
    assert('保留原始错误类型', r.error?.type === 'syntax', r.error?.type)
  }

  console.log('-- 非数值步 --')
  {
    const r = await tool.execute({ operation: 'pipeline', workflow: [
      { as: 'u', op: 'units', args: { unitValue: 100, unitFrom: 'km/h', unitTo: 'm/s' } },
      { as: 'v', op: 'evaluate', args: { expression: '{{u.value.result}}*2' } },
    ] }, {})
    assert('非数值步的输出可被引用', r.ok === true, String(r.error && r.error.message))
    assert('引用嵌套字段取到 27.777…', Math.abs(Number(r.value?.last) - 55.55555555) < 1e-6, String(r.value?.last))
  }
}

try {
  await main()
} catch (error) {
  console.log('未捕获异常：' + (error && error.stack ? error.stack : String(error)))
  fails.push('未捕获异常')
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { console.log('失败：\n' + fails.join('\n')); process.exit(1) }
  process.exit(0)
}
