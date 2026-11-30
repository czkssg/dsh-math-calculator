/**
 * r141 —— W15：表示论（对称群特征标 / 分解 / 张量积 / 诱导 / Schur / Polya / 群环域）、
 * 李理论（根系 / Weyl 群 / 指数映射 / Casimir）与微分几何扩展（Christoffel / 测地线 /
 * Lie 导数 / 外微分 / 协变导数 / n 维流形量）。
 *
 * 全部走 tool.execute 端到端，锚点取独立来源（S3 特征标表、Weyl 群阶公式、球面 Ricci=2、
 * 赤道大圆弧长=1 等），不拿同一实现当标准答案。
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

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w15-'))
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

try {
  // ── 表示论：S_n 特征标表 ──
  const s3 = await run(kernel('grouprep', { op: 'characters', symmetricOrder: 3 }))
  assert('S3 特征标表可算', s3.ok === true, JSON.stringify(s3.error))
  assert('S3 阶为 3（对称群下标 n）', val(s3, 'order') === 3, val(s3, 'order'))
  assert('S3 有 3 个不可约表示', arr(val(s3, 'partitions')).length === 3, JSON.stringify(val(s3, 'partitions')))
  assert(
    'S3 特征标表 = [[1,1,1],[-1,0,2],[1,-1,1]]',
    eqArr(val(s3, 'characterTable'), [[1, 1, 1], [-1, 0, 2], [1, -1, 1]]),
    JSON.stringify(val(s3, 'characterTable')),
  )
  assert('S3 不可约维数 = [1,2,1]', eqArr(val(s3, 'dimensions'), [1, 2, 1]), JSON.stringify(val(s3, 'dimensions')))
  assert('S3 维数平方和 = 3! = 6', val(s3, 'numeric') === 6, val(s3, 'numeric'))

  const s4 = await run(kernel('grouprep', { op: 'characters', symmetricOrder: 4 }))
  assert(
    'S4 不可约维数 = [1,3,2,3,1]',
    eqArr(val(s4, 'dimensions'), [1, 3, 2, 3, 1]),
    JSON.stringify(val(s4, 'dimensions')),
  )

  // ── 分解：正则表示（恒等类上取 6，其余 0）→ 每个不可约按维数出现 ──
  const dec = await run(kernel('grouprep', { op: 'decompose', symmetricOrder: 3, parts: [0, 0, 6] }))
  assert('正则表示分解成功', dec.ok === true, JSON.stringify(dec.error))
  assert(
    '正则表示 = 1[3] + 2[2,1] + 1[1^3]',
    eqArr(val(dec, 'multiplicities'), [1, 2, 1]),
    JSON.stringify(val(dec, 'multiplicities')),
  )

  const decStd = await run(kernel('grouprep', { op: 'decompose', symmetricOrder: 3, parts: [-1, 0, 2] }))
  assert(
    '标准表示（特征标 [-1,0,2]）分解为 [2,1]',
    eqArr(val(decStd, 'multiplicities'), [0, 1, 0]),
    JSON.stringify(val(decStd, 'multiplicities')),
  )

  // ── 张量积：[2,1] ⊗ [2,1] = [3] + [2,1] + [1^3]（维数 2×2=4=1+2+1）──
  const ten = await run(kernel('grouprep', { op: 'tensor', symmetricOrder: 3, lambda: [2, 1], mu: [2, 1] }))
  assert('张量积分解成功', ten.ok === true, JSON.stringify(ten.error))
  assert(
    '[2,1]⊗[2,1] = [3]+[2,1]+[1^3]',
    eqArr(val(ten, 'multiplicities'), [1, 1, 1]),
    JSON.stringify(val(ten, 'multiplicities')),
  )

  // ── 诱导：S2 的平凡 [2] 诱导到 S3 = [3] + [2,1]（置换表示）──
  const ind = await run(kernel('grouprep', { op: 'induced', symmetricOrder: 3, parts: [2] }))
  assert('诱导表示可算', ind.ok === true, JSON.stringify(ind.error))
  assert(
    'S2[2] ↑ S3 = [3]+[2,1]',
    eqArr(
      arr(val(ind, 'irreducibles')).map((x) => x.partition),
      [[3], [2, 1]],
    ),
    JSON.stringify(val(ind, 'irreducibles')),
  )

  // ── Schur 引理：不可约 ↔ 中心化子维数 1 ──
  const schurIrr = await run(
    kernel('grouprep', {
      op: 'schur',
      matrix: [
        [[0, -1], [1, -1]],
        [[0, 1], [1, 0]],
      ],
    }),
  )
  assert('S3 标准表示中心化子维数 = 1', val(schurIrr, 'centralizerDimension') === 1, val(schurIrr, 'centralizerDimension'))
  assert('S3 标准表示判定为不可约', val(schurIrr, 'irreducible') === true, val(schurIrr, 'irreducible'))

  const schurRed = await run(
    kernel('grouprep', { op: 'schur', matrix: [[[0, -1], [1, 0]]] }),
  )
  assert('单个 90° 旋转的中心化子维数 = 2', val(schurRed, 'centralizerDimension') === 2, val(schurRed, 'centralizerDimension'))
  assert('单个 90° 旋转判定为可约', val(schurRed, 'irreducible') === false, val(schurRed, 'irreducible'))

  // ── Polya：D4 的 2 色 / 3 色着色数（Burnside）──
  const polya2 = await run(
    kernel('grouprep', { op: 'polya', generators: [[1, 2, 3, 0], [0, 3, 2, 1]], colorCount: 2 }),
  )
  assert('D4 群阶 = 8', val(polya2, 'order') === 8, val(polya2, 'order'))
  assert('D4 2 色着色数 = 6', val(polya2, 'count') === 6, val(polya2, 'count'))
  const polya3 = await run(
    kernel('grouprep', { op: 'polya', generators: [[1, 2, 3, 0], [0, 3, 2, 1]], colorCount: 3 }),
  )
  assert('D4 3 色着色数 = 21', val(polya3, 'count') === 21, val(polya3, 'count'))

  // ── 群环域：Z_p 是域、Z_8 有零因子 ──
  const z7 = await run(kernel('grouprep', { op: 'algebraic', modulus: 7 }))
  assert('Z_7 是域', val(z7, 'isField') === true, val(z7, 'isField'))
  assert('phi(7) = 6', val(z7, 'unitGroupOrder') === 6, val(z7, 'unitGroupOrder'))
  assert('Z_7 的乘法生成元 = 3', val(z7, 'generator') === 3, val(z7, 'generator'))
  const z8 = await run(kernel('grouprep', { op: 'algebraic', modulus: 8 }))
  assert('Z_8 不是域', val(z8, 'isField') === false, val(z8, 'isField'))
  assert('phi(8) = 4', val(z8, 'unitGroupOrder') === 4, val(z8, 'unitGroupOrder'))
  assert('Z_8 找到零因子 2×4', eqArr(val(z8, 'zeroDivisorExample'), [2, 4]), JSON.stringify(val(z8, 'zeroDivisorExample')))

  // ── 李代数：根系与 Weyl 群阶 ──
  const a2 = await run(kernel('lie', { op: 'roots', algebra: 'A2' }))
  assert('A2 正根数 = 3', val(a2, 'positiveRootCount') === 3, val(a2, 'positiveRootCount'))
  assert('A2 根总数 = 6', val(a2, 'rootCount') === 6, val(a2, 'rootCount'))
  const g2 = await run(kernel('lie', { op: 'roots', algebra: 'G2' }))
  assert('G2 正根数 = 6', val(g2, 'positiveRootCount') === 6, val(g2, 'positiveRootCount'))
  assert('G2 根总数 = 12', val(g2, 'rootCount') === 12, val(g2, 'rootCount'))

  const weylA2 = await run(kernel('lie', { op: 'weyl', algebra: 'A2' }))
  assert('Weyl(A2) 阶 = 3! = 6', val(weylA2, 'weylGroupOrder') === 6, val(weylA2, 'weylGroupOrder'))
  const weylB2 = await run(kernel('lie', { op: 'weyl', algebra: 'B2' }))
  assert('Weyl(B2) 阶 = 2^2·2! = 8', val(weylB2, 'weylGroupOrder') === 8, val(weylB2, 'weylGroupOrder'))
  const weylD4 = await run(kernel('lie', { op: 'weyl', algebra: 'D4' }))
  assert('Weyl(D4) 阶 = 2^3·4! = 192', val(weylD4, 'weylGroupOrder') === 192, val(weylD4, 'weylGroupOrder'))

  // ── 指数映射：so(3) 绕 z 转 90° ──
  const expm = await run(kernel('lie', { op: 'expmap', vector: [0, 0, Math.PI / 2] }))
  assert('so(3) 指数映射可算', expm.ok === true, JSON.stringify(expm.error))
  assert(
    '绕 z 轴 90° = [[0,-1,0],[1,0,0],[0,0,1]]',
    eqArr(val(expm, 'matrix'), [[0, -1, 0], [1, 0, 0], [0, 0, 1]]),
    JSON.stringify(val(expm, 'matrix')),
  )
  assert('指数映射结果正交（误差 < 1e-12）', near(val(expm, 'orthogonalityError'), 0, 1e-12), val(expm, 'orthogonalityError'))

  const expmMat = await run(kernel('lie', { op: 'expmap', matrix: [[0, -1], [1, 0]] }))
  assert('exp([[0,-1],[1,0]]) 是旋转（det=1）', near(val(expmMat, 'determinant'), 1, 1e-12), val(expmMat, 'determinant'))
  assert(
    '矩阵指数同样正交（误差 < 1e-12）',
    near(val(expmMat, 'orthogonalityError'), 0, 1e-12),
    val(expmMat, 'orthogonalityError'),
  )

  // ── Casimir：j(j+1) 与表示矩阵的 Σ T_a^2 ──
  const cas1 = await run(kernel('lie', { op: 'casimir', algebra: 'A1', j: 1 }))
  assert('su(2) j=1 的 Casimir = 2', near(val(cas1, 'casimir'), 2, 1e-12), val(cas1, 'casimir'))
  const casHalf = await run(kernel('lie', { op: 'casimir', algebra: 'A1', j: 0.5 }))
  assert('su(2) j=1/2 的 Casimir = 3/4', near(val(casHalf, 'casimir'), 0.75, 1e-12), val(casHalf, 'casimir'))
  assert('j=1/2 的解析式是 3/4', val(casHalf, 'expression') === '3/4', val(casHalf, 'expression'))

  const casGen = await run(
    kernel('lie', {
      op: 'casimir',
      generators: [
        [[0, 0, 0], [0, 0, -1], [0, 1, 0]],
        [[0, 0, 1], [0, 0, 0], [-1, 0, 0]],
        [[0, -1, 0], [1, 0, 0], [0, 0, 0]],
      ],
    }),
  )
  assert(
    'SO(3) j=1 生成元的 ΣT² 本征值全为 -2（实反对称基）',
    eqArr(val(casGen, 'eigenvalues'), [-2, -2, -2]),
    JSON.stringify(val(casGen, 'eigenvalues')),
  )
  assert('Casimir 模长 = 2 = j(j+1)', near(val(casGen, 'casimirMagnitude'), 2, 1e-12), val(casGen, 'casimirMagnitude'))
  assert('Casimir 是标量（表示不可约）', val(casGen, 'isScalar') === true, val(casGen, 'isScalar'))

  // ── 微分几何：球面 Christoffel 与曲率 ──
  const sphere = { metric: [['1', '0'], ['0', 'sin(theta)^2']], coords: ['theta', 'phi'] }
  const chr = await run(kernel('diffgeom', Object.assign({ op: 'christoffel' }, sphere)))
  assert('球面 Christoffel 可算', chr.ok === true, JSON.stringify(chr.error))
  assert('球面只有 2 个独立的非零 Christoffel', arr(val(chr, 'christoffel')).length === 2, JSON.stringify(val(chr, 'christoffel')))
  assert('球面 det g = sin(theta)^2', String(val(chr, 'determinant')).replace(/\s/g, '') === 'sin(theta)**2', val(chr, 'determinant'))

  const man = await run(kernel('diffgeom', Object.assign({ op: 'manifold' }, sphere)))
  assert('球面 Ricci 标量 = 2', String(val(man, 'ricciScalar')).replace(/\s/g, '') === '2', val(man, 'ricciScalar'))
  assert('球面体积元含 sin(theta)', /sin\(theta\)/.test(String(val(man, 'volumeElement'))), val(man, 'volumeElement'))
  assert(
    '球面 Einstein 张量全零（真空）',
    arr(val(man, 'einsteinTensor')).every((row) => arr(row).every((x) => String(x) === '0')),
    JSON.stringify(val(man, 'einsteinTensor')),
  )

  const flat = await run(kernel('diffgeom', { op: 'manifold', metric: [['1', '0'], ['0', '1']], coords: ['x', 'y'] }))
  assert('欧氏平面的 Ricci 标量 = 0', String(val(flat, 'ricciScalar')).replace(/\s/g, '') === '0', val(flat, 'ricciScalar'))

  // ── 测地线：赤道大圆（初速沿 phi）──
  const geo = await run(
    kernel('diffgeom', Object.assign({ op: 'geodesic', point: [Math.PI / 2, 0], velocity: [0, 1], t0: 0, t1: 1, samples: 11 }, sphere)),
  )
  assert('测地线积分成功', geo.ok === true, JSON.stringify(geo.error))
  const traj = arr(val(geo, 'trajectory'))
  assert('赤道测地线的 theta 恒为 π/2', traj.length === 11 && traj.every((row) => near(row[0], Math.PI / 2, 1e-6)), JSON.stringify(traj.slice(0, 3)))
  assert('赤道测地线的 phi 线性增长到 1', traj.length === 11 && near(traj[10][1], 1, 1e-6), JSON.stringify(traj[traj.length - 1]))
  assert('赤道大圆弧长 = 1', near(val(geo, 'length'), 1, 1e-6), val(geo, 'length'))

  // ── Lie 导数：Killing 场与李括号 ──
  const killing = await run(
    kernel('diffgeom', { op: 'liederiv', metric: [['1', '0'], ['0', '1']], coords: ['x', 'y'], fieldX: ['1', '0'] }),
  )
  assert('平移场是 Killing 场（L_X g = 0）', val(killing, 'isKilling') === true, val(killing, 'isKilling'))
  assert(
    'L_X g 矩阵全零',
    arr(val(killing, 'lieDerivativeMetric')).every((row) => arr(row).every((x) => String(x) === '0')),
    JSON.stringify(val(killing, 'lieDerivativeMetric')),
  )

  const bracket = await run(kernel('diffgeom', { op: 'liederiv', fieldX: ['1', '0'], fieldY: ['x', '0'], coords: ['x', 'y'] }))
  assert('[d/dx, x d/dx] = d/dx', eqArr(val(bracket, 'lieBracket'), ['1', '0']), JSON.stringify(val(bracket, 'lieBracket')))

  // ── 外微分：ω = x dy → dω = dx∧dy ──
  const forms = await run(kernel('diffgeom', { op: 'forms', form: ['0', 'x'], coords: ['x', 'y'] }))
  assert('外微分 d(x dy) 有 1 个非零分量', arr(val(forms, 'exteriorDerivative')).length === 1, JSON.stringify(val(forms, 'exteriorDerivative')))
  assert('d(x dy) 的系数 = 1', String(arr(val(forms, 'exteriorDerivative'))[0] && arr(val(forms, 'exteriorDerivative'))[0].value) === '1', JSON.stringify(val(forms, 'exteriorDerivative')))
  assert('x dy 不是闭形式', val(forms, 'closed') === false, val(forms, 'closed'))
  const closedForm = await run(kernel('diffgeom', { op: 'forms', form: ['2*x', '0'], coords: ['x', 'y'] }))
  assert('d(2x dx) 是闭形式', val(closedForm, 'closed') === true, val(closedForm, 'closed'))

  // ── 协变导数：欧氏度量下 nabla_Y X ──
  const tf = await run(
    kernel('diffgeom', {
      op: 'tensorfield',
      metric: [['1', '0'], ['0', '1']],
      coords: ['x', 'y'],
      fieldX: ['x*y', '0'],
      fieldY: ['1', '1'],
    }),
  )
  assert('协变导数 nabla_Y X 可算', tf.ok === true, JSON.stringify(tf.error))
  assert('欧氏下 nabla_{(1,1)}(xy,0) = (x+y, 0)', eqArr(val(tf, 'covariantDerivative'), ['x + y', '0']), JSON.stringify(val(tf, 'covariantDerivative')))

  // ── 未知 op 必须明确报错（不许静默走默认分支）──
  const badGroup = await run(kernel('grouprep', { op: 'zzz' }))
  assert('grouprep 未知 op 报 unknown_subcommand', errType(badGroup) === 'unknown_subcommand', errType(badGroup))
  const badLie = await run(kernel('lie', { op: 'zzz' }))
  assert('lie 未知 op 报 unknown_subcommand', errType(badLie) === 'unknown_subcommand', errType(badLie))
  const badDg = await run(kernel('diffgeom', { op: 'zzz' }))
  assert('diffgeom 未知 op 报 unknown_subcommand', errType(badDg) === 'unknown_subcommand', errType(badDg))

  // ── 不带 op 的旧行为必须保住 ──
  const perm = await run(kernel('grouprep', { generators: [[1, 2, 0], [1, 0, 2]] }))
  assert('不带 op 的 grouprep 仍是置换群', perm.ok === true, JSON.stringify(perm.error))
  assert('S3 的阶 = 6', val(perm, 'order') === 6, val(perm, 'order'))
  const cartan = await run(kernel('lie', { algebra: 'A2' }))
  assert('不带 op 的 lie 仍是 Cartan 矩阵', cartan.ok === true && eqArr(val(cartan, 'cartanMatrix'), [[2, -1], [-1, 2]]), JSON.stringify(val(cartan, 'cartanMatrix')))
  const ricci = await run(kernel('diffgeom', sphere))
  assert('不带 op 的 diffgeom 仍是 2D Ricci', ricci.ok === true && String(val(ricci, 'ricciScalar')).replace(/\s/g, '') === '2', val(ricci, 'ricciScalar'))
} finally {
  if (fails.length === 0) {
    console.log('  通过 ' + passes.length + '，失败 0')
  } else {
    console.log('  通过 ' + passes.length + '，失败 ' + fails.length)
    for (const f of fails) console.log('   ✗ ' + f)
  }
  process.exit(fails.length === 0 ? 0 : 1)
}
