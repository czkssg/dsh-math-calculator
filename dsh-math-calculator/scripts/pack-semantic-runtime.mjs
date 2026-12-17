#!/usr/bin/env node
/**
 * 打包运行期语义 runtime（仅 Windows x64）。
 *
 * 产物：.scratch/dist/semantic-runtime-win-x64-<version>.tar.gz + manifest.json
 * 归档顶层为 `models/` 与 `node_modules/`；解压到 semanticRoot() 后
 * models/<model>/<5 个模型文件> 与 node_modules/@huggingface/transformers/package.json 即可用。
 *
 * 用法：node scripts/pack-semantic-runtime.mjs [--version=1.0.0] [--src=…] [--out=…]
 *
 * 只打包、不上传。上传 GitHub Release（semantic-runtime-v<version>）另行手动执行；
 * 回填 src/features/semantic/manifest.ts 的 size/sha256 后清单才算可用。
 *
 * @module dsh-math-calculator/scripts/pack-semantic-runtime
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

/** 取 --name=value 形式的参数。 */
function arg(name, fallback) {
  const hit = process.argv.find((item) => item.startsWith('--' + name + '='))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

const VERSION = arg('version', '1.0.0')
const PLATFORM = 'win-x64'
const MODEL = 'bge-small-zh-v1.5'
const DIMS = 512
const src = arg('src', join(root, '.tmp-formulas', 'minpkg2'))
const out = arg('out', join(root, '.scratch', 'dist'))

const modelFiles = {
  configJson: 'config.json',
  weights: 'onnx/model_quantized.onnx',
  tokenizer: 'tokenizer.json',
  tokenizerConfig: 'tokenizer_config.json',
  specialTokens: 'special_tokens_map.json',
}

const modelDir = join(src, 'models', MODEL)
const missing = []
for (const relative of Object.values(modelFiles)) {
  const path = join(modelDir, relative)
  if (!existsSync(path) || statSync(path).size === 0) missing.push(relative)
}
if (missing.length > 0) {
  console.error('[pack] 模型目录缺少或空文件：' + missing.join('、') + '（' + modelDir + '）')
  process.exit(1)
}
for (const required of [
  join(src, 'node_modules', '@huggingface', 'transformers', 'package.json'),
  join(src, 'node_modules', 'onnxruntime-node', 'package.json'),
]) {
  if (!existsSync(required)) {
    console.error('[pack] 源目录缺少运行期依赖：' + required)
    process.exit(1)
  }
}
mkdirSync(out, { recursive: true })

const archiveName = 'semantic-runtime-' + PLATFORM + '-' + VERSION + '.tar.gz'
const archivePath = join(out, archiveName)

console.error('[pack] 打包 ' + src + '（models + node_modules）-> ' + archivePath)
const tar = spawnSync('tar', ['-czf', archivePath, '-C', src, 'models', 'node_modules'], { stdio: 'inherit' })
if (tar.error !== undefined) {
  console.error('[pack] 无法启动 tar：' + tar.error.message)
  process.exit(1)
}
if (tar.status !== 0) {
  console.error('[pack] tar 退出码 ' + String(tar.status))
  process.exit(1)
}

const size = statSync(archivePath).size
const sha256 = await new Promise((resolve, reject) => {
  const hash = createHash('sha256')
  createReadStream(archivePath)
    .on('data', (chunk) => hash.update(chunk))
    .on('end', () => resolve(hash.digest('hex')))
    .on('error', reject)
})

const urlBase = 'https://github.com/czkssg/dsh-math-calculator/releases/download/semantic-runtime-v' + VERSION
const manifest = {
  version: VERSION,
  platform: PLATFORM,
  model: MODEL,
  dims: DIMS,
  archive: archiveName,
  size,
  sha256,
  urls: [urlBase + '/' + archiveName, 'https://ghproxy.net/' + urlBase + '/' + archiveName],
  modelFiles,
}
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(JSON.stringify(manifest, null, 2))
