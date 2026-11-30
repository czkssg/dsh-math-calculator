/**
 * r143 —— W17：信号与信息论（窗函数/频响/PID 整定、KL 散度、Hamming 码、Huffman、率失真）。
 *
 * 全部走 tool.execute 端到端。锚点取独立口径：Hann 窗的相干增益与 ENBW 定义、
 * 一阶低通 G(s)=1/(s+1) 在 omega=1 处幅值 1/sqrt(2) 与相位 -45 度、Ziegler-Nichols 经典表、
 * KL 手算值、Hamming(7,4) 的教科书校验矩阵、Huffman 的 Kraft 不等式、二元源的 R(D)=1-H(D)。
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

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w17-'))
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
  // ── 窗函数：Hann 的相干增益与 ENBW ──
  const hann4 = await run(kernel('signalproc', { op: 'window', windowName: 'hann', n: 4 }))
  assert('window hann n=4 可算', hann4.ok === true, JSON.stringify(hann4.error))
  const w4 = arr(val(hann4, 'weights'))
  assert('hann(4) 权重 = [0,0.75,0.75,0]', w4.length === 4 && w4.every((x, i) => near(x, [0, 0.75, 0.75, 0][i], 1e-12)), JSON.stringify(w4))
  assert('hann(4) 相干增益 = 0.375', near(val(hann4, 'coherentGain'), 0.375, 1e-9), val(hann4, 'coherentGain'))
  assert('hann(4) ENBW = 2 bin', near(val(hann4, 'enbw'), 2, 1e-9), val(hann4, 'enbw'))

  const hann256 = await run(kernel('signalproc', { op: 'window', windowName: 'hann', n: 256 }))
  assert('hann(256) ENBW 趋近 1.5', near(val(hann256, 'enbw'), 1.5, 1e-2), val(hann256, 'enbw'))
  assert('hann(256) 相干增益趋近 0.5', near(val(hann256, 'coherentGain'), 0.5, 3e-3), val(hann256, 'coherentGain'))

  const kaiser = await run(kernel('signalproc', { op: 'window', windowName: 'kaiser', n: 8, windowParam: 6 }))
  assert('kaiser beta=6 ENBW = 1.67389', near(val(kaiser, 'enbw'), 1.67389, 1e-4), val(kaiser, 'enbw'))
  const badWindow = await run(kernel('signalproc', { op: 'window', windowName: 'tukey', n: 8 }))
  assert('未知窗名报 unknown_subcommand', errType(badWindow) === 'unknown_subcommand', errType(badWindow))

  // ── 频响：一阶低通 G(s)=1/(s+1) ──
  const fr = await run(kernel('signalproc', { op: 'freqresp', a: [[-1]], b: [[1]], c: [[1]], d: 0, frequencies: [0.1, 1, 10] }))
  assert('freqresp 可算', fr.ok === true, JSON.stringify(fr.error))
  assert('三个频点都回结果', arr(val(fr, 'magnitude')).length === 3, arr(val(fr, 'magnitude')).length)
  assert('omega=1 幅值 = 1/sqrt(2)', near(val(fr, 'magnitude')[1][0], Math.SQRT1_2, 1e-9), JSON.stringify(val(fr, 'magnitude')))
  assert('omega=1 相位 = -45 度', near(val(fr, 'phaseDeg')[1][0], -45, 1e-9), JSON.stringify(val(fr, 'phaseDeg')))
  assert('omega=10 幅值 = 0.0995037', near(val(fr, 'magnitude')[2][0], 0.09950371902, 1e-8), JSON.stringify(val(fr, 'magnitude')))
  assert('极点 [[-1,0]]', eqArr(val(fr, 'poles'), [[-1, 0]]), JSON.stringify(val(fr, 'poles')))
  assert('一阶系统判定稳定', val(fr, 'stable') === true, val(fr, 'stable'))

  // ── PID 整定：Ziegler-Nichols 经典表 ──
  const pid = await run(kernel('signalproc', { op: 'pid', ku: 2, tu: 4 }))
  assert('pid 可算', pid.ok === true, JSON.stringify(pid.error))
  assert('ZN 经典 Kp = 1.2', near(val(pid, 'kp'), 1.2, 1e-12), val(pid, 'kp'))
  assert('ZN 经典 Ti = 2', near(val(pid, 'ti'), 2, 1e-12), val(pid, 'ti'))
  assert('ZN 经典 Td = 0.5', near(val(pid, 'td'), 0.5, 1e-12), val(pid, 'td'))
  assert('Kp/Ti/Td 与 Ki/Td 自洽', near(val(pid, 'ki'), 0.6, 1e-12) && near(val(pid, 'kd'), 0.6, 1e-12), JSON.stringify([val(pid, 'ki'), val(pid, 'kd')]))
  const pidNo = await run(kernel('signalproc', { op: 'pid', ku: 2, tu: 4, method: 'noovershoot' }))
  assert('无超调 Kp = 0.4', near(val(pidNo, 'kp'), 0.4, 1e-12), val(pidNo, 'kp'))
  assert('无超调 Td = 1.32', near(val(pidNo, 'td'), 1.32, 1e-12), val(pidNo, 'td'))
  const badPid = await run(kernel('signalproc', { op: 'pid', ku: 2, tu: 4, method: 'zzz' }))
  assert('未知整定法报 unknown_subcommand', errType(badPid) === 'unknown_subcommand', errType(badPid))

  // ── KL 散度 ──
  const kl = await run(kernel('info', { op: 'kl', probabilities: [0.5, 0.5], qProbabilities: [0.25, 0.75] }))
  assert('kl 可算', kl.ok === true, JSON.stringify(kl.error))
  assert('KL(p||q) = 0.207519', near(val(kl, 'numeric'), 0.207519, 1e-5), val(kl, 'numeric'))
  const klSame = await run(kernel('info', { op: 'kl', probabilities: [0.3, 0.7], qProbabilities: [0.3, 0.7] }))
  assert('p=q 时 KL = 0', near(val(klSame, 'numeric'), 0, 1e-12), val(klSame, 'numeric'))
  const klBad = await run(kernel('info', { op: 'kl', probabilities: [0.5, 0.5], qProbabilities: [0, 1] }))
  assert('q 分量取 0 而 p 为正 -> DOMAIN_ERROR', errType(klBad) === 'no_solution', errType(klBad))

  // ── Hamming(7,4) 纠错码 ──
  const henc = await run(kernel('info', { op: 'hamming', bits: [1, 0, 1, 1] }))
  assert('hamming 编码可算', henc.ok === true, JSON.stringify(henc.error))
  assert('数据 1011 的码字 = 0110011', eqArr(val(henc, 'code'), [0, 1, 1, 0, 0, 1, 1]), JSON.stringify(val(henc, 'code')))
  const hdec = await run(kernel('info', { op: 'hamming', bits: [0, 1, 0, 0, 0, 1, 1] }))
  assert('翻转第 3 位后 syndrome = 3', val(hdec, 'syndrome') === 3, val(hdec, 'syndrome'))
  assert('纠错后码字复原 0110011', eqArr(val(hdec, 'correctedCode'), [0, 1, 1, 0, 0, 1, 1]), JSON.stringify(val(hdec, 'correctedCode')))
  assert('译码数据 = 1011', eqArr(val(hdec, 'data'), [1, 0, 1, 1]), JSON.stringify(val(hdec, 'data')))
  const hok = await run(kernel('info', { op: 'hamming', bits: [0, 1, 1, 0, 0, 1, 1] }))
  assert('正确码字 syndrome = 0', val(hok, 'syndrome') === 0, val(hok, 'syndrome'))

  // ── Huffman 编码 ──
  const symbols = ['a', 'b', 'c', 'd', 'e', 'f']
  const freqs = [45, 13, 12, 16, 9, 5]
  const huff = await run(kernel('info', { op: 'huffman', symbols, freqs }))
  assert('huffman 可算', huff.ok === true, JSON.stringify(huff.error))
  assert('平均码长 = 2.24', near(val(huff, 'averageLength'), 2.24, 1e-12), val(huff, 'averageLength'))
  assert('熵 = 2.21988', near(val(huff, 'entropy'), 2.2198799781, 1e-8), val(huff, 'entropy'))
  assert('Kraft 和 = 1', near(val(huff, 'kraftSum'), 1, 1e-12), val(huff, 'kraftSum'))
  assert('Huffman 恒为最优前缀码', val(huff, 'optimalPrefixCode') === true, val(huff, 'optimalPrefixCode'))
  assert('此例冗余 > 0', val(huff, 'zeroRedundancy') === false, val(huff, 'zeroRedundancy'))
  const huff2 = await run(kernel('info', { op: 'huffman', symbols: ['a', 'b', 'c', 'd'], freqs: [4, 2, 1, 1] }))
  assert('2 的幂频率时平均码长 = 熵', near(val(huff2, 'averageLength'), val(huff2, 'entropy'), 1e-12), JSON.stringify([val(huff2, 'averageLength'), val(huff2, 'entropy')]))
  assert('2 的幂频率时零冗余', val(huff2, 'zeroRedundancy') === true, val(huff2, 'zeroRedundancy'))

  // ── 率失真：二元等概源 R(D) = 1 - H(D)，高斯源 0.5*log2(sigma^2/D) ──
  const rd = await run(kernel('info', { op: 'ratedistortion', distortion: 0.1 }))
  assert('率失真可算', rd.ok === true, JSON.stringify(rd.error))
  assert('二元源 D=0.1 -> 0.5310044', near(val(rd, 'rate'), 0.5310044064, 1e-9), val(rd, 'rate'))
  const rd0 = await run(kernel('info', { op: 'ratedistortion', distortion: 0 }))
  assert('D=0 -> R=1', near(val(rd0, 'rate'), 1, 1e-12), val(rd0, 'rate'))
  const rdHalf = await run(kernel('info', { op: 'ratedistortion', distortion: 0.5 }))
  assert('D=0.5 -> R=0', near(val(rdHalf, 'rate'), 0, 1e-12), val(rdHalf, 'rate'))
  const rdGauss = await run(kernel('info', { op: 'ratedistortion', distortion: 0.1, sourceVar: 4 }))
  assert('高斯源 sigma^2=4 D=0.1 -> 2.66096', near(val(rdGauss, 'rate'), 2.6609640474, 1e-8), val(rdGauss, 'rate'))
  const rdBad = await run(kernel('info', { op: 'ratedistortion', distortion: 0.7 }))
  assert('二元源 D>0.5 -> DOMAIN_ERROR', errType(rdBad) === 'no_solution', errType(rdBad))

  // ── 原三个 op 的回归 ──
  const ent = await run(kernel('info', { op: 'entropy', probabilities: [0.5, 0.5] }))
  assert('entropy 回归 = 1 bit', near(val(ent, 'numeric'), 1, 1e-12), val(ent, 'numeric'))
  const conv = await run(kernel('signalproc', { op: 'convolve', signal: [1, 2, 3], kernel: [1, 1] }))
  assert('convolve 回归数值和 = 9', near(val(conv, 'numeric'), 9, 1e-9), val(conv, 'numeric'))

  // ── 未知 op 必须明确报错 ──
  for (const capability of ['info', 'signalproc']) {
    const bad = await run(kernel(capability, { op: 'zzz' }))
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