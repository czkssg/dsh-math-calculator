/**
 * 内置 Python 内核 runtime（Windows x64）的定位、下载、校验与解压。
 *
 * 设计要点：
 * - 只在 Windows x64 上启用；其它平台 runtimePythonPath() 返回 null，调用方回退系统 Python。
 * - 目录：%LOCALAPPDATA%\\dsh-math-calculator\\kernel-runtime\\v<version>-<platform>，
 *   可用 DSH_MATH_CALC_RUNTIME_DIR 覆盖（测试用）。
 * - 下载走 KERNEL_RUNTIME.urls（GitHub Release 直连 + ghproxy 镜像回退），逐个尝试。
 * - 完整性：sha256 + 字节数双校验，不符即换下一个源。
 * - 解压：先解到 <root>.staging，校验通过再整体替换 <root>，避免半成品被当成可用 runtime。
 * - 自动下载可用 DSH_MATH_CALC_AUTO_FETCH=0 关闭；任何失败只返回 failed，从不抛给调用方。
 *
 * @module dsh-math-calculator/features/kernel/runtime
 */

import { spawn as spawnProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { KERNEL_RUNTIME } from './runtime-manifest.js'
import { writeDiagLog } from '../../core/run-log.js'

/**
 * 下载/解压的诊断日志。
 *
 * 走 run-log 的诊断通道落盘（D1：DSH_MATH_CALC_LOG=off 时全关，连 warn/error 也不输出）。
 * 保留原诊断文案，便于按日志排查下载/校验/解压失败。
 */
function log(message: string): void {
  writeDiagLog({ source: 'kernel-runtime', level: 'warn', message })
}

/** ensureKernelRuntime 的结论。 */
export interface EnsureResult {
  /** present=已就绪；installed=本次装好；failed=下载/校验/解压失败；unsupported=平台不支持；disabled=被开关关闭 */
  status: 'present' | 'installed' | 'failed' | 'unsupported' | 'disabled'
  /** 可用时返回 python 可执行文件路径 */
  python: string | null
  /** 失败原因（status=failed 时非空） */
  error: string | null
}

/** 当前平台标签；与 manifest 的 platform 对照。 */
export function runtimePlatform(): string {
  // Node 的 process.platform 是 'win32'，manifest 里用 'win'，这里统一映射，避免 'win32-x64' 永不等于 'win-x64'。
  const os = process.platform === 'win32' ? 'win' : process.platform
  return os + '-' + process.arch
}

/** runtime 根目录（含版本与平台，便于并行装多版本）。 */
export function runtimeRoot(): string {
  const override = process.env['DSH_MATH_CALC_RUNTIME_DIR']
  if (override !== undefined && override !== '') return override
  const base = process.platform === 'win32'
    ? (process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'))
    : join(homedir(), '.local', 'share')
  return join(base, 'dsh-math-calculator', 'kernel-runtime', 'v' + KERNEL_RUNTIME.version + '-' + KERNEL_RUNTIME.platform)
}

/** 已就绪时返回内置 python 路径，否则 null。 */
export function runtimePythonPath(): string | null {
  if (runtimePlatform() !== KERNEL_RUNTIME.platform) return null
  const candidate = join(runtimeRoot(), 'py', KERNEL_RUNTIME.platform.startsWith('win') ? 'python.exe' : 'bin/python3')
  return existsSync(candidate) ? candidate : null
}

/** 文件 sha256（十六进制）。 */
function fileSha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

/** 用系统 tar 解压 .tar.gz 到目标目录（Windows 10+ / macOS / Linux 均自带）。 */
function extractTarGz(archive: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess('tar', ['-xzf', archive, '-C', dest], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code: number | null) => {
      if (code === 0) resolve()
      else reject(new Error('tar 退出码 ' + String(code) + (stderr.trim() === '' ? '' : '：' + stderr.trim().slice(-300))))
    })
  })
}

/** 从一个源下载到目标文件。 */
async function downloadOne(url: string, dest: string, signal: AbortSignal): Promise<void> {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error('HTTP ' + String(response.status))
  if (response.body === null) throw new Error('响应体为空')
  await pipeline(Readable.fromWeb(response.body as never), createWriteStream(dest))
}

/** 同一进程内的并发调用共享一次下载。 */
let inflight: Promise<EnsureResult> | null = null

/**
 * 确保内置 runtime 就绪（幂等；并发安全）。
 *
 * @returns 结论；失败不抛错，由调用方决定回退策略
 */
export function ensureKernelRuntime(): Promise<EnsureResult> {
  if (inflight === null) {
    inflight = doEnsure().finally(() => {
      inflight = null
    })
  }
  return inflight
}

/** 真正干活的部分。 */
async function doEnsure(): Promise<EnsureResult> {
  const present = runtimePythonPath()
  if (present !== null) return { status: 'present', python: present, error: null }
  if (process.env['DSH_MATH_CALC_AUTO_FETCH'] === '0') {
    return { status: 'disabled', python: null, error: '自动下载已关闭（DSH_MATH_CALC_AUTO_FETCH=0）' }
  }
  if (runtimePlatform() !== KERNEL_RUNTIME.platform) {
    return { status: 'unsupported', python: null, error: '内置 runtime 只支持 ' + KERNEL_RUNTIME.platform + '，当前 ' + runtimePlatform() }
  }

  const root = runtimeRoot()
  const staging = root + '.staging'
  const downloadDir = root + '.download'
  const archivePath = join(downloadDir, KERNEL_RUNTIME.archive)
  try {
    mkdirSync(downloadDir, { recursive: true })
  } catch (error) {
    return { status: 'failed', python: null, error: '创建下载目录失败：' + (error instanceof Error ? error.message : String(error)) }
  }

  let lastError = ''
  for (const url of KERNEL_RUNTIME.urls) {
    try {
      log('下载 ' + url)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 180000)
      try {
        await downloadOne(url, archivePath, controller.signal)
      } finally {
        clearTimeout(timer)
      }
      const actualSize = statSync(archivePath).size
      if (actualSize !== KERNEL_RUNTIME.size) throw new Error('大小不符：' + String(actualSize) + ' ≠ ' + String(KERNEL_RUNTIME.size))
      const actualSha = await fileSha256(archivePath)
      if (actualSha !== KERNEL_RUNTIME.sha256) throw new Error('sha256 不符（' + actualSha.slice(0, 12) + '…）')
      log('校验通过（' + String(actualSize) + ' B），解压中')
      rmSync(staging, { recursive: true, force: true })
      mkdirSync(staging, { recursive: true })
      await extractTarGz(archivePath, staging)
      if (!existsSync(join(staging, 'py', 'python.exe'))) throw new Error('解压后缺少 py/python.exe')
      rmSync(root, { recursive: true, force: true })
      renameSync(staging, root)
      rmSync(downloadDir, { recursive: true, force: true })
      const installed = runtimePythonPath()
      log('安装完成：' + String(installed))
      return { status: 'installed', python: installed, error: null }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      log('该源失败：' + lastError)
    }
  }
  rmSync(downloadDir, { recursive: true, force: true })
  return { status: 'failed', python: null, error: '所有下载源均失败：' + lastError }
}
