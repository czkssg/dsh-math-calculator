/** 内核压测守护：把压测里查出的三个真缺陷固化成回归断言。
 *
 * 守护对象（都曾真实出问题）：
 * 1. 超时后内核仍被旧进程占用 → 后续调用排队 16~19 s（client.ts 的 resetChild + 冷却）
 * 2. numpy array2string 默认 threshold=1000 → 120x120 逆矩阵被省略成 407 字符（数据丢失）
 * 3. 3000 项连加触发 RecursionError 漏成 INTERNAL_ERROR（CPython C 层硬边界约 2900 层）
 *
 * 阈值按「并行全量（--parallel 6）时的机器负载」放宽，只守数量级而不守微秒。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
if (pythonProbe.status !== 0) {
  console.log('  skip 本机无 Python，内核压测守护跳过')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-stress-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const kernelMod = await import(pathToFileURL(join(root, 'lib/features/kernel/client.js')).href)
const tool = toolMod.mathExecuteTool
const run = (args) => tool.execute(args, {})
const kcall = (cap, args, ms) => kernelMod.kernelCall(cap, args, ms)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
const text = (r) => (typeof r.result === 'string' ? r.result : String(r.result ?? ''))

try {
  console.log('-- 冷启动与串行 --')
  {
    const t0 = performance.now()
    const h = await run({ operation: 'kernel', capability: 'health' })
    const cold = performance.now() - t0
    assert('首次调用可用', h.ok === true, h.error && h.error.message)
    assert('冷启动 < 15s', cold < 15000, cold.toFixed(0) + 'ms')

    const times = []
    let bad = 0
    for (let i = 0; i < 50; i += 1) {
      const t = performance.now()
      const r = await run({ operation: 'kernel', capability: 'simplify', expr: 'a+a' })
      times.push(performance.now() - t)
      if (!r.ok || !text(r).includes('2*a')) bad += 1
    }
    times.sort((x, y) => x - y)
    const p50 = times[Math.floor(times.length / 2)]
    console.log('     串行 50 次 p50 ' + p50.toFixed(1) + ' ms')
    assert('串行 50 次全部正确', bad === 0, bad + ' 条失败')
    assert('串行 p50 < 1s（并行负载下的上限）', p50 < 1000, p50.toFixed(1) + 'ms')
  }

  console.log('-- 并发：结果必须与请求一一对应 --')
  {
    const letters = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l']
    const reqs = []
    for (let i = 0; i < letters.length; i += 1) reqs.push(run({ operation: 'kernel', capability: 'simplify', expr: letters[i] + '+' + letters[i] }))
    const out = await Promise.all(reqs)
    let mismatch = 0
    out.forEach((r, i) => {
      const want = '2*' + letters[i]
      if (!r.ok || !text(r).replace(/\s+/g, '').includes(want)) mismatch += 1
    })
    assert('12 路并发全部成功', out.every((r) => r.ok), String(out.filter((r) => !r.ok).length) + ' 条失败')
    assert('并发结果无串号', mismatch === 0, mismatch + ' 条错配')
  }

  console.log('-- 错误风暴后仍可用 --')
  {
    let syntax = 0
    for (let i = 0; i < 20; i += 1) {
      const r = await run({ operation: 'kernel', capability: 'simplify', expr: '1+*' })
      if (r.ok === false && r.error && r.error.type === 'syntax') syntax += 1
    }
    assert('20 次非法表达式都报 syntax', syntax === 20, syntax + '/20')
    const r = await run({ operation: 'kernel', capability: 'simplify', expr: 'b+b' })
    assert('错误风暴后内核仍可用', r.ok === true, r.error && r.error.message)
  }

  console.log('-- 中文参数往返 --')
  {
    const r = await run({ operation: 'kernel', capability: 'order', elements: ['甲', '乙', '丙'], relations: [[0, 1], [1, 2]] })
    assert('中文元素可用', r.ok === true, r.error && r.error.message)
    const dump = JSON.stringify(r.value ?? {}) + text(r)
    assert('中文返回不乱码', dump.includes('甲') && dump.includes('丙'), dump.slice(0, 80))
  }

  console.log('-- 大输入：解析边界 --')
  {
    const make = (n) => '1' + '+1'.repeat(n - 1)
    const ok = await run({ operation: 'kernel', capability: 'simplify', expr: make(2000) })
    assert('2000 项连加正常返回 2000', ok.ok === true && text(ok).includes('2000'), (ok.error && ok.error.message) || text(ok).slice(0, 40))

    const over = await run({ operation: 'kernel', capability: 'simplify', expr: make(3000) })
    assert('3000 项超边界给 syntax 而非崩', over.ok === false && over.error && over.error.type === 'syntax', JSON.stringify(over.error || {}).slice(0, 100))
    assert('超边界提示说明量级与做法', String((over.error || {}).hint || '').includes('2900'), String((over.error || {}).hint || '').slice(0, 60))
  }

  console.log('-- 大结果：不得被 numpy 省略 --')
  {
    const n = 120
    const m = []
    for (let i = 0; i < n; i += 1) {
      const row = []
      for (let j = 0; j < n; j += 1) row.push(i === j ? 2 : (Math.abs(i - j) === 1 ? 1 : 0))
      m.push(row)
    }
    const r = await run({ operation: 'kernel', capability: 'linalg', op: 'inv', matrix: m })
    const body = String((r.value || {}).value || '')
    console.log('     120x120 求逆返回 ' + body.length + ' 字节')
    assert('120x120 求逆成功', r.ok === true, r.error && r.error.message)
    assert('完整返回未被省略', body.length > 150000 && !body.includes('...'), 'len=' + body.length)
    assert('返回带 shape', Array.isArray((r.value || {}).shape) && (r.value || {}).shape[1] === 120, JSON.stringify((r.value || {}).shape))
  }

  console.log('-- 超时：必须立刻换新内核（曾拖死后续 16~19 s）--')
  {
    let timedOut = false
    let hint = ''
    try { await kcall('integrate', { expr: 'exp(x^2)*sin(x)^2', var: 'x' }, 300) } catch (e) { timedOut = e && e.type === 'timeout'; hint = (e && e.hint) || '' }
    assert('长计算按 timeout 报错', timedOut === true, '未超时')
    assert('超时提示说明会重启', hint.includes('重启'), hint.slice(0, 60))

    const t = performance.now()
    const quick = await run({ operation: 'kernel', capability: 'simplify', expr: 'z+z' })
    const ms = performance.now() - t
    console.log('     超时后轻量调用 ' + ms.toFixed(0) + ' ms')
    assert('超时后轻量调用成功', quick.ok === true, quick.error && quick.error.message)
    assert('超时后轻量调用 < 5s（旧版 16~19s）', ms < 5000, ms.toFixed(0) + 'ms')

    let again = false
    try { await kcall('integrate', { expr: 'exp(x^3)*cos(x)', var: 'x' }, 300) } catch (e) { again = e && e.type === 'timeout' }
    const after = await run({ operation: 'kernel', capability: 'simplify', expr: 'u+u' })
    assert('冷却期内再超时也不拖死后续', again === true && after.ok === true, 'timeout=' + again + ' ok=' + after.ok)
  }

  console.log('-- 正常关闭后能重新拉起 --')
  {
    await kernelMod.shutdownKernel()
    const r = await run({ operation: 'kernel', capability: 'simplify', expr: 'w+w' })
    assert('shutdown 后再调用自动重启', r.ok === true && text(r).includes('2*w'), r.error && r.error.message)
  }
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { console.log('失败：\n' + fails.join('\n')); process.exit(1) }
  process.exit(0)
}
