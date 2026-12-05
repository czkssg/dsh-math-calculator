/**
 * 本地内核客户端（双体架构的「转接口」那一半）。
 *
 * ## 为什么要有它
 *
 * sympy/scipy/statsmodels/z3 在 JS 侧没有等价物，56 个数学领域里有 28 个卡在这里。
 * 把重型计算交给本地 Python 进程，插件只做协议适配与轻量计算——这是唯一能
 * 把覆盖推上去的路线（见 docs/双体架构设计.md）。
 *
 * ## 设计要点
 *
 * - **常驻**：python + sympy 冷启动约 2.4 s，每次 spawn 都付这个代价不可接受；
 * - **NDJSON**：一行一条 JSON-RPC 2.0 消息，stdin/stdout 双向；
 * - **惰性启动**：第一次调用才 spawn，失败后记住原因并报 `unavailable`；
 * - **超时**：每次调用带预算，超时由本侧拒绝（内核里的长任务无法中断，
 *   但调用方不必等下去）。
 *
 * @module dsh-math-calculator/features/kernel/client
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CalcError, type ErrorType } from '../../core/errors.js'
import { writeDiagLog } from '../../core/run-log.js'
import { runtimePythonPath } from './runtime.js'

/** 插件与内核之间的契约版本：主版本相同即兼容，次版本只增不改。 */
export const KERNEL_CONTRACT = '1.1'

/** 内核脚本位置：lib/features/kernel → 项目根 → kernel/。 */
const KERNEL_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'kernel', 'localmath_kernel.py')

/**
 * 启动命令：python + 内核脚本。
 *
 * 优先级 **LOCALMATH_PYTHON > 内置运行时 > 系统 python**：显式环境变量是人工指定的
 * （排障、换解释器、多版本共存都靠它），必须压过自动下载的运行时，否则设了也不生效；
 * 内置运行时只做「没装 Python 时的确定性兜底」。
 *
 * @returns 可执行文件与参数
 */
export function resolveKernelLaunch(): { command: string; args: string[] } {
  const explicit = process.env['LOCALMATH_PYTHON']
  if (explicit !== undefined && explicit !== '') return { command: explicit, args: [KERNEL_SCRIPT] }
  const bundled = runtimePythonPath()
  if (bundled !== null) return { command: bundled, args: [KERNEL_SCRIPT] }
  return { command: 'python', args: [KERNEL_SCRIPT] }
}

/**
 * 取契约版本的主版本号（'1.1' 取 '1'）。
 *
 * @param version - 契约版本字符串，可能来自内核 health
 * @returns 主版本号，无法解析时为 null
 */
export function contractMajor(version: string | undefined): string | null {
  if (version === undefined) return null
  const matched = /^(\d+)\./.exec(version.trim())
  return matched === null ? null : matched[1]
}

/**
 * 内核契约是否与本插件兼容：只比主版本（次版本按约定只增不改）。
 *
 * 版本握手放在首次 kernel.capabilities 的返回里顺带完成，不额外发一次 RPC。
 *
 * @param actual - 内核报告的契约版本
 * @returns 主版本一致为 true
 */
export function contractCompatible(actual: string | undefined): boolean {
  const a = contractMajor(actual)
  return a !== null && a === contractMajor(KERNEL_CONTRACT)
}

/** 单次调用默认预算（毫秒）。 */
const DEFAULT_TIMEOUT_MS = 30000

/** 内核返回的错误体。 */
interface KernelErrorBody {
  code: string
  message: string
  hint?: string
  retry?: string
}

