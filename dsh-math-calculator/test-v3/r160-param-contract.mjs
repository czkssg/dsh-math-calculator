/** 参数契约与错误可操作性（第十批压测产物）。
 *
 * 守护三件实测暴露的问题：
 *  1. 内核整数规划在默认无上界时 HiGHS 报 Model error（Bounds 不接受 None）→ 全部 MILP 失败；
 *  2. schema 声明 topology structure 的 kind/levels 是顶层别名，dispatch 只合并了 area → 顶层 kind 被静默丢弃；
 *  3. hierarchy 的 levels 必须是名称数组，把「层数」传进去时旧提示没点明。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
const hasPython = pythonProbe.status === 0
const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-pc-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
const assert = (name, cond, detail) => { if (cond) { pass += 1; console.log('  ok   ' + name) } else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')) } }
const run = (args) => tool.execute(args, {})
const txt = (r) => String((r && r.result) ?? '')

try {
  if (hasPython) {
    console.log('-- 内核整数规划（默认无上界不再 Model error）--')
    {
      const base = { operation: 'kernel', capability: 'optimize', op: 'integer', cost: [3, 2], intVars: [0, 1], ineqMatrix: [[1, 1], [1, 0]], ineqVector: [4, 2] }
      const mx = await run({ ...base, maximize: true })
      assert('max: x=[2,2] 目标 10（独立锚点：手算分支定界）', mx.ok === true && /x=\[2, 2\]/.test(txt(mx)) && /目标 10/.test(txt(mx)), txt(mx).slice(0, 120))
      const mn = await run(base)
      assert('min: x=[0,0] 目标 0', mn.ok === true && /x=\[0, 0\]/.test(txt(mn)) && /目标 0/.test(txt(mn)), txt(mn).slice(0, 120))
      const val = mx.value && Array.isArray(mx.value.solution) ? mx.value.solution : null
      assert('value.solution 是数值数组 [2,2]', val !== null && val[0] === 2 && val[1] === 2, String(val))
    }
    console.log('-- 整数规划显式 null 上界：无界要报 no_solution，不能 internal --')
    {
      const r = await run({ operation: 'kernel', capability: 'optimize', op: 'integer', cost: [1, 1], maximize: true, intVars: [0, 1], bounds: [[0, 4], [0, null]] })
      assert('无界 → ok=false 且 type=no_solution', r.ok === false && r.error && r.error.type === 'no_solution', String(r.error && r.error.type))
    }
    console.log('-- 数论缺 op 的提示可操作 --')
    {
      const r = await run({ operation: 'kernel', capability: 'number_theory', n: 360 })
      assert('缺 op → 报错且 hint 列出可用 op', r.ok === false && String(r.error && r.error.hint).includes('divisors'), String(r.error && r.error.hint).slice(0, 90))
    }
  } else {
    console.log('  skip 本机无 Python，内核相关断言跳过')
  }

  console.log('-- topology structure 的三种写法都要能用 --')
  {
    const nestedNoKind = await run({ operation: 'topology', kind: 'building', topology: { action: 'structure', building: { floors: 99, footprintM2: 3000 } } })
    assert('顶层 kind + 嵌套缺 kind（此前静默丢弃）', nestedNoKind.ok === true && /层数 99/.test(txt(nestedNoKind)), txt(nestedNoKind).slice(0, 120))
    const flat = await run({ operation: 'topology', kind: 'building', levels: 99, area: 3000, topology: { action: 'structure' } })
    assert('扁平顶层 kind/levels/area', flat.ok === true && /层数 99/.test(txt(flat)), txt(flat).slice(0, 120))
    const nested = await run({ operation: 'topology', topology: { action: 'structure', building: { kind: 'building', floors: 99, footprintM2: 3000 } } })
    assert('规范嵌套写法', nested.ok === true && /层数 99/.test(txt(nested)), txt(nested).slice(0, 120))
    const vehicle = await run({ operation: 'topology', kind: 'vehicle', massKg: 500000, speedKph: 300, energyJ: 1.7e9, energyPerKmJ: 5.7e6, topology: { action: 'structure' } })
    assert('载具扁平：500t/300km/h/1.7GJ → 续航约 298.2 km', vehicle.ok === true && /298\.2/.test(txt(vehicle)), txt(vehicle).slice(0, 140))
  }

  console.log('-- hierarchy：levels 是名称数组，不是层数 --')
  {
    const wrong = await run({ operation: 'hierarchy', hierarchy: { levels: 99, base: 3 } })
    assert('传数字 levels → missing_params 且点明「名称数组」', wrong.ok === false && wrong.error && wrong.error.type === 'missing_params' && String(wrong.error.message).includes('名称数组'), String(wrong.error && wrong.error.message).slice(0, 100))
    const right = await run({ operation: 'hierarchy', hierarchy: { levels: ['师', '团', '营'], tree: [3, 3], base: 10 } })
    assert('正确写法 → 一个师 90 人（3×3×10）', right.ok === true && /90/.test(txt(right)) && /师/.test(txt(right)), txt(right).slice(-160))
    const deep = await run({ operation: 'hierarchy', hierarchy: { levels: Array.from({ length: 99 }, (_, i) => 'L' + (i + 1)), tree: Array(98).fill(3), base: 3 } })
    assert('99 层 3 进制不溢出（3^99 ≈ 1.7e47）', deep.ok === true && /1\.7\d*e\+47/.test(txt(deep)), txt(deep).slice(0, 120))
  }
} catch (e) {
  fails.push('THROW ' + String(e && e.message))
  console.log('  FAIL throw :: ' + String(e && e.stack).slice(0, 300))
}

console.log('---')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { console.log(fails.join('\n')); process.exit(1) }
process.exit(0)
