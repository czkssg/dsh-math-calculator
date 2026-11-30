/**
 * r142 —— W16：拓扑与范畴（同调/持续同调、格论、范畴论、泛函分析算子、理想运算、p-进与 L 函数）。
 *
 * 全部走 tool.execute 端到端；锚点取独立来源（环面 Betti [1,2,1]、S² 的 [1,0,1] 与 Euler 2、
 * 菱形格与 M3/B3 的判别、函子与自然变换的教科书小例、Catalan 常数、ζ(2)），不拿同一实现当标准答案。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const py = process.env['LOCALMATH_PYTHON'] ?? 'python'
const probe = spawnSync(py, ['--version'], { encoding: 'utf8' })
if (probe.error || probe.status !== 0) {
  console.log('  skip 本机无 Python，内核测试跳过')
  process.exit(0)
}

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w16-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const tool = toolMod.mathExecuteTool

const passes = []
const fails = []
const assert = (name, cond, detail) => {
  if (cond) passes.push(name)
  else fails.push(name + (detail === undefined ? '' : ' —— ' + String(detail)))
}
const run = (args) => tool.execute(args, {})
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, k) => (r && r.value ? r.value[k] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const arr = (x) => (Array.isArray(x) ? x : [])
const eqArr = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const kernel = (capability, extra) => Object.assign({ operation: 'kernel', capability }, extra)

const TORUS_CW = [1, 2, 1]
const TORUS_CHAIN = [[[0, 0]], [[0], [0]]]
const SPHERE_FACETS = [[0, 1, 2], [0, 1, 3], [0, 2, 3], [1, 2, 3]]
const DIAMOND = { elements: ['a', 'b', 'c', 'd'], relations: [[0, 1], [0, 2], [1, 3], [2, 3]] }
const M3 = { elements: ['0', 'a', 'b', 'c', '1'], relations: [[0, 1], [0, 2], [0, 3], [1, 4], [2, 4], [3, 4]] }
const B3 = {
  elements: ['0', 'a', 'b', 'c', 'ab', 'ac', 'bc', '1'],
  relations: [[0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [0, 6], [0, 7], [1, 4], [1, 5], [2, 4], [2, 6], [3, 5], [3, 6], [4, 7], [5, 7], [6, 7]],
}

try {
  // ── 同调：CW / 链复形 / 单纯复形 / 持续同调 ──
  const cw = await run(kernel('homology', { op: 'cw', cells: TORUS_CW }))
  assert('homology cw 可算', cw.ok === true, JSON.stringify(cw.error))
  assert('环面 Betti = [1,2,1]', eqArr(val(cw, 'betti'), [1, 2, 1]), JSON.stringify(val(cw, 'betti')))
  assert('环面 Euler 示性数 = 0', val(cw, 'euler') === 0, val(cw, 'euler'))
  assert('环面 CW 胞腔数 = [1,2,1]', eqArr(val(cw, 'cells'), TORUS_CW), JSON.stringify(val(cw, 'cells')))

  const chain = await run(kernel('homology', { op: 'chain', boundaryMaps: TORUS_CHAIN }))
  assert('homology chain 可算', chain.ok === true, JSON.stringify(chain.error))
  assert('链复形环面 Betti = [1,2,1]', eqArr(val(chain, 'betti'), [1, 2, 1]), JSON.stringify(val(chain, 'betti')))
  assert('链复形边界秩 = [0,0,0]', eqArr(val(chain, 'ranks'), [0, 0, 0]), JSON.stringify(val(chain, 'ranks')))
  assert('环面链维数 = [1,2,1]', eqArr(val(chain, 'chainDims'), TORUS_CW), JSON.stringify(val(chain, 'chainDims')))

  const sphere = await run(kernel('homology', { op: 'simplicial', facets: SPHERE_FACETS }))
  assert('四面体边界 Betti = [1,0,1]', eqArr(val(sphere, 'betti'), [1, 0, 1]), JSON.stringify(val(sphere, 'betti')))
  assert('S² Euler = 2', val(sphere, 'euler') === 2, val(sphere, 'euler'))
  assert('f-向量 = [4,6,4]', eqArr(val(sphere, 'fVector'), [4, 6, 4]), JSON.stringify(val(sphere, 'fVector')))
  assert('复形维数 = 2', val(sphere, 'dimension') === 2, val(sphere, 'dimension'))

  const persist = await run(kernel('homology', { op: 'persistent', points: [[0, 0], [1, 0]], maxDistance: 2 }))
  assert('持续同调可算', persist.ok === true, JSON.stringify(persist.error))
  assert('两点 H0 有 2 条持续条', arr(val(persist, 'bars')).length === 2, JSON.stringify(val(persist, 'bars')))
  assert('两点 H0 一条有限一条无限',
    arr(val(persist, 'bars')).filter((b) => b.death === null).length === 1,
    JSON.stringify(val(persist, 'bars')))
  assert('持续同调单纯形数 = 3', val(persist, 'simplexCount') === 3, val(persist, 'simplexCount'))

  const hDefault = await run(kernel('homology', { facets: SPHERE_FACETS }))
  assert('homology 不带 op 仍按单纯复形（Betti [1,0,1]）',
    eqArr(val(hDefault, 'betti'), [1, 0, 1]), JSON.stringify(val(hDefault, 'betti')))

  // ── 序与格 ──
  const lattice = await run(kernel('order', { op: 'lattice', poset: DIAMOND }))
  assert('菱形格可算', lattice.ok === true, JSON.stringify(lattice.error))
  assert('菱形格 isLattice', val(lattice, 'isLattice') === true, JSON.stringify(val(lattice, 'missing')))
  assert('菱形格 meet 表',
    eqArr(val(lattice, 'meetTable'), [[0, 0, 0, 0], [0, 1, 0, 1], [0, 0, 2, 2], [0, 1, 2, 3]]),
    JSON.stringify(val(lattice, 'meetTable')))
  assert('菱形格 join 表',
    eqArr(val(lattice, 'joinTable'), [[0, 1, 2, 3], [1, 1, 3, 3], [2, 3, 2, 3], [3, 3, 3, 3]]),
    JSON.stringify(val(lattice, 'joinTable')))
  assert('菱形格有界', val(lattice, 'bounded') === true, val(lattice, 'bounded'))

  const distDiamond = await run(kernel('order', { op: 'distributive', poset: DIAMOND }))
  assert('菱形格是分配格', val(distDiamond, 'isDistributive') === true, JSON.stringify(val(distDiamond)))
  const distM3 = await run(kernel('order', { op: 'distributive', poset: M3 }))
  assert('M3 不是分配格', val(distM3, 'isDistributive') === false, JSON.stringify(val(distM3)))
  assert('M3 反例数 = 6', val(distM3, 'numeric') === 6, val(distM3, 'numeric'))
  const distB3 = await run(kernel('order', { op: 'distributive', poset: B3 }))
  assert('B3 是分配格', val(distB3, 'isDistributive') === true, JSON.stringify(val(distB3)))

  const boolB3 = await run(kernel('order', { op: 'boolean', poset: B3 }))
  assert('B3 是布尔代数', val(boolB3, 'isBoolean') === true, JSON.stringify(val(boolB3)))
  assert('B3 原子数 = 3', arr(val(boolB3, 'atoms')).length === 3, JSON.stringify(val(boolB3, 'atoms')))
  assert('B3 元素数 = 2^3', val(boolB3, 'numeric') === 8, val(boolB3, 'numeric'))
  assert('B3 补元唯一', val(boolB3, 'uniqueComplement') === true, val(boolB3, 'uniqueComplement'))

  const galois = await run(kernel('order', { op: 'galois',
    posetA: { elements: ['a', 'b'], relations: [[0, 1]] },
    posetB: { elements: ['x'], relations: [] },
    fMap: [0, 0], gMap: [1] }))
  assert('伽罗瓦连接成立', val(galois, 'isGalois') === true, JSON.stringify(val(galois)))
  assert('伽罗瓦单位与余单位都成立',
    val(galois, 'unitHolds') === true && val(galois, 'counitHolds') === true, JSON.stringify(val(galois)))

  const verifyOrder = await run(kernel('order', { elements: ['a', 'b', 'c'], relations: [[0, 1], [1, 2]] }))
  assert('order 不带 op 仍判全序', val(verifyOrder, 'kind') === 'total' || String(val(verifyOrder, 'kind')).includes('全序'),
    val(verifyOrder, 'kind'))
  assert('三元素链极小元 [a]', eqArr(val(verifyOrder, 'minimal'), ['a']), JSON.stringify(val(verifyOrder, 'minimal')))

  // ── 范畴论 ──
  const catVerify = await run(kernel('category', {
    objects: ['a', 'b'],
    morphisms: [{ name: 'f', from: 'a', to: 'b' }, { name: 'g', from: 'b', to: 'a' }],
    composition: [] }))
  assert('范畴公理检查通过', val(catVerify, 'valid') === true, JSON.stringify(val(catVerify)))

  const functorArgs = {
    objects: ['A', 'B'],
    morphisms: [{ name: 'idA', from: 'A', to: 'A' }, { name: 'idB', from: 'B', to: 'B' }, { name: 'f', from: 'A', to: 'B' }],
    composition: [],
    functorObjects: { A: 'X', B: 'Y' },
  }
  const functorGood = await run(kernel('category', Object.assign({ op: 'functor' }, functorArgs, {
    functorMorphisms: { idA: 'idX', idB: 'idY', f: 'g' },
    targetMorphisms: [{ name: 'idX', from: 'X', to: 'X' }, { name: 'idY', from: 'Y', to: 'Y' }, { name: 'g', from: 'X', to: 'Y' }],
    targetComposition: [] })))
  assert('合法函子判成立', val(functorGood, 'isFunctor') === true, JSON.stringify(val(functorGood)))
  const functorBad = await run(kernel('category', Object.assign({ op: 'functor' }, functorArgs, {
    functorMorphisms: { idA: 'idX', idB: 'idY', f: 'gRev' },
    targetMorphisms: [{ name: 'idX', from: 'X', to: 'X' }, { name: 'idY', from: 'Y', to: 'Y' }, { name: 'gRev', from: 'Y', to: 'X' }],
    targetComposition: [] })))
  assert('方向反了的函子判不成立', val(functorBad, 'isFunctor') === false, JSON.stringify(val(functorBad)))
  assert('坏函子报出 dom/cod 两条问题', arr(val(functorBad, 'problems')).length === 2, JSON.stringify(val(functorBad, 'problems')))

  const targetMorphisms = [
    { name: 'idX', from: 'X', to: 'X' }, { name: 'idY', from: 'Y', to: 'Y' },
    { name: 'g', from: 'X', to: 'Y' }, { name: 'h', from: 'X', to: 'Y' },
  ]
  const targetComposition = [['idX', 'g', 'g'], ['g', 'idY', 'g'], ['idX', 'h', 'h'], ['h', 'idY', 'h']]
  const naturalArgs = {
    op: 'natural',
    objects: ['A', 'B'],
    morphisms: [{ name: 'f', from: 'A', to: 'B' }],
    composition: [],
    components: { A: 'idX', B: 'idY' },
    targetMorphisms,
    targetComposition,
  }
  const naturalGood = await run(kernel('category', Object.assign({}, naturalArgs, {
    functors: [{ name: 'F', objects: { A: 'X', B: 'Y' }, morphisms: { f: 'g' } },
               { name: 'G', objects: { A: 'X', B: 'Y' }, morphisms: { f: 'g' } }] })))
  assert('自然变换成立', val(naturalGood, 'isNatural') === true, JSON.stringify(val(naturalGood)))
  assert('自然变换检查了 1 个方块', val(naturalGood, 'squares') === 1, val(naturalGood, 'squares'))
  const naturalBad = await run(kernel('category', Object.assign({}, naturalArgs, {
    functors: [{ name: 'F', objects: { A: 'X', B: 'Y' }, morphisms: { f: 'g' } },
               { name: 'G', objects: { A: 'X', B: 'Y' }, morphisms: { f: 'h' } }] })))
  assert('方块不交换判不成立', val(naturalBad, 'isNatural') === false, JSON.stringify(val(naturalBad)))

  const limit = await run(kernel('category', { op: 'limit',
    diagram: { objects: [{ name: 'A', size: 2 }, { name: 'B', size: 2 }], morphisms: [{ from: 'A', to: 'B', map: [0, 1] }] } }))
  assert('极限基数为 2', val(limit, 'limitSize') === 2, val(limit, 'limitSize'))
  assert('余极限基数为 2', val(limit, 'colimitSize') === 2, val(limit, 'colimitSize'))

  const word = await run(kernel('category', { op: 'word', generators: ['a', 'b'],
    relations: [['ab', 'ba']], wordA: 'ab', wordB: 'ba', maxWordLength: 6 }))
  assert('ab 与 ba 在交换群下等价', val(word, 'equivalent') === true, JSON.stringify(val(word)))
  assert('等价路径长度 = 1', val(word, 'distance') === 1, val(word, 'distance'))

  const monad = await run(kernel('category', { op: 'monad', monadMap: { kind: 'power', size: 3 } }))
  assert('幂集 monad 三条律成立', val(monad, 'isMonad') === true, JSON.stringify(val(monad, 'laws')))
  assert('幂集 monad T(S) 基数 = 8', val(monad, 'tSize') === 8, val(monad, 'tSize'))

  // ── 泛函分析：算子 ──
  const hilbert = await run(kernel('operator', { op: 'hilbert',
    vectors: [[1, 0], [0, 1], [1, 1]], dualVector: [1, 1] }))
  assert('Hilbert 空间可算', hilbert.ok === true, JSON.stringify(hilbert.error))
  assert('三个向量秩为 2', val(hilbert, 'rank') === 2, val(hilbert, 'rank'))
  assert('正交化后基仍为 e1,e2',
    eqArr(val(hilbert, 'orthonormalBasis'), [[1, 0], [0, 1]]), JSON.stringify(val(hilbert, 'orthonormalBasis')))
  assert('投影到张成空间后残差为 0', near(val(hilbert, 'projectionResidual'), 0, 1e-12), val(hilbert, 'projectionResidual'))

  const dual = await run(kernel('operator', { op: 'dual', matrix: [[1, 2], [3, 4]], dualVector: [1, 0] }))
  assert('1-范数 = 6', near(val(dual, 'norm1'), 6, 1e-12), val(dual, 'norm1'))
  assert('∞-范数 = 7', near(val(dual, 'normInf'), 7, 1e-12), val(dual, 'normInf'))
  assert('对偶范数映射给出 7 / 6',
    near(val(dual, 'dualNorm') && val(dual, 'dualNorm').toNorm1, 7, 1e-12) &&
    near(val(dual, 'dualNorm') && val(dual, 'dualNorm').toNormInf, 6, 1e-12),
    JSON.stringify(val(dual, 'dualNorm')))

  const compact = await run(kernel('operator', { op: 'compact', matrix: [[3, 0, 0], [0, 1, 0], [0, 0, 0.1]] }))
  assert('紧算子奇异值 = [3,1,0.1]',
    eqArr(arr(val(compact, 'singularValues')).map((v) => Number(v.toFixed(6))), [3, 1, 0.1]),
    JSON.stringify(val(compact, 'singularValues')))
  assert('Fredholm 指标 = 0', val(compact, 'fredholmIndex') === 0, val(compact, 'fredholmIndex'))

  const banach = await run(kernel('operator', { op: 'banach', matrix: [[0.5, 0], [0, 0.2]] }))
  assert('压缩算子谱半径 = 0.5', near(val(banach, 'spectralRadius'), 0.5, 1e-12), val(banach, 'spectralRadius'))
  assert('压缩算子判为压缩', val(banach, 'contraction') === true, JSON.stringify(val(banach)))

  const opDefault = await run(kernel('operator', { matrix: [[2, 0], [0, 3]] }))
  assert('operator 不带 op 仍给谱半径 3', near(val(opDefault, 'spectralRadius'), 3, 1e-12), val(opDefault, 'spectralRadius'))

  // ── 交换代数：理想运算 ──
  const ideal = await run(kernel('algebra', { op: 'ideal', idealGenerators: ['x^2-1', 'y-x'] }))
  assert('理想 Groebner 基可算', ideal.ok === true, JSON.stringify(ideal.error))
  assert('理想基含 2 个元', arr(val(ideal, 'groebnerBasis')).length === 2, JSON.stringify(val(ideal, 'groebnerBasis')))
  assert('理想不是单位理想', val(ideal, 'isUnitIdeal') === false, val(ideal, 'isUnitIdeal'))

  const memberYes = await run(kernel('algebra', { op: 'ideal_member', idealGenerators: ['x^2-1'], member: 'x^2-1' }))
  assert('生成元属于理想', val(memberYes, 'inIdeal') === true, JSON.stringify(val(memberYes)))
  const memberNo = await run(kernel('algebra', { op: 'ideal_member', idealGenerators: ['x^2-1'], member: 'x+1' }))
  assert('x+1 不属于 <x^2-1>', val(memberNo, 'inIdeal') === false, JSON.stringify(val(memberNo)))

  const inter = await run(kernel('algebra', { op: 'ideal_intersection', idealA: ['x'], idealB: ['y'] }))
  assert('<x> ∩ <y> 的基含 1 个元', arr(val(inter, 'groebnerBasis')).length === 1, JSON.stringify(val(inter, 'groebnerBasis')))
  const prod = await run(kernel('algebra', { op: 'ideal_product', idealA: ['x'], idealB: ['y'] }))
  assert('<x><y> 的基含 1 个元', arr(val(prod, 'groebnerBasis')).length === 1, JSON.stringify(val(prod, 'groebnerBasis')))
  const sum = await run(kernel('algebra', { op: 'ideal_sum', idealA: ['x^2-1'], idealB: ['y-x'] }))
  assert('理想和与直接生成同基',
    eqArr(val(sum, 'groebnerBasis'), val(ideal, 'groebnerBasis')), JSON.stringify(val(sum, 'groebnerBasis')))

  // ── 代数数论：p-进与 L 函数 ──
  const local = await run(kernel('numberfield', { op: 'local', rational: '5/8', primeP: 5 }))
  assert('p-进赋值可算', local.ok === true, JSON.stringify(local.error))
  assert('v_5(5/8) = 1', val(local, 'valuation') === 1, val(local, 'valuation'))
  assert('|5/8|_5 = 0.2', near(val(local, 'absValue'), 0.2, 1e-12), val(local, 'absValue'))
  assert('p-进单位 = 1/8', String(val(local, 'unit')) === '1/8', val(local, 'unit'))
  assert('剩余域阶 = 5', val(local, 'residueFieldOrder') === 5, val(local, 'residueFieldOrder'))
  const local25 = await run(kernel('numberfield', { op: 'local', rational: '25/4', primeP: 5 }))
  assert('v_5(25/4) = 2', val(local25, 'valuation') === 2, val(local25, 'valuation'))
  assert('|25/4|_5 = 0.04', near(val(local25, 'absValue'), 0.04, 1e-12), val(local25, 'absValue'))

  const lfun = await run(kernel('numberfield', { op: 'lfunction', character: [1, 0, -1, 0], s: 2, terms: 4000 }))
  assert('Dirichlet L 可算', lfun.ok === true, JSON.stringify(lfun.error))
  assert('L(2,χ4) 逼近 Catalan 常数 0.9159656',
    near(val(lfun, 'partialSum'), 0.9159656, 1e-5), val(lfun, 'partialSum'))
  assert('非主特征', val(lfun, 'isPrincipal') === false, val(lfun, 'isPrincipal'))
  const lfunPrincipal = await run(kernel('numberfield', { op: 'lfunction', character: [1], s: 2 }))
  assert('主特征 L(2) 逼近 ζ(2)=1.644934',
    near(val(lfunPrincipal, 'partialSum'), 1.644934, 1e-3), val(lfunPrincipal, 'partialSum'))

  // ── 未知 op：六个能力都必须明确报错，不能静默跑默认分支 ──
  for (const [capability, extra] of [
    ['homology', {}],
    ['order', {}],
    ['category', {}],
    ['operator', {}],
    ['algebra', {}],
    ['numberfield', { poly: 'x^2-5' }],
  ]) {
    const bad = await run(kernel(capability, Object.assign({ op: 'zzz' }, extra)))
    assert(capability + ' 未知 op 报 unknown_subcommand', errType(bad) === 'unknown_subcommand', errType(bad))
  }
} finally {
  if (fails.length === 0) {
    console.log('  通过 ' + passes.length + '，失败 0')
  } else {
    console.log('  通过 ' + passes.length + '，失败 ' + fails.length)
    for (const item of fails) console.log('  ✗ ' + item)
  }
}

process.exit(fails.length === 0 ? 0 : 1)
