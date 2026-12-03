#!/usr/bin/env node
/**
 * 打包内置 Python 内核 runtime（仅 Windows x64）。
 *
 * 产物：.scratch/dist/localmath-kernel-win-x64-<version>.tar.gz + manifest.json
 * 顶层目录为 `py/`，解压后 <runtime>/py/python.exe 即可执行。
 *
 * 用法：node scripts/pack-kernel-runtime.mjs [--version=1.0.0] [--src=…] [--out=…]
 *
 * 只打包、不上传。上传 GitHub Release（kernel-runtime-v<version>）另行手动执行，
 * 见 docs/内核自动下载设计.md。
 *
 * @module dsh-math-calculator/scripts/pack-kernel-runtime
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

/** 取 --name=value 形式的参数。 */
function arg(name, fallback) {
  const hit = process.argv.find((item) => item.startsWith('--' + name + '='))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

const VERSION = arg('version', '1.0.0')
const PLATFORM = 'win-x64'
const src = arg('src', join(root, '.scratch', 'embed-test', 'py'))
const out = arg('out', join(root, '.scratch', 'dist'))

if (!existsSync(join(src, 'python.exe'))) {
  console.error('[pack] 源目录缺少 python.exe：' + src)
  process.exit(1)
}
mkdirSync(out, { recursive: true })

const archiveName = 'localmath-kernel-' + PLATFORM + '-' + VERSION + '.tar.gz'
const archivePath = join(out, archiveName)

console.error('[pack] 打包 ' + src + ' -> ' + archivePath)
const tar = spawnSync('tar', ['-czf', archivePath, '-C', dirname(src), basename(src)], { stdio: 'inherit' })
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

const urlBase = 'https://github.com/czkssg/dsh-math-calculator/releases/download/kernel-runtime-v' + VERSION
const manifest = {
  version: VERSION,
  platform: PLATFORM,
  python: '3.12.10',
  packages: { sympy: '1.14.0', numpy: '2.5.5', scipy: '1.18.1', networkx: '3.7' },
  archive: archiveName,
  size,
  sha256,
  urls: [urlBase + '/' + archiveName, 'https://ghproxy.net/' + urlBase + '/' + archiveName],
}
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(JSON.stringify(manifest, null, 2))
