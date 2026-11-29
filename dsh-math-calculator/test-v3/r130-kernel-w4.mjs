/** 内核 W4：图论补全（graph_alg 扩 8 个 op）。
 *
 * 覆盖 56 领域 #11 图论的八项缺口：最短路径、连通分量、最小生成树、
 * 顶点着色、中心性、拓扑排序、割点/桥、同构判定。
 *
 * 断言用独立锚点：五点链 0→4 权重和 5、两簇加孤立点共 3 个分量、
 * 三角形 MST 总权重 3（取两条最短边 1 + 2）、K3 色数 3、C4 色数 2、
 * 星形图中心度 3 / 中介 3 / 接近 1、路径 0-1-2 的唯一割点 1。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
if (pythonProbe.status !== 0) {
  console.log('  skip 本机无 Python，内核测试跳过')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w4-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const tool = toolMod.mathExecuteTool

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
const run = (args) => tool.execute(args, {})
const nm = (args) => run({ operation: 'kernel', capability: 'graph_alg', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)

const CHAIN = [[0, 1, 0, 0, 0], [1, 0, 1, 0, 0], [0, 1, 0, 1, 0], [0, 0, 1, 0, 2], [0, 0, 0, 2, 0]]
const TWO = [[0, 1, 1, 0, 0, 0], [1, 0, 1, 0, 0, 0], [1, 1, 0, 0, 0, 0], [0, 0, 0, 0, 1, 0], [0, 0, 0, 1, 0, 0], [0, 0, 0, 0, 0, 0]]
const TRI = [[0, 1, 3], [1, 0, 2], [3, 2, 0]]
const K3 = [[0, 1, 1], [1, 0, 1], [1, 1, 0]]
const C4 = [[0, 1, 0, 1], [1, 0, 1, 0], [0, 1, 0, 1], [1, 0, 1, 0]]
const STAR = [[0, 1, 1, 1], [1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]]
const PATH3 = [[0, 1, 0], [1, 0, 1], [0, 1, 0]]

try {
  console.log('-- 1. 最短路径 --')
  {
    const r = await nm({ op: 'shortest', matrix: CHAIN, sourceNode: 0, sinkNode: 4 })
    assert('0→4 距离 = 5', r.ok === true && val(r, 'distance') === 5, String(val(r, 'distance')))
    assert('路径为 0-1-2-3-4', r.ok === true && (val(r, 'path') || []).join('-') === '0-1-2-3-4', String(val(r, 'path')))
    const bad = await nm({ op: 'shortest', matrix: [[0, 1, 0], [1, 0, 0], [0, 0, 0]], sourceNode: 0, sinkNode: 2 })
    assert('不可达 → no_solution', errType(bad) === 'no_solution', errType(bad))
    const oob = await nm({ op: 'shortest', matrix: CHAIN, sourceNode: 0, sinkNode: 9 })
    assert('节点越界 → no_solution', errType(oob) === 'no_solution', errType(oob))
  }

  console.log('-- 2. 连通分量 --')
  {
    const r = await nm({ op: 'components', matrix: TWO })
    assert('分量数 = 3', r.ok === true && val(r, 'count') === 3, String(val(r, 'count')))
    assert('分量为 [3,2,1]', r.ok === true && JSON.stringify((val(r, 'components') || []).map((g) => g.length)) === '[3,2,1]', String(val(r, 'components')))
  }

  console.log('-- 3. 最小生成树 --')
  {
    const r = await nm({ op: 'mst', matrix: TRI })
    assert('MST 总权重 = 3', r.ok === true && Math.abs(val(r, 'totalWeight') - 3) < 1e-12, String(val(r, 'totalWeight')))
    assert('MST 取 2 条边', r.ok === true && (val(r, 'edges') || []).length === 2, String(val(r, 'edges')))
    assert('MST 连通标记为真', r.ok === true && val(r, 'connected') === true, String(val(r, 'connected')))
  }

  console.log('-- 4. 顶点着色 --')
  {
    const r = await nm({ op: 'coloring', matrix: K3 })
    assert('K3 色数 = 3', r.ok === true && val(r, 'colorCount') === 3, String(val(r, 'colorCount')))
    assert('K3 着色合法', r.ok === true && val(r, 'valid') === true, String(val(r, 'valid')))
    const c4 = await nm({ op: 'coloring', matrix: C4 })
    assert('C4 色数 = 2', c4.ok === true && val(c4, 'colorCount') === 2, String(val(c4, 'colorCount')))
    const tight = await nm({ op: 'coloring', matrix: K3, colorCount: 2 })
    assert('颜色上限太小 → no_solution', errType(tight) === 'no_solution', errType(tight))
  }

  console.log('-- 5. 中心性 --')
  {
    const r = await nm({ op: 'centrality', matrix: STAR })
    const deg = val(r, 'degree') || []
    const bet = val(r, 'betweenness') || []
    const clo = val(r, 'closeness') || []
    assert('星形中心点度 = 3', r.ok === true && deg[0] === 3, String(deg))
    assert('星形中心点中介 = 3', r.ok === true && Math.abs(bet[0] - 3) < 1e-9, String(bet))
    assert('星形中心点接近 = 1', r.ok === true && Math.abs(clo[0] - 1) < 1e-9, String(clo))
    assert('叶子中介 = 0', r.ok === true && Math.abs(bet[1]) < 1e-12, String(bet[1]))
  }

  console.log('-- 6. 拓扑排序 --')
  {
    const r = await nm({ op: 'toposort', matrix: [[0, 1, 0], [0, 0, 1], [0, 0, 0]] })
    assert('链 0→1→2 拓扑序', r.ok === true && (val(r, 'order') || []).join(',') === '0,1,2', String(val(r, 'order')))
    const cyc = await nm({ op: 'toposort', matrix: [[0, 1], [1, 0]] })
    assert('有环 → no_solution', errType(cyc) === 'no_solution', errType(cyc))
    const loop = await nm({ op: 'toposort', matrix: [[1, 0], [0, 0]] })
    assert('自环 → no_solution', errType(loop) === 'no_solution', errType(loop))
  }

  console.log('-- 7. 割点与桥 --')
  {
    const r = await nm({ op: 'articulation', matrix: PATH3 })
    assert('路径 0-1-2 割点 = [1]', r.ok === true && (val(r, 'articulationPoints') || []).join(',') === '1', String(val(r, 'articulationPoints')))
    assert('路径 0-1-2 桥 = 2 条', r.ok === true && (val(r, 'bridges') || []).length === 2, String(val(r, 'bridges')))
    const k3 = await nm({ op: 'articulation', matrix: K3 })
    assert('K3 无割点无桥', k3.ok === true && (val(k3, 'articulationPoints') || []).length === 0 && (val(k3, 'bridges') || []).length === 0, String(val(k3, 'bridges')))
  }

  console.log('-- 8. 同构判定 --')
  {
    const same = await nm({ op: 'isomorphic', matrix: PATH3, matrixB: [[0, 0, 1], [0, 0, 1], [1, 1, 0]] })
    assert('P3 与自身重标号同构', same.ok === true && val(same, 'isomorphic') === true, String(val(same, 'isomorphic')))
    assert('同构给出映射长度 3', same.ok === true && (val(same, 'mapping') || []).length === 3, String(val(same, 'mapping')))
    const diff = await nm({ op: 'isomorphic', matrix: PATH3, matrixB: K3 })
    assert('P3 与 K3 不同构', diff.ok === true && val(diff, 'isomorphic') === false, String(val(diff, 'isomorphic')))
    const size = await nm({ op: 'isomorphic', matrix: [[0, 1], [1, 0]], matrixB: K3 })
    assert('阶数不同 → no_solution', errType(size) === 'no_solution', errType(size))
  }

  console.log('-- 9. 拒绝路径与回归 --')
  {
    const unknown = await nm({ op: 'nonexistent', matrix: K3 })
    assert('未知 op → unknown_subcommand', errType(unknown) === 'unknown_subcommand', errType(unknown))
    const missing = await nm({ op: 'mst' })
    assert('缺 matrix → missing_params', errType(missing) === 'missing_params', errType(missing))
    const matching = await nm({ op: 'matching', matrix: [[0, 1, 0], [1, 0, 1], [0, 1, 0]] })
    assert('matching 旧分支未退步（2 条边）', matching.ok === true && (val(matching, 'pairs') || []).length === 2, String(val(matching, 'pairs')))
    const flow = await nm({ op: 'flow', matrix: [[0, 3, 2], [0, 0, 2], [0, 0, 0]], sourceNode: 0, sinkNode: 2 })
    assert('flow 旧分支未退步（最大流 4）', flow.ok === true && Math.abs(Number(val(flow, 'numeric')) - 4) < 1e-9, String(val(flow, 'numeric')))
  }
} catch (e) {
  fails.push('异常：' + (e && e.message ? e.message : String(e)))
  console.log('  FAIL 异常：' + (e && e.stack ? e.stack : String(e)))
}

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  - ' + f); process.exitCode = 1 }
process.exit(fails.length > 0 ? 1 : 0)