/** 内核调用结果。 */
export interface KernelResult {
  value: string
  numeric: number | null
  precision: string
  engine: string
  /** 内核自己给的限定提示（如 mpc 的控制量截断、PCE 的低拟合度），必须随结果一起透出。 */
  notice?: string
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/** 内核错误码 → 本插件错误类型（只增不改）。 */
const CODE_TO_TYPE: Record<string, ErrorType> = {
  PARSE_ERROR: 'syntax',
  UNSAFE_EXPRESSION: 'invalid_argument',
  /** 参数本身不合法（不是「缺」也不是「类型错」，例如单参数分布被塞了 scale）。 */
  INVALID_ARGUMENT: 'invalid_argument',
  UNKNOWN_IDENTIFIER: 'unknown_symbol',
  /** 参数个数/类型不对 —— 缺必填参数归 missing_params，类型错归 invalid_argument。 */
  ARITY_MISMATCH: 'missing_params',
  NO_CAPABILITY: 'unknown_subcommand',
  METHOD_NOT_FOUND: 'unknown_subcommand',
  DOMAIN_ERROR: 'no_solution',
  NO_CONVERGENCE: 'no_solution',
  /** 定义域内无解（丢番图无整数解、离散对数无解、ζ(1) 发散等）—— 不是内部错误。 */
  NO_SOLUTION: 'no_solution',
  RESOURCE_EXHAUSTED: 'invalid_argument',
  TIMEOUT: 'timeout',
  ENGINE_UNAVAILABLE: 'unavailable',
  INTERNAL_ERROR: 'internal',
}

let child: ChildProcess | null = null
let buffer = ''
let sequence = 0
/**
 * 连续崩溃计数：第一次崩允许下次调用重新拉起（瞬时故障，
 * 例如宿主机杀进程）；连续两次才判定内核不可用，避免一次抖动就永久失效。
 */
let consecutiveFailures = 0
/**
 * 进程退出时杀掉内核，避免留下孤儿 Python（实测：套件 process.exit 后
 * 内核仍驻留，多次运行会堆积多个 python 进程）。
 */
process.once('exit', () => {
  try {
    child?.kill()
  } catch {
    /* 已经退出 */
  }
})
const pending = new Map<number, PendingRequest>()
let lastFailure: string | null = null

/** 主动杀内核时记账，避免退出回调把它算成崩溃。 */
let pendingIntentionalExits = 0

/** 上次主动重置内核的时间戳（毫秒）。 */
let lastResetAt = 0

/** 重置冷却窗口：窗口内再次超时不再重启，避免超时风暴下反复 fork。 */
const RESET_COOLDOWN_MS = 5000

/** 把内核错误体转成 CalcError。 */
function toCalcError(body: KernelErrorBody): CalcError {
  const type = CODE_TO_TYPE[body.code] ?? 'internal'
  return new CalcError(type, body.message, body.hint !== undefined && body.hint !== '' ? body.hint : '检查内核状态：kernel 操作传 capability:"health"')
}

/** 进程不可用的统一错误。 */
function unavailableError(): CalcError {
  return new CalcError(
    'unavailable',
    '本地内核不可用' + (lastFailure !== null ? '：' + lastFailure : ''),
    '内核需要 Python 3.10+ 与 sympy/scipy。装好后重试；不装也能用插件内置的 872 条公式。',
  )
}

/** 逐行解析内核输出。 */
function consume(chunk: string): void {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line !== '') handleLine(line)
    index = buffer.indexOf('\n')
  }
}

function handleLine(line: string): void {
  let message: { id?: number; result?: unknown; error?: KernelErrorBody }
  try {
    message = JSON.parse(line) as typeof message
  } catch {
    return
  }
  if (typeof message.id !== 'number') return
  const slot = pending.get(message.id)
  if (slot === undefined) return
  pending.delete(message.id)
  clearTimeout(slot.timer)
  if (message.error !== undefined) slot.reject(toCalcError(message.error))
  else {
    consecutiveFailures = 0
    slot.resolve(message.result)
  }
}

/** 主动丢弃当前内核进程。

 * 内核是单线程串行处理的：一次超时的计算无法中途取消，继续复用这个进程会让
 * 后续每次调用都排在它后面（实测被堵 16~19 秒，默认 30 秒预算下会级联超时）。
 * 因此超时即换一个新进程，代价是一次冷启动（实测 0.7~0.8 秒）。
 * @param makeError - 拒绝其余在途请求时使用的错误工厂
 */
function resetChild(makeError: () => CalcError): void {
  pendingIntentionalExits += 1
  const current = child
  buffer = ''
  if (current !== null) {
    try {
      current.kill()
    } catch {
      pendingIntentionalExits -= 1
    }
  }
  rejectAll(makeError)
}

/** 内核 stderr 环形缓冲上限（行）。崩溃 traceback 常走 stderr，留最近若干行供排障。 */
const KERNEL_STDERR_MAX = 200

/** 内核 stderr 已入库的行（只保留尾部，超出即丢最旧的）。 */
const kernelStderrLines: string[] = []

/** 尚未见到换行的半行（stderr 分块到达，末块可能不完整）。 */
let stderrPending = ''

/**
 * 取内核 stderr 尾部若干行（诊断用，不影响任何调用结果）。
 *
 * 内核不把诊断写进 stdout（那会污染 NDJSON 协议），崩溃 traceback 只走 stderr；
 * 本函数把这些行留在内存里，配合落盘日志形成「内存尾部 + 文件全量」两级线索。
 *
 * @param max - 取最近多少行，默认环形缓冲上限
 * @returns 尾部行副本（最新的在最后）
 */
export function kernelStderrTail(max: number = KERNEL_STDERR_MAX): string[] {
  return kernelStderrLines.slice(-max)
}

/**
 * 把一段内核 stderr 追加进环形缓冲并落盘。
 *
 * 只做「转发」：不解析、不改变调用结果，也不在同步调用路径上执行——
 * 本函数由 stderr 的 data 事件驱动，属于后台异步路径。
 *
 * @param chunk - stderr 到达的一段文本
 */
