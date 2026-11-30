/**
 * r146 —— 31 个 ✗ 子能力复核后的可做项（批 A/B/C 共 19 项）：分形曼德博与朱利亚、相图、连续小波、
 * 卷积码、RS 码、t-SNE、可视化 5 op、AES、LRA、三维泊松、热弹性耦合、Hilbert 级数、合冲模、图平面性。
 *
 * 全部走 tool.execute 端到端。锚点取独立口径：FIPS-197 官方 AES 向量、RSA/RS 的 GF(2^8) 十六进制、
 * 三维泊松中心收敛值 0.0549177、自由端热位移 αLΔT/2=5e-6、Koszul 复形 3 条合冲、
 * Hilbert 级数 1+2t+2t^2+t^3、K5 与 K3,3 非平面（库拉托夫斯基）。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-e2e-19-'))
const root = 'D:/0cengxu/5/dsh-math-calculator'
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const run = (a) => tool.execute(a, {})
const rows = []
let pass = 0, fail = 0
function check(name, cond, detail) {
  if (cond) { pass++; rows.push('PASS ' + name) }
  else { fail++; rows.push('FAIL ' + name + ' :: ' + String(detail)) }
}
const K = (capability, extra) => Object.assign({ operation: 'kernel', capability }, extra)

// 1 fractal mandelbrot
let r = await run(K('fractal', { op: 'mandelbrot', width: 9, height: 9, span: 3, iterations: 50 }))
check('mandelbrot ok', r.ok === true, r.error && r.error.message)
check('mandelbrot 逃逸率 0.815', Math.abs((r.value && r.value.escapedRatio) - 66/81) < 1e-9, r.value && r.value.escapedRatio)

// 2 fractal julia
r = await run(K('fractal', { op: 'julia', cReal: -0.4, cImag: 0.6, width: 24, height: 24, iterations: 40 }))
check('julia ok', r.ok === true, r.error && r.error.message)
check('julia 有逃逸比例', typeof (r.value && r.value.escapedRatio) === 'number' && r.value.escapedRatio > 0.5, r.value && r.value.escapedRatio)

// 3 dynamics phase
r = await run(K('dynamics', { op: 'phase', system: { x: 'y', y: '-x' }, initial: [1, 0], t1: 6.283185307179586, samples: 200 }))
check('phase ok', r.ok === true, r.error && r.error.message)
check('phase 闭合误差 < 1e-5', Math.abs((r.value && r.value.closureDistance)) < 1e-5, r.value && r.value.closureDistance)

// 4 wavelet cwt
r = await run(K('wavelet', { op: 'cwt', signal: [0,0,0,0,1,0,0,0,0,0], basis: 'morlet', scales: [1,2,4] }))
check('cwt ok', r.ok === true, r.error && r.error.message)
check('cwt 三尺度峰位都在 4', Array.isArray(r.value && r.value.scalesDetail) && r.value.scalesDetail.every(x => x.peakIndex === 4), JSON.stringify((r.value && r.value.scalesDetail || []).map(x => x.peakIndex)))

// 5 info convcode
r = await run(K('info', { op: 'convcode', bits: [1,0,1,1], taps: [7,5] }))
check('convcode ok', r.ok === true, r.error && r.error.message)
check('convcode 编码', JSON.stringify(r.value && r.value.encoded) === JSON.stringify([1,1,1,0,0,0,0,1,0,1,1,1]), JSON.stringify(r.value && r.value.encoded))

// 6 info rscode
r = await run(K('info', { op: 'rscode', message: [1,2,3,4,5,6,7,8,9,10], nsym: 6, errors: [0,5,15] }))
check('rscode ok', r.ok === true, r.error && r.error.message)
check('rscode 译码成功', r.value && r.value.decodingSucceeded === true, JSON.stringify(r.value && r.value.correctedPositions))

// 7 ml tsne
const cluster = Array.from({ length: 8 }, (_, i) => [Math.floor(i/4), i % 4])
r = await run(K('ml', { op: 'tsne', points: cluster, perplexity: 3 }))
check('tsne ok', r.ok === true, r.error && r.error.message)
check('tsne 有 KL 与坐标', typeof (r.value && r.value.klDivergence) === 'number' && Array.isArray(r.value && r.value.embedding), String(r.value && r.value.klDivergence))

// 8 plot function
r = await run(K('plot', { op: 'function', expr: 'x^2', from: -2, to: 2, samples: 9 }))
check('plot function ok', r.ok === true, r.error && r.error.message)
check('plot function yRange 上界 4', Math.abs((r.value && r.value.yRange && r.value.yRange[1]) - 4.32) < 0.01, JSON.stringify(r.value && r.value.yRange))

// 9 plot heatmap
r = await run(K('plot', { op: 'heatmap', matrix: [[1,2],[3,4]] }))
check('plot heatmap ok', r.ok === true, r.error && r.error.message)
check('plot heatmap 2x2', (r.value && r.value.rows) === 2 && (r.value && r.value.cols) === 2, (r.value && r.value.rows) + 'x' + (r.value && r.value.cols))

// 10 plot network
r = await run(K('plot', { op: 'network', nodeLabels: ['a','b','c'], links: [['a','b'],['b','c']] }))
check('plot network ok', r.ok === true, r.error && r.error.message)
check('plot network 边数 2', (r.value && r.value.edgeCount) === 2, r.value && r.value.edgeCount)

// 11 plot animation
r = await run(K('plot', { op: 'animation', expr: 'sin(x+t)', from: -3, to: 3, frames: 4 }))
check('plot animation ok', r.ok === true, r.error && r.error.message)
check('plot animation 4 帧', Array.isArray(r.value && r.value.frames) && r.value.frames.length === 4, (r.value && r.value.frames || []).length)

// 12 crypto aes（FIPS-197 向量）
r = await run(K('crypto', { op: 'aes', keyHex: '000102030405060708090a0b0c0d0e0f', plainHex: '00112233445566778899aabbccddeeff' }))
check('aes ok', r.ok === true, r.error && r.error.message)
check('aes128 密文', (r.value && r.value.hex) === '69c4e0d86a7b0430d8cdb78070b4c55a', r.value && r.value.hex)
r = await run(K('crypto', { op: 'aes', keyHex: '000102030405060708090a0b0c0d0e0f', cipherHex: '69c4e0d86a7b0430d8cdb78070b4c55a' }))
check('aes 解密回环', (r.value && r.value.hex) === '00112233445566778899aabbccddeeff', r.value && r.value.hex)

// 13 prover lra
r = await run(K('prover', { op: 'lra', constraints: ['x+y<=1', 'x-y>=0', 'y>=0', 'x<=2'] }))
check('lra 可满足', r.ok === true && r.value && r.value.feasible === true, String(r.error ? r.error.message : (r.value && r.value.feasible)))
r = await run(K('prover', { op: 'lra', constraints: ['x>0', 'x<0'] }))
check('lra 不可满足', r.ok === true && r.value && r.value.feasible === false, String(r.value && r.value.feasible))

// 14 fem2d poisson3d
r = await run(K('fem2d', { op: 'poisson3d', gridN: 8 }))
check('poisson3d ok', r.ok === true, r.error && r.error.message)
check('poisson3d 中心 0.0549177', Math.abs((r.value && r.value.centerValue) - 0.05491767) < 1e-6, r.value && r.value.centerValue)

// 15 fem2d coupled
r = await run(K('fem2d', { op: 'coupled', gridN: 11, coupling: { conductivity: 1, source: 0, left: 0, right: 1, expansion: 1e-5, elasticModulus: 2e11, referenceTemperature: 0, fixedEnds: false } }))
check('coupled ok', r.ok === true, r.error && r.error.message)
check('coupled 自由端位移 5e-6', Math.abs((r.value && r.value.numeric) - 5e-6) < 1e-12, r.value && r.value.numeric)
r = await run(K('fem2d', { op: 'coupled', gridN: 11, coupling: { conductivity: 1, source: 0, left: 0, right: 1, expansion: 1e-5, elasticModulus: 2e11, referenceTemperature: 0, fixedEnds: true } }))
check('coupled 固定端最大应力 1e6', Math.abs((r.value && r.value.maxStress) - 1e6) < 1, r.value && r.value.maxStress)

// 16 algebra syzygy
r = await run(K('algebra', { op: 'syzygy', polynomials: ['x', 'y', 'z'] }))
check('syzygy ok', r.ok === true, r.error && r.error.message)
check('syzygy 3 个 Koszul 关系', (r.value && r.value.generators || []).length === 3, JSON.stringify(r.value && r.value.generators))
check('syzygy 自检通过', String(r.value && r.value.verification).includes('残差恒为 0'), String(r.value && r.value.verification).slice(0, 60))

// 17 algebra hilbert
r = await run(K('algebra', { op: 'hilbert', polynomials: ['x^2', 'y^3'] }))
check('hilbert ok', r.ok === true, r.error && r.error.message)
check('hilbert 序列 [1,2,2,1]', JSON.stringify((r.value && r.value.hilbertSeries || []).slice(0, 4)) === JSON.stringify([1,2,2,1]), JSON.stringify((r.value && r.value.hilbertSeries || []).slice(0, 5)))

// 18 graph_alg planarity
const k5 = []
for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) k5.push([i, j])
r = await run(K('graph_alg', { op: 'planarity', links: k5 }))
check('planarity K5 非平面', r.ok === true && r.value && r.value.isPlanar === false, r.error && r.error.message)
r = await run(K('graph_alg', { op: 'planarity', links: [[0,1],[1,2],[2,3],[3,0]] }))
check('planarity C4 平面', r.ok === true && r.value && r.value.isPlanar === true, JSON.stringify(r.value && r.value))

// 19 未知 op 必须报错（plot / crypto / fem2d / algebra / graph_alg / info / ml / wavelet / dynamics / fractal）
const bad = [['plot','zzz'],['crypto','zzz'],['fem2d','zzz'],['algebra','zzz'],['graph_alg','zzz'],['info','zzz'],['ml','zzz'],['wavelet','zzz'],['dynamics','zzz'],['fractal','zzz'],['homology','zzz'],['category','zzz'],['operator','zzz'],['order','zzz'],['numberfield','zzz']]
for (const [cap, op] of bad) {
  const rr = await run(K(cap, { op }))
  check('未知 op 报错 ' + cap + '.' + op, rr.ok === false, String(rr.value ? JSON.stringify(rr.value).slice(0, 120) : (rr.error && rr.error.type)))
}


// ===== 补充锚点 =====
const j = (v) => String(v === undefined ? '(undefined)' : JSON.stringify(v))

// 分形：中心不逃逸（迭代打满）
r = await run(K('fractal', { op: 'mandelbrot', width: 9, height: 9, span: 3, iterations: 50 }))
check('mandelbrot 中心迭代打满', (r.value && r.value.centerIterations) === 50, j(r.value && r.value.centerIterations))

// 相图：半径漂移可忽略（辛性近似）
r = await run(K('dynamics', { op: 'phase', system: { x: 'y', y: '-x' }, initial: [1, 0], t1: 6.283185307179586, samples: 200 }))
check('phase 半径漂移 < 1e-6', Math.abs(r.value && r.value.radiusDrift) < 1e-6, j(r.value && r.value.radiusDrift))

// 连续小波：脉冲位置在尺度 1 时最集中
r = await run(K('wavelet', { op: 'cwt', signal: [0,0,0,0,1,0,0,0,0,0], basis: 'morlet', scales: [1,2,4] }))
check('cwt 最佳尺度 1', (r.value && r.value.bestScale) === 1, j(r.value && r.value.bestScale))

// 卷积码：自由距离 5，错两位仍可纠
r = await run(K('info', { op: 'convcode', bits: [1,0,1,1], taps: [7,5], errors: [2,5] }))
check('convcode 两位错可纠', (r.value && r.value.bitErrors) === 0, j(r.value && r.value.bitErrors))

// RS 码：4 个错超出 nsym=6 的纠错能力，必须明确报错
r = await run(K('info', { op: 'rscode', message: [1,2,3,4,5,6,7,8,9,10], nsym: 6, errors: [0,3,7,12] }))
check('rscode 超纠错能力报错', r.ok === false, String(r.error && r.error.type))

// t-SNE：两簇应被拉开
r = await run(K('ml', { op: 'tsne', points: [[0,0],[0,1],[1,0],[1,1],[10,10],[10,11],[11,10],[11,11]], perplexity: 3 }))
check('tsne 散度 > 1', (r.value && r.value.spread) > 1, j(r.value && r.value.spread))

// AES-256 官方向量
r = await run(K('crypto', { op: 'aes', keyHex: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', plainHex: '00112233445566778899aabbccddeeff' }))
check('aes256 密文', (r.value && r.value.hex) === '8ea2b7ca516745bfeafc49904b496089', j(r.value && r.value.hex))

// LRA：等式系统的唯一解
r = await run(K('prover', { op: 'lra', constraints: ['x+y==2', 'x-y==0'] }))
check('lra 解 x=y=1', r.value && r.value.witness && Math.abs(r.value.witness.x - 1) < 1e-9 && Math.abs(r.value.witness.y - 1) < 1e-9, j(r.value && r.value.witness))

// 三维泊松：离散残差极小
r = await run(K('fem2d', { op: 'poisson3d', gridN: 8 }))
check('poisson3d 残差 < 1e-9', Math.abs(r.value && r.value.residual) < 1e-9, j(r.value && r.value.residual))

// 热弹性：两端固定时位移为 0
r = await run(K('fem2d', { op: 'coupled', gridN: 11, coupling: { conductivity: 1, source: 0, left: 0, right: 1, expansion: 1e-5, elasticModulus: 2e11, referenceTemperature: 0, fixedEnds: true } }))
check('coupled 固定端位移 0', Math.abs(r.value && r.value.numeric) < 1e-12, j(r.value && r.value.numeric))

// Hilbert：零维理想的级数在 t^3 后归零
r = await run(K('algebra', { op: 'hilbert', polynomials: ['x^2', 'y^3'] }))
check('hilbert 维数 0', (r.value && r.value.dimension) === 0, j(r.value && r.value.dimension))

// 平面性：K3,3 非平面
const k33 = []
for (let i = 0; i < 3; i++) for (let k = 3; k < 6; k++) k33.push([i, k])
r = await run(K('graph_alg', { op: 'planarity', links: k33 }))
check('planarity K3,3 非平面', r.ok === true && r.value && r.value.isPlanar === false, j(r.value && r.value.isPlanar))
console.log(rows.join('\n'))
console.log('---')
console.log('通过 ' + pass + '，失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)