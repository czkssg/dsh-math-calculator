/**
 * 运行日志：用 **pino + rotating-file-stream**（开源组合），不自写轮转。
 *
 * 用户要求（2026-11-15）：**不依赖使用者自行反馈**——每次调用的结果与报错自动落盘。
 *
 * 选型（先查开源，见 docs/运行日志.md）：
 * - `pino` 10.4.0（MIT，JSON 原生日志，周下载千万级）
 * - `rotating-file-stream` 4.0.0（MIT，按大小轮转，零依赖）
 *
 * 位置：`<DSH_MATH_CALC_HOME>/logs/run.log.jsonl`；超过 2 MB 轮转成 `run.log.1.jsonl`。
 * （`runLogDirectory()` 写作 `join(workspaceDirectory(), '..', 'logs')`，而 `workspaceDirectory()`
 * 本身是 `<HOME>/workspaces`，路径归一化后即 `<HOME>/logs`，与本注释及 docs/运行日志.md 一致。）
 *
 * ## 开关
 *
 * `DSH_MATH_CALC_LOG`：`off` 全关（含 warn/error，测试与压测用，零开销）；
 * `debug` 开 debug 档（D3：已折叠原 `DSH_MATH_DEBUG`）；其它值或未设为 `info`。
 *
 * @module dsh-math-calculator/core/run-log
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createStream, type RotatingFileStream } from 'rotating-file-stream'
import { pino, type Logger } from 'pino'
import { workspaceDirectory } from '../io/workspace-store.js'

/** 单条日志。 */
export interface RunLogEntry {
  at: string
  operation: string
  ok: boolean
  errorType?: string
  errorMessage?: string
  ms?: number
  input?: string
}

/** 诊断日志条目：内核 stderr、下载事件等非「单次调用」类事件。 */
export interface DiagLogEntry {
  /** ISO 时间；省略则由写入方补。 */
  at?: string
  /** 来源（如 kernel-stderr / kernel-download）。 */
  source: string
  /** 级别（与 pino 阈值配合：off 全关，debug 档才出 debug）。 */
  level: 'debug' | 'info' | 'warn' | 'error'
  /** 内容（单行文本）。 */
  message: string
}

/** 日志是否启用（默认开；DSH_MATH_CALC_LOG=off 关闭）。 */
export function runLogEnabled(): boolean {
  return String(process.env['DSH_MATH_CALC_LOG'] ?? '').toLowerCase() !== 'off'
}

/**
 * 日志级别。
 *
 * D1：`off` 全关（含 warn/error），由 `runLogEnabled()` 单独判定，不在这里体现；
 * D3：`debug` 档开 debug 级日志，已折叠原 `DSH_MATH_DEBUG`。
 *
 * @returns pino 级别
 */
export function runLogLevel(): 'debug' | 'info' | 'warn' | 'error' {
  const value = String(process.env['DSH_MATH_CALC_LOG'] ?? '').toLowerCase()
  if (value === 'debug') return 'debug'
  if (value === 'warn') return 'warn'
  if (value === 'error') return 'error'
  return 'info'
}

/** 日志目录。 */
export function runLogDirectory(): string {
  return join(workspaceDirectory(), '..', 'logs')
}

/** 日志文件（当前档）。 */
export function runLogPath(): string {
  return join(runLogDirectory(), 'run.log.jsonl')
}

/** 轮转阈值：2 MB，由 rotating-file-stream 的 size 选项执行（单位大写，用字符串 '2M' 表达）。 */

let stream: RotatingFileStream | null = null
let logger: Logger | null = null

/** 取（或初始化）日志器。 */
function getLogger(): Logger {
  if (logger !== null) return logger
  const dir = runLogDirectory()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  /** rotating-file-stream 负责轮转；pino 负责 JSON 行与序列化。 */
  stream = createStream('run.log.jsonl', { path: dir, size: '2M', maxFiles: 1, history: 'run.log.1.jsonl' })
  logger = pino({ level: runLogLevel(), base: undefined, timestamp: false }, stream)
  return logger
}

/**
 * 写一条运行日志（失败静默，绝不影响工具返回）。
 *
 * @param entry - 日志内容
 */
export function writeRunLog(entry: RunLogEntry): void {
  if (!runLogEnabled()) return
  try {
    getLogger().info(entry)
  } catch {
    /* 日志写失败不抛：旁路功能 */
  }
}

/**
 * 写一条诊断日志（内核 stderr、下载事件等；失败静默，绝不影响工具返回）。
 *
 * @param entry - 诊断内容
 */
export function writeDiagLog(entry: DiagLogEntry): void {
  if (!runLogEnabled()) return
  try {
    const logger = getLogger()
    const record = {
      at: entry.at ?? new Date().toISOString(),
      source: entry.source,
      level: entry.level,
      message: entry.message,
    }
    if (entry.level === 'debug') logger.debug(record)
    else if (entry.level === 'warn') logger.warn(record)
    else if (entry.level === 'error') logger.error(record)
    else logger.info(record)
  } catch {
    /* 日志写失败不抛：旁路功能 */
  }
}

/**
 * 关闭日志流（测试/退出用；之后不能再写）。
 */
export function flushRunLog(): void {
  try {
    stream?.end()
    stream = null
    logger = null
  } catch {
    /* 忽略 */
  }
}

/**
 * 从工具结果构造日志条目。
 *
 * @param args - 调用参数
 * @param result - 工具返回
 * @param startedAt - 开始时间（ms）
 * @returns 日志条目
 */
export function entryFromResult(args: Record<string, unknown>, result: { ok: boolean; error?: { type?: string; message?: string }; operation?: string }, startedAt: number): RunLogEntry {
  // P0-1：不记工作区变量值（docs/运行日志.md 的隐私承诺）。序列化前剔除该键。
  const safeArgs: Record<string, unknown> = Object.assign({}, args)
  delete safeArgs['workspaceVariables']
  const input = typeof safeArgs['expression'] === 'string' ? safeArgs['expression'] : JSON.stringify(safeArgs).slice(0, 200)
  return {
    at: new Date().toISOString(),
    operation: result.operation ?? (typeof args['operation'] === 'string' ? args['operation'] : 'auto'),
    ok: result.ok === true,
    ...(result.error?.type !== undefined ? { errorType: result.error.type } : {}),
    ...(result.error?.message !== undefined ? { errorMessage: String(result.error.message).slice(0, 500) } : {}),
    ms: Math.max(0, Date.now() - startedAt),
    input: input.slice(0, 200),
  }
}

/**
 * 读最近 N 条日志（供排查/统计）。
 *
 * @param limit - 条数
 * @returns 日志条目
 */
export function readRecentRunLogs(limit = 50): RunLogEntry[] {
  try {
    const path = runLogPath()
    if (!existsSync(path)) return []
    const text = readFileSync(path, 'utf8')
    const lines = text.trim().split('\n').filter((line) => line !== '')
    // P0-7：坏行跳过而非整份丢弃——一行坏 JSON 不该让全部好行都读不出来。
    const entries: RunLogEntry[] = []
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as RunLogEntry)
      } catch {
        /* 坏行跳过 */
      }
    }
    return entries.slice(-limit)
  } catch {
    return []
  }
}
