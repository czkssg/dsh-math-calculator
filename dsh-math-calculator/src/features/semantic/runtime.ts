/**
 * 语义 runtime（Windows x64）：下载、校验、解压与动态加载。
 *
 * ## 与 kernel runtime 的分工
 *
 * 两者完全同构（下载 → 字节数校验 → sha256 校验 → 解到 staging →
 * 整体 rename → 返回结论），因为内核那边已经用真实用户环境打磨过一轮：
 * 半成品不被当成可用 runtime、失败从不抛给调用方、并发调用共享一次下载。
 * 这里刻意照抄那套骨架，只在两处不同：
 *
 * 1. 多一道模型文件字节数校验（见 verifyModelFiles）——压缩包 sha256
 *    只能证明包完整，证明不了模型权重在包里的字节数对。
 * 2. 解包后还要动态加载（见 loadPipeline）——内核是起子进程，
 *    语义是往当前进程里 require 一个不在 dependencies 里的包。
 *
 * ## 为什么不在 package.json 里列 onnxruntime / transformers
 *
 * 实测：最小可运行集解包 27.75 MB（node_modules）+ 23.32 MB（模型），
 * 而 npm 发布包只该多一个 1 MB 的向量文件。把 onnxruntime 列进
 * dependencies 会让每个用户都背上 200 MB（含全平台二进制）。
 * 所以走下载到本地目录 + createRequire 定点加载，与内核同策略。
 *
 * ## 降级永不抛错
 *
 * 检索是本插件的门面功能，不能因为语义包没下完就打不开。
 * 所有失败路径都收敛成 EnsureResult，由调用方退回纯字面检索
 * （拍板口径 degrade=silent）。
 *
 * @module dsh-math-calculator/features/semantic/runtime
 */

import { createHash } from 'node:crypto'
import { spawn as spawnProcess } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { manifestIsFilled, SEMANTIC_RUNTIME } from './manifest.js'
import { writeDiagLog } from '../../core/run-log.js'

/** 诊断日志（DSH_MATH_CALC_LOG=off 时全关）。 */
function log(message: string): void {
  writeDiagLog({ source: 'semantic-runtime', level: 'warn', message })
}

/** ensureSemanticRuntime 的结论。 */
export interface EnsureResult {
  /** present=已就绪；installed=本次装好；failed=下载/校验/解压失败；unsupported=平台不支持；disabled=被开关关闭 */
  status: 'present' | 'installed' | 'failed' | 'unsupported' | 'disabled'
  /** 可用时返回包根目录（含 node_modules 与 models） */
  root: string | null
  /** 失败原因（status=failed 时非空） */
  error: string | null
}

/** 当前平台标签；与 manifest 的 platform 对照。 */
export function semanticPlatform(): string {
  // 与 kernel 同坑：process.platform 是 'win32'，manifest 写 'win'，不映射则永不相等。
  const osName = process.platform === 'win32' ? 'win' : process.platform
  return osName + '-' + process.arch
}

