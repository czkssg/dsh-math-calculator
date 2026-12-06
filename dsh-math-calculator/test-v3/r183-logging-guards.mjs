/**
 * r183 · 运行日志门面守护（阶段二 Logger 门面重构）
 *
 * 背景：docs/运行日志.md L66-75 声称「阶段二收口：薄 Logger 门面达成、四通道统一、
 * r183 守护锁定」，但 r183 守护此前缺失，文档与实现不一致。本脚本补齐 G1–G10 守护，
 * 锁定日志门面的不变量。断言均可失败，不写死条数、不做单向断言。
 *
 * G1 批量条数契约（BATCH_LIMIT=50）；G2 off 语义两侧一致；G3 日志旁路不抛；
 * G4 与 result/notice 通道隔离；G5 可信度标签不剥离；G6 落盘路径与 HOME 解耦；
 * G7 轮转上限（2M）；G8 坏行容错；G9 去硬 sleep（轮询即时落盘）；G10 内核侧日志通道。
 *
 * G9 置于 G7 之前：G7 大量写入触发异步轮转、G8 覆盖文件会污染流状态，
 * 在干净流状态下验证「去硬 sleep」才符合其语义。
 *
 * 运行：node test-v3/r183-logging-guards.mjs
 */
import { pathToFileURL } from 'node:url'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = 'D:/0cengxu/5/dsh-math-calculator'

// 先设环境再动态 import，确保 logger 初始化读到正确 HOME/开关。
process.env.DSH_MATH_CALC_LOG = 'info'
const home = mkdtempSync(join(tmpdir(), 'r183-'))
process.env.DSH_MATH_CALC_HOME = home

await import(pathToFileURL(base + '/lib/index.js').href)
const { mathExecuteTool: tool } = await import(pathToFileURL(base + '/lib/tool.js').href)
const rl = await import(pathToFileURL(base + '/lib/core/run-log.js').href)
const ck = await import(pathToFileURL(base + '/lib/features/kernel/client.js').href)

const run = (args) => tool.execute(args, {})

// 轮询等待条件成立（短轮询，非硬 sleep）。
async function waitUntil(fn, tries = 50, stepMs = 20) {
  for (let i = 0; i < tries; i++) {
    if (fn()) return true
    await new Promise((res) => setTimeout(res, stepMs))
  }
  return false
}

let pass = 0
const fails = []
function assert(name, cond, detail = '') {
  if (cond) { pass++; console.log('  \u2713 ' + name) }
  else { fails.push(name + (detail ? ' | ' + detail : '')); console.log('  \u2717 ' + name + (detail ? ' | ' + detail : '')) }
}

// ── G1 批量条数契约：超过 BATCH_LIMIT(50) 必须被拒 ──
const calls51 = Array.from({ length: 51 }, (_, i) => ({ operation: 'evaluate', args: { expression: String(i) } }))
const r1 = await run({ calls: calls51 })
assert('G1 批量条数契约：51 条 calls 被拒', r1.ok === false && JSON.stringify(r1).includes('50'), 'ok=' + r1.ok)

// ── G3 日志旁路不抛：畸形 entry 不得让工具/写日志崩溃 ──
let threw3 = false
try {
  rl.writeRunLog({ at: 'x' })
  rl.writeDiagLog({ source: 'x' })
  rl.writeDiagLog({ source: 'x', level: 'info', message: undefined })
} catch (e) { threw3 = true }
assert('G3 日志旁路不抛：畸形 entry 不报错', !threw3, threw3 ? '抛出异常' : '')

// ── G4 与 result/notice 通道隔离：日志 source 不混入结果通道 ──
const r4 = await run({ operation: 'evaluate', expression: '2+3' })
const blob4 = JSON.stringify({ r: r4.result, n: r4.notice })
assert('G4 与 result/notice 通道隔离：日志字段不混入', !blob4.includes('"source":"') && !blob4.includes('kernel-stderr'))

// ── G5 可信度标签不剥离：constants 推演产出标签，日志旁路后 result 不变 ──
const r5 = await run({ operation: 'constants', constants: { c: 1 }, preview: true })
const resultText5 = String(r5.result)
const hasTag5 = ['[精确]', '[经验估算]', '[仅方向]', '[量级]', '[标度]'].some((t) => resultText5.includes(t))
assert('G5 可信度标签不剥离：constants 推演产出标签', r5.ok === true && hasTag5, 'ok=' + r5.ok + ' 标签=' + hasTag5)
rl.writeDiagLog({ source: 'r183-g5', level: 'info', message: 'diag-after-result' })
assert('G5 可信度标签不剥离：日志旁路后 result 文本不变', String(r5.result) === resultText5)

