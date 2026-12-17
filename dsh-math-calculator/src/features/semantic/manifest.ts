/**
 * 语义包清单：版本、完整性校验与下载源。
 *
 * ## 与 kernel runtime 清单同构，但有一处关键差异
 *
 * 内核清单（`features/kernel/runtime-manifest.ts`）只需描述「一个 tar.gz」；
 * 语义包还要描述**模型文件表**——因为一个 tar.gz 里同时装着
 * node_modules（推理引擎）与 models（权重），两者缺一不可，
 * 而校验只能对压缩包整体做一次 sha256，无法分辨「包对了但模型被截断」。
 * 所以解包后额外按 `modelFiles` 逐个比对字节数，缺一个就判失败。
 *
 * ## ⚠ sha256 / size 必须与 Release 上的实际 asset 一致
 *
 * 与内核清单同样由 `scripts/pack-semantic-runtime.mjs` 打包后回填，
 * 不符时下载器会拒绝安装（这是有意的，宁可失败也不装半个包）。
 *
 * @module dsh-math-calculator/features/semantic/manifest
 */

/** 模型目录里必须存在的文件（相对 `models/<model>/`，值为字节数）。 */
export interface SemanticModelFiles {
  /** 模型配置文件 */
  configJson: string
  /** ONNX 权重（量化版；注意文件名是 model_quantized.onnx，不是 model_q8.onnx） */
  weights: string
  /** 分词器主表 */
  tokenizer: string
  /** 分词器配置 */
  tokenizerConfig: string
  /** 特殊 token 映射 */
  specialTokens: string
}

/** 语义包清单。 */
export interface SemanticManifest {
  /** 语义包版本（与 Release tag semantic-runtime-v<version> 对应） */
  version: string
  /** 目标平台标签（Windows x64），与运行时 platform 对照 */
  platform: string
  /** 模型名（同时是 `models/` 下的目录名） */
  model: string
  /** 向量维度（与 model 绑定，写进向量文件头做校验） */
  dims: number
  /** 归档文件名 */
  archive: string
  /** 归档字节数（下载后必须完全相等） */
  size: number
  /** 归档 sha256（十六进制） */
  sha256: string
  /** 下载源（按顺序尝试，前面的失败自动换下一个） */
  urls: string[]
  /**
   * 解包后的模型文件（相对 `models/<model>/`，值为字节数）。
   *
   * ⚠ 这是**第二道校验**：压缩包 sha256 只证明「包完整」，
   * 证明不了「模型权重在包里的字节数对」。实测踩过内核那边
   * 同类问题（打包清单漏 networkx 而自检报齐全），所以这里显式列出。
   */
  modelFiles: SemanticModelFiles
}

/**
 * 当前语义包清单。
 *
 * ## ★ 为什么 size / sha256 是 0 与空串
 *
 * 这两个值必须由真实打包产物回填——**不能预先编造**。
 * 打包脚本 `scripts/pack-semantic-runtime.mjs` 产出归档后打印出
 * 实际的 size 与 sha256，人工回填到这里。
 *
 * 在回填之前，`ensureSemanticRuntime()` 会识别「占位值」并直接返回
 * `failed`（附一句「清单未回填」），而不是拿 0 去比对导致下载后
 * 报「大小不符」这种误导性错误。
 */
export const SEMANTIC_RUNTIME: SemanticManifest = {
  version: '1.0.0',
  platform: 'win-x64',
  model: 'bge-small-zh-v1.5',
  dims: 512,
  archive: 'semantic-runtime-win-x64-1.0.0.tar.gz',
  size: 26294506,
  sha256: 'ea04148d7c9d22ce9d224a5a487d9f34e1cc4a7ed5a473fbec15deecd8c865aa',
  urls: [
    'https://github.com/czkssg/dsh-math-calculator/releases/download/semantic-runtime-v1.0.0/semantic-runtime-win-x64-1.0.0.tar.gz',
    'https://ghproxy.net/https://github.com/czkssg/dsh-math-calculator/releases/download/semantic-runtime-v1.0.0/semantic-runtime-win-x64-1.0.0.tar.gz',
  ],
  modelFiles: {
    configJson: 'config.json',
    weights: 'onnx/model_quantized.onnx',
    tokenizer: 'tokenizer.json',
    tokenizerConfig: 'tokenizer_config.json',
    specialTokens: 'special_tokens_map.json',
  },
}

/**
 * 清单是否已回填真实校验值。
 *
 * @returns 已回填返回 true；仍是占位值时返回 false
 */
export function manifestIsFilled(): boolean {
  return SEMANTIC_RUNTIME.size > 0 && SEMANTIC_RUNTIME.sha256.length === 64
}