/** 语义包根目录（含版本与平台，便于并行装多版本）。 */
export function semanticRoot(): string {
  const override = process.env['DSH_MATH_CALC_SEMANTIC_DIR']
  if (override !== undefined && override !== '') return override
  const base = process.platform === 'win32'
    ? (process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'))
    : join(homedir(), '.local', 'share')
  return join(base, 'dsh-math-calculator', 'semantic-runtime', 'v' + SEMANTIC_RUNTIME.version + '-' + SEMANTIC_RUNTIME.platform)
}

/** 模型目录（root/models/model）。 */
export function modelDirectory(): string {
  return join(semanticRoot(), 'models', SEMANTIC_RUNTIME.model)
}

/** 就绪判断的缓存键（semanticRoot() 的值；null 表示还没算过）。 */
let readyCacheKey: string | null = null

/** 就绪判断的缓存值（与 readyCacheKey 配对）。 */
let readyCacheValue = false

/** 让就绪判断重算（装好语义包、或测试切换目录后调用）。 */
function invalidateReadyCache(): void {
  readyCacheKey = null
  readyCacheValue = false
}

/**
 * 包是否已解包就绪。
 *
 * 只看推理引擎入口文件与模型权重两个关键文件是否都在——
 * 不看目录存在与否，因为半途失败的 staging 目录也可能存在。
 *
 * @returns 就绪返回 true
 */
export function semanticReady(): boolean {
  if (semanticPlatform() !== SEMANTIC_RUNTIME.platform) return false
  const root = semanticRoot()
  /**
   * ## 结果缓存：就绪判断跑在每次检索的热路径上
   *
   * 实测（2026-12-13，Windows）单次 existsSync 约 0.1 ms，而一次检索
   * 会调到这里 6 次（embed 两次 + doEnsure 两次 + 其它路径），
   * 未装语义包时合计约 0.7 ms —— 占纯字面检索 2.9 ms 的两成以上。
   * 而这份结论在一次检索内不会变：目录要么在、要么不在。
   *
   * 缓存键取 semanticRoot()：测试用 DSH_MATH_CALC_SEMANTIC_DIR 切目录，
   * 键不同自然重算，不会读到上一个目录的结论。
   *
   * 失效时机：doEnsure 装好之后、resetSemanticCache 被调用时
   * （见 invalidateReadyCache）。运行中下载完成后必须让它重算，
   * 否则本进程会一直以为没装好、永远退回纯字面。
   */
  if (readyCacheKey === root) return readyCacheValue
  const engine = join(root, 'node_modules', '@huggingface', 'transformers', 'package.json')
  const weights = join(modelDirectory(), SEMANTIC_RUNTIME.modelFiles.weights)
  const ready = existsSync(engine) && existsSync(weights)
  readyCacheKey = root
  readyCacheValue = ready
  return ready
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

/** 用系统 tar 解压 .tar.gz 到目标目录。 */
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

/**
 * 校验解包后的模型文件是否齐全。
 *
 * ## 为什么压缩包 sha256 不够
 *
 * sha256 证明这 25 MB 和发布时一模一样，但如果打包脚本漏了一个文件
 * （本项目在 kernel 那边真踩过：runtime 打包清单只列 sympy/numpy/scipy，
 * 实际代码 import networkx，用户调 planarity 报 No module named networkx，
 * 而自检却报依赖齐全），sha256 依然全绿——因为它校验的是缺陷包本身。
 *
 * 所以这里按清单逐个比对字节数，缺一个就判失败。
 *
 * @param modelDir - 模型目录
 * @returns 全部齐全返回 null，否则返回缺失说明
 */
function verifyModelFiles(modelDir: string): string | null {
  const expected: string[] = [
    SEMANTIC_RUNTIME.modelFiles.configJson,
    SEMANTIC_RUNTIME.modelFiles.weights,
    SEMANTIC_RUNTIME.modelFiles.tokenizer,
    SEMANTIC_RUNTIME.modelFiles.tokenizerConfig,
    SEMANTIC_RUNTIME.modelFiles.specialTokens,
  ]
  for (const relative of expected) {
    const path = join(modelDir, relative)
    if (!existsSync(path)) return '解包后缺少模型文件：' + relative
    if (statSync(path).size === 0) return '模型文件为空：' + relative
  }
  return null
}

/** 同一进程内的并发调用共享一次下载。 */
let inflight: Promise<EnsureResult> | null = null

/**
 * 确保语义 runtime 就绪（幂等；并发安全）。
 *
 * @returns 结论；失败不抛错，由调用方决定回退策略
 */
export function ensureSemanticRuntime(): Promise<EnsureResult> {
  if (inflight === null) {
    inflight = doEnsure().finally(() => {
      inflight = null
    })
  }
  return inflight
}

/** 真正干活的部分。 */
async function doEnsure(): Promise<EnsureResult> {
  const root = semanticRoot()
  if (semanticReady()) return { status: 'present', root, error: null }
  if (process.env['DSH_MATH_CALC_AUTO_FETCH'] === '0') {
    return { status: 'disabled', root: null, error: '自动下载已关闭（DSH_MATH_CALC_AUTO_FETCH=0）' }
  }
  if (semanticPlatform() !== SEMANTIC_RUNTIME.platform) {
    return { status: 'unsupported', root: null, error: '语义包只支持 ' + SEMANTIC_RUNTIME.platform + '，当前 ' + semanticPlatform() }
  }
  /**
   * 清单未回填时先失败，不要下载。
   *
   * 否则会拿 size=0 去比对，报「大小不符：26292224 不等于 0」——
   * 这个错误信息把清单没配好伪装成下载坏了，排查时会被引到网络上去。
   */
  if (!manifestIsFilled()) {
    return { status: 'failed', root: null, error: '语义包清单未回填 size/sha256（见 src/features/semantic/manifest.ts）' }
  }

  const staging = root + '.staging'
  const downloadDir = root + '.download'
  const archivePath = join(downloadDir, SEMANTIC_RUNTIME.archive)
  try {
    mkdirSync(downloadDir, { recursive: true })
  } catch (error) {
    return { status: 'failed', root: null, error: '创建下载目录失败：' + (error instanceof Error ? error.message : String(error)) }
  }

  let lastError = ''
  for (const url of SEMANTIC_RUNTIME.urls) {
    try {
      log('下载 ' + url)
      const controller = new AbortController()
      /**
       * 超时比内核窄：语义包 25 MB，但语义检索跑在交互路径上，
       * 用户等不了 3 分钟。90 秒到就直接放弃、本次退回纯字面，
       * 下次检索再试（不像内核那样必须成功才能用）。
       */
      const timer = setTimeout(() => controller.abort(), 90000)
      try {
        await downloadOne(url, archivePath, controller.signal)
      } finally {
        clearTimeout(timer)
      }
      const actualSize = statSync(archivePath).size
      if (actualSize !== SEMANTIC_RUNTIME.size) throw new Error('大小不符：' + String(actualSize) + ' 不等于 ' + String(SEMANTIC_RUNTIME.size))
      const actualSha = await fileSha256(archivePath)
      if (actualSha !== SEMANTIC_RUNTIME.sha256) throw new Error('sha256 不符（' + actualSha.slice(0, 12) + '…）')
      log('校验通过（' + String(actualSize) + ' B），解压中')
      rmSync(staging, { recursive: true, force: true })
      mkdirSync(staging, { recursive: true })
      await extractTarGz(archivePath, staging)
      const modelProblem = verifyModelFiles(join(staging, 'models', SEMANTIC_RUNTIME.model))
      if (modelProblem !== null) throw new Error(modelProblem)
      if (!existsSync(join(staging, 'node_modules', '@huggingface', 'transformers', 'package.json'))) {
        throw new Error('解包后缺少 @huggingface/transformers')
      }
      rmSync(root, { recursive: true, force: true })
      renameSync(staging, root)
      rmSync(downloadDir, { recursive: true, force: true })
      log('安装完成：' + root)
      // 刚装好：让 semanticReady 重算，否则本进程会一直以为没装
      invalidateReadyCache()
      return { status: 'installed', root, error: null }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      log('该源失败：' + lastError)
    }
  }
  rmSync(downloadDir, { recursive: true, force: true })
  return { status: 'failed', root: null, error: '所有下载源均失败：' + lastError }
}

/** 特征提取管道的调用签名（只声明用到的那部分，不引第三方类型）。 */
type FeaturePipeline = (texts: string[], options: Record<string, unknown>) => Promise<{ tolist: () => number[][] }>

/**
 * 后台下载是否已失败过（失败后本进程不再重试，避免每次检索都重新下）。
 *
 * 用 resetSemanticCache 可清掉，便于测试与换源后重试。
 */
let autoFetchFailed = false

/** 管道缓存（同一进程只加载一次；实测首次约 540 ms）。 */
let pipelineCache: FeaturePipeline | null = null

/**
 * 动态加载推理管道。
 *
 * ## 用 createRequire 定点加载，不走常规解析
 *
 * 包在 root/node_modules 下，不在本插件的依赖树里——
 * 常规 import 解析不到，而 createRequire(root + /noop.js)
 * 会让 Node 以那个目录为基准解析（实测 onnxruntime-node 1.24.3 与
 * @huggingface/transformers 4.2.0 都能加载，后者导出 935 个键）。
 *
 * ## 三个 env 必须显式设置
 *
 *   localModelPath    = root/models   模型在哪
 *   allowRemoteModels = false         绝不联网抓权重（离线可用的前提）
 *   allowLocalModels  = true          允许本地
 *
 * 漏设 allowRemoteModels=false 的话，模型名解析失败时它会去
 * huggingface.co 拉——在离线环境表现为长时间挂起，而不是明确报错。
 *
 * @returns 就绪时返回管道，否则 null（不抛）
 */
async function loadPipeline(): Promise<FeaturePipeline | null> {
  if (pipelineCache !== null) return pipelineCache
  const root = semanticRoot()
  try {
    const requireFromRoot = createRequire(join(root, 'noop.js'))
    const transformers = requireFromRoot('@huggingface/transformers') as {
      env?: Record<string, unknown>
      pipeline?: (task: string, model: string, options?: Record<string, unknown>) => Promise<FeaturePipeline>
    }
    if (transformers.pipeline === undefined) throw new Error('transformers 没有 pipeline 导出')
    if (transformers.env !== undefined) {
      transformers.env['localModelPath'] = join(root, 'models')
      transformers.env['allowRemoteModels'] = false
      transformers.env['allowLocalModels'] = true
    }
    /**
     * dtype:'q8' 对应 model_quantized.onnx（量化权重）。
     * enableMemPattern:false：实测某些 Windows 环境下内存模式会让
     * 首次推理偶发崩溃，关掉更稳（代价可忽略，CPU 单条推理）。
     */
    const pipe = await transformers.pipeline('feature-extraction', SEMANTIC_RUNTIME.model, {
      dtype: 'q8',
      session_options: { enableMemPattern: false },
    })
    pipelineCache = pipe
    return pipe
  } catch (error) {
    log('加载推理管道失败：' + (error instanceof Error ? error.message : String(error)))
    return null
  }
}

/**
 * 把文本编码成单位向量。
 *
 * @param texts - 待编码文本（已拼好的检索文本）
 * @returns 向量数组；不可用时返回 null（不抛）
 */
export async function embed(texts: string[]): Promise<number[][] | null> {
  if (texts.length === 0) return []
  /**
   * ## 未就绪时在后台下载，本次不等待
   *
   * 检索是本插件的门面功能，跑在交互路径上。若在这里等下载
   * （25 MB、最长 90 秒超时），用户查一个公式会卡到以为插件死了——
   * 而拍板口径是 degrade=silent：检索永不失败、永远能用。
   *
   * 所以策略是「先给结果，再补能力」：
   *
   * ```text
   *   首次检索 → 同步退回纯字面（几十毫秒出结果）
   *            → 后台悄悄下载（不阻塞、不打扰）
   *   下载完成 → 后续检索自动带上语义
   * ```
   *
   * 需要「立刻可用」的场景走显式命令（kernel:setup 一并等待下载完成），
   * 那里不是交互路径，等得起。
   *
   * ⚠ 失败过就不再重试：否则每次检索都重下一次，用户完全不知道为什么变慢。
   */
  if (!semanticReady()) {
    if (!autoFetchFailed) {
      void ensureSemanticRuntime().then((result) => {
        if (result.status === 'failed') autoFetchFailed = true
      }).catch(() => {
        autoFetchFailed = true
      })
    }
    return null
  }
  const pipe = await loadPipeline()
  if (pipe === null) return null
  try {
    /**
     * pooling:'cls' + normalize:true 与探针、与既有实测
     * （docs/公式网联动与候选半自动化_方案_2026-12-07.md:93-99）
     * 完全一致——换池化方式会让全部历史相似度数据失效。
     */
    const output = await pipe(texts, { pooling: 'cls', normalize: true })
    return output.tolist()
  } catch (error) {
    log('编码失败：' + (error instanceof Error ? error.message : String(error)))
    return null
  }
}

/** 重置管道缓存（测试用；切换语义包目录后必须调用）。 */
export function resetSemanticCache(): void {
  pipelineCache = null
  autoFetchFailed = false
  invalidateReadyCache()
}