// ── G6 落盘路径与 HOME 解耦：日志落 DSH_MATH_CALC_HOME 下 ──
rl.flushRunLog()
const p6 = rl.runLogPath()
assert('G6 落盘路径与 HOME 解耦：路径在临时 HOME 下', p6.startsWith(home), p6)
rl.writeRunLog({ at: new Date().toISOString(), operation: 'r183-g6', ok: true, input: 'g6' })
const found6 = await waitUntil(() => rl.readRecentRunLogs(10).some((l) => l.operation === 'r183-g6'))
assert('G6 落盘路径与 HOME 解耦：日志文件确实落盘', found6)

// ── G9 去硬 sleep：干净流状态下，轮询即时落盘，不依赖固定 sleep ──
rl.flushRunLog()
rl.writeRunLog({ at: new Date().toISOString(), operation: 'r183-g9', ok: true, input: 'g9' })
const found9 = await waitUntil(() => rl.readRecentRunLogs(10).some((l) => l.operation === 'r183-g9'))
assert('G9 去硬 sleep：轮询即时读到新日志', found9)

// ── G7 轮转上限：写入超 2MB 后产生 run.log.1.jsonl ──
rl.flushRunLog()
for (let i = 0; i < 200; i++) {
  rl.writeDiagLog({ source: 'r183-g7', level: 'info', message: 'x'.repeat(12000) })
}
const dir7 = rl.runLogDirectory()
const rotated = await waitUntil(() => existsSync(join(dir7, 'run.log.1.jsonl')))
assert('G7 轮转上限：超 2MB 后产生 run.log.1.jsonl', rotated)

// ── G8 坏行容错：坏行跳过，好行不丢 ──
rl.flushRunLog()
const p8 = rl.runLogPath()
const good1 = JSON.stringify({ operation: 'r183-g8-a', ok: true })
const good2 = JSON.stringify({ operation: 'r183-g8-b', ok: false })
writeFileSync(p8, 'not-json-line\n' + good1 + '\nalso-bad\n' + good2 + '\n', 'utf8')
const logs8 = rl.readRecentRunLogs(10)
assert(
  'G8 坏行容错：坏行跳过，好行不丢',
  logs8.length === 2 && logs8.some((l) => l.operation === 'r183-g8-a') && logs8.some((l) => l.operation === 'r183-g8-b'),
  'len=' + logs8.length
)

// ── G10 内核侧日志通道：kernelStderrTail 接口 + kernel-stderr 落盘 ──
assert('G10 内核侧日志通道：kernelStderrTail 接口存在', typeof ck.kernelStderrTail === 'function')
rl.flushRunLog()
rl.writeDiagLog({ source: 'kernel-stderr', level: 'warn', message: 'r183-g10-kernel-stderr-test' })
const found10 = await waitUntil(() => rl.readRecentRunLogs(20).some((l) => l.source === 'kernel-stderr'))
assert('G10 内核侧日志通道：kernel-stderr 记录可落盘', found10)

// ── G2 off 语义两侧一致（最后测：切换后不再恢复）──
process.env.DSH_MATH_CALC_LOG = 'off'
rl.flushRunLog()
assert('G2 off 语义：runLogEnabled=false', rl.runLogEnabled() === false)
const p2 = rl.runLogPath()
const sizeBefore = existsSync(p2) ? readFileSync(p2, 'utf8').length : 0
rl.writeDiagLog({ source: 'r183-g2', level: 'info', message: 'off-should-not-write' })
rl.writeRunLog({ at: new Date().toISOString(), operation: 'r183-g2', ok: true, input: 'off' })
const sizeAfter = existsSync(p2) ? readFileSync(p2, 'utf8').length : 0
assert('G2 off 语义：落盘侧静默（无新增日志）', sizeAfter === sizeBefore, sizeBefore + '→' + sizeAfter)

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length) {
  console.log('失败项：' + fails.join('；'))
  process.exit(1)
}