function noteKernelStderr(chunk: string): void {
  stderrPending += chunk
  const lines = stderrPending.split('\n')
  stderrPending = lines.pop() ?? ''
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '')
    if (line !== '') {
      kernelStderrLines.push(line)
      if (kernelStderrLines.length > KERNEL_STDERR_MAX) kernelStderrLines.shift()
      writeDiagLog({ source: 'kernel-stderr', level: 'warn', message: line })
    }
  }
}

/** 内核退出时冲刷最后一段没有换行的半行。 */
function flushKernelStderr(): void {
  if (stderrPending === '') return
  const line = stderrPending.replace(/\r$/, '')
  stderrPending = ''
  if (line !== '') {
    kernelStderrLines.push(line)
    if (kernelStderrLines.length > KERNEL_STDERR_MAX) kernelStderrLines.shift()
    writeDiagLog({ source: 'kernel-stderr', level: 'warn', message: line })
  }
}

/** 启动内核（幂等）。 */
function ensureChild(): ChildProcess {
  if (child !== null && child.exitCode === null && !child.killed) return child
  if (lastFailure !== null) throw unavailableError()
  const launch = resolveKernelLaunch()
  const spawned = spawn(launch.command, launch.args, { stdio: ['pipe', 'pipe', 'pipe'] })
  spawned.stdout?.setEncoding('utf8')
  spawned.stdout?.on('data', (chunk: string) => consume(chunk))
  spawned.stderr?.setEncoding('utf8')
  spawned.stderr?.on('data', (chunk: string) => noteKernelStderr(chunk))
  spawned.on('error', (error: Error) => {
    consecutiveFailures += 1
    if (consecutiveFailures >= 2) lastFailure = error.message
    rejectAll()
  })
  spawned.on('exit', (code: number | null) => {
    flushKernelStderr()
    if (pendingIntentionalExits > 0) {
      pendingIntentionalExits -= 1
      rejectAll()
      return
    }
    if (code !== 0 && code !== null) {
      consecutiveFailures += 1
      if (consecutiveFailures >= 2) lastFailure = '内核连续崩溃（退出码 ' + String(code) + '）'
    }
    rejectAll()
  })
  child = spawned
  return spawned
}

function rejectAll(makeError: () => CalcError = unavailableError): void {
  for (const [id, slot] of pending) {
    clearTimeout(slot.timer)
    slot.reject(makeError())
    pending.delete(id)
  }
  child = null
}

/** 发一条 JSON-RPC 请求。 */
async function rpc(method: string, params: Record<string, unknown>, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<unknown> {
  let processHandle: ChildProcess
  try {
    processHandle = ensureChild()
  } catch (error) {
    throw error
  }
  const id = ++sequence
  return await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      const timeoutError = (): CalcError =>
        new CalcError(
          'timeout',
          '内核调用超时（' + String(timeoutMs) + ' ms）',
          '已丢弃该内核进程，下次调用会重启（约 1 秒）；也可以把问题拆小，或改用数值近似（ode/integral 的内置实现）。',
        )
      const now = Date.now()
      if (now - lastResetAt >= RESET_COOLDOWN_MS) {
        lastResetAt = now
        resetChild(timeoutError)
      }
      reject(timeoutError())
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
    processHandle.stdin?.write(line, (error) => {
      if (error !== undefined && error !== null) {
        pending.delete(id)
        clearTimeout(timer)
        reject(unavailableError())
      }
    })
  })
}

/**
 * 调用一个内核能力。
 *
 * @param capability - 能力名（integrate / differentiate / simplify / solve）
 * @param args - 能力参数（expr / var / from / to 等）
 * @param timeoutMs - 预算
 * @returns 统一结果
 */
export async function kernelCall(capability: string, args: Record<string, unknown>, timeoutMs?: number): Promise<KernelResult> {
  const result = await rpc('kernel.call', { capability, args }, timeoutMs)
  return result as KernelResult
}

/**
 * 内核能力清单。
 *
 * 参数按能力名 / 说明 / 领域做子串过滤（不区分大小写），只返回匹配项；
 * 让调用方按需查询，而不是一次拉回全部能力表（省 token，也不会拿到过期参数）。
 *
 * @param query 关键词；省略或空串取全部
 * @returns 内核能力清单（含 contract / capabilities / total）
 */
export async function kernelCapabilities(query?: string): Promise<Record<string, unknown>> {
  const trimmed = (query ?? '').trim()
  const params: Record<string, unknown> = trimmed === '' ? {} : { query: trimmed }
  return (await rpc('kernel.capabilities', params)) as Record<string, unknown>
}

/** 健康检查。 */
export async function kernelHealth(): Promise<{ ok: boolean; python?: string; contract?: string }> {
  return (await rpc('kernel.health', {})) as { ok: boolean; python?: string; contract?: string }
}

/** 关闭内核（宿主退出或测试清理时调用）。 */
export async function shutdownKernel(): Promise<void> {
  if (child === null) return
  try {
    await rpc('kernel.shutdown', {}, 3000)
  } catch {
    /* 关不掉也继续 */
  }
  child?.kill()
  child = null
}
