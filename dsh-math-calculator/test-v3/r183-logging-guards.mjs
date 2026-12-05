#!/usr/bin/env node
/**
 * r183：日志方案阶段一守护（G1–G10）
 *
 * 覆盖四通道诊断落盘：开关 off 全关、级别展开与 pino 过滤、内核 stderr 环形缓冲、
 * 下载事件走 injectionLog 落盘、run-log 脱敏与坏行跳过、DSH_MATH_DEBUG 折叠。
 *
 * - 静态：读 src 断言接线与实现存在（injectionLog/noteKernelStderr 非导出，只能静态）
 * - 行为：import lib 编译产物，用独立 DSH_MATH_CALC_HOME 断言实际落盘与级别过滤
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const src = (p) => readFileSync(join(root, 'src', p), 'utf8')
let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log('FAIL ' + msg) } }
const eq = (a, b, msg) => ok(a === b, msg + '（实际 ' + String(a) + ' ≠ 期望 ' + String(b) + '）')

const runLogTs = src('core/run-log.ts')
const indexTs = src('index.ts')
const clientTs = src('features/kernel/client.ts')
const runtimeTs = src('features/kernel/runtime.ts')
const engineTs = src('core/engine.ts')

// ── 静态断言 ──
// G10 DSH_MATH_DEBUG 已折叠：代码里不再有引用，仅注释提及
ok(!runLogTs.includes("process.env['DSH_MATH_DEBUG']"), 'G10 run-log 无 DSH_MATH_DEBUG 代码引用')
ok(runLogTs.includes('DSH_MATH_DEBUG'), 'G10 run-log 注释仍说明折叠来源')
ok(engineTs.includes("process.env['DSH_MATH_CALC_LOG'] === 'debug'"), 'G10 engine 折叠为 DSH_MATH_CALC_LOG=debug')

// G2 injectionLog 走 writeDiagLog 落盘（off 早退 + 按级别分派 + source 命名空间）
ok(/writeDiagLog\(\{\s*source:\s*"injection"/.test(indexTs), 'G2 index 的 injectionLog 接 writeDiagLog')
ok(indexTs.includes('source: "injection"'), 'G2 injectionLog 落盘 source=injection')
ok(indexTs.includes('if (!runLogEnabled()) return'), 'G2 injectionLog off 时早退')
ok(/writeDiagLog\(\{\s*source:\s*"injection"[\s\S]{0,60}level/.test(indexTs), 'G2 writeDiagLog 带 level 分派')

// G3 内核 stderr 环形缓冲（上限 200、导出 tail、超限 shift）
ok(/KERNEL_STDERR_MAX = 200/.test(clientTs), 'G3 client 环形上限 200')
ok(clientTs.includes('export function kernelStderrTail'), 'G3 client 导出 kernelStderrTail')
ok(/kernelStderrLines[\s\S]{0,120}shift\(\)/.test(clientTs), 'G3 环形超限 shift 淘汰')

// G4 内核 stderr 落盘为 warn 档
ok(/function noteKernelStderr[\s\S]{0,400}writeDiagLog/.test(clientTs), 'G4 noteKernelStderr 接 writeDiagLog')
ok(clientTs.includes("source: 'kernel-stderr'"), 'G4 stderr 落盘 source=kernel-stderr')
ok(clientTs.includes("level: 'warn'"), 'G4 stderr 落盘 level=warn')
ok(/stderr\?\.on\('data'[\s\S]{0,200}noteKernelStderr/.test(clientTs), 'G4 stderr data 回调接 noteKernelStderr')
ok(clientTs.includes('flushKernelStderr()'), 'G4 退出时冲刷半行')

// runtime / engine 接线
ok(runtimeTs.includes('writeDiagLog'), 'G2b runtime 接 writeDiagLog')
ok(engineTs.includes('writeDiagLog'), 'G2b engine 接 writeDiagLog')

// ── 行为断言（需先 build 生成 lib） ──
const runLogMod = await import(pathToFileURL(join(root, 'lib', 'core', 'run-log.js')).href)

const home = join(tmpdir(), 'dsh-mc-r183-' + String(process.pid))
const savedHome = process.env['DSH_MATH_CALC_HOME']
const savedLog = process.env['DSH_MATH_CALC_LOG']
process.env['DSH_MATH_CALC_HOME'] = home
const waitLog = () => new Promise((resolve) => setTimeout(resolve, 200))
const readLogText = () => { const p = runLogMod.runLogPath(); return existsSync(p) ? readFileSync(p, 'utf8') : '' }

try {
  // G1 off 全关：不创建日志文件
  process.env['DSH_MATH_CALC_LOG'] = 'off'
  runLogMod.flushRunLog()
  runLogMod.writeDiagLog({ source: 't', level: 'warn', message: 'OFF-WARN' })
  runLogMod.writeRunLog({ at: 'x', operation: 't', ok: true })
  ok(!existsSync(runLogMod.runLogPath()), 'G1 off 时不创建日志文件')

  // G6 默认 info
  delete process.env['DSH_MATH_CALC_LOG']
  runLogMod.flushRunLog()
  eq(runLogMod.runLogLevel(), 'info', 'G6 未设时级别为 info')

  // G7 warn / error 级别展开
  process.env['DSH_MATH_CALC_LOG'] = 'warn'
  eq(runLogMod.runLogLevel(), 'warn', 'G7 warn 档解析为 warn')
  process.env['DSH_MATH_CALC_LOG'] = 'error'
  eq(runLogMod.runLogLevel(), 'error', 'G7 error 档解析为 error')

  // G5 debug 档落盘 + 级别过滤
  process.env['DSH_MATH_CALC_LOG'] = 'debug'
  runLogMod.flushRunLog()
  runLogMod.writeDiagLog({ source: 't', level: 'debug', message: 'DBG-VISIBLE' })
  runLogMod.writeDiagLog({ source: 't', level: 'info', message: 'INF-VISIBLE' })
  await waitLog()
  let text = readLogText()
  ok(text.includes('DBG-VISIBLE'), 'G5 debug 档 debug 记录落盘')
  ok(text.includes('INF-VISIBLE'), 'G5 debug 档 info 记录落盘')

  process.env['DSH_MATH_CALC_LOG'] = 'info'
  runLogMod.flushRunLog()
  runLogMod.writeDiagLog({ source: 't', level: 'debug', message: 'DBG-HIDDEN' })
  runLogMod.writeDiagLog({ source: 't', level: 'info', message: 'INF-KEPT' })
  await waitLog()
  text = readLogText()
  ok(text.includes('INF-KEPT'), 'G5 info 档 info 记录落盘')
  ok(!text.includes('DBG-HIDDEN'), 'G5 info 档 debug 记录被 pino 过滤')

  process.env['DSH_MATH_CALC_LOG'] = 'warn'
  runLogMod.flushRunLog()
  runLogMod.writeDiagLog({ source: 't', level: 'info', message: 'INF-HIDDEN2' })
  runLogMod.writeDiagLog({ source: 't', level: 'warn', message: 'WRN-KEPT2' })
  await waitLog()
  text = readLogText()
  ok(text.includes('WRN-KEPT2'), 'G7 warn 档 warn 记录落盘')
  ok(!text.includes('INF-HIDDEN2'), 'G7 warn 档 info 记录被过滤')

  // G8 entryFromResult 脱敏
  const entry = runLogMod.entryFromResult(
    { expression: '1+1', workspaceVariables: { secret: 'S3CR3T-VALUE' } },
    { ok: true, operation: 'evaluate' },
    Date.now()
  )
  ok(!entry.input.includes('S3CR3T-VALUE'), 'G8 日志 input 不含 workspaceVariables 值')
  ok(!entry.input.includes('workspaceVariables'), 'G8 日志 input 不含 workspaceVariables 键名')
  ok(entry.input.includes('1+1'), 'G8 日志 input 保留表达式')

  // G9 坏行跳过：好行仍可读
  const p = runLogMod.runLogPath()
  runLogMod.flushRunLog()
  const good = JSON.stringify({ at: 'x', operation: 't', ok: true })
  writeFileSync(p, 'NOT-A-JSON-LINE' + String.fromCharCode(10) + good + String.fromCharCode(10), 'utf8')
  const entries = runLogMod.readRecentRunLogs(50)
  eq(entries.length, 1, 'G9 坏行跳过且好行保留')
  eq(entries[0].operation, 't', 'G9 读到的好行内容正确')
} finally {
  runLogMod.flushRunLog()
  if (savedHome === undefined) delete process.env['DSH_MATH_CALC_HOME']
  else process.env['DSH_MATH_CALC_HOME'] = savedHome
  if (savedLog === undefined) delete process.env['DSH_MATH_CALC_LOG']
  else process.env['DSH_MATH_CALC_LOG'] = savedLog
}

console.log('r183 日志守护：通过 ' + pass + '，失败 ' + fail)
if (fail > 0) process.exit(1)