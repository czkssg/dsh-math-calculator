#!/usr/bin/env node
/**
 * 计数一致性检查：以运行时 operation enum 与 src/data 下的 JSON 为真源。
 *
 * 用法：
 *   node scripts/sync-counts.mjs          打印真源计数
 *   node scripts/sync-counts.mjs --check  校验文档、索引与派生快照的计数
 *   node scripts/sync-counts.mjs --json   以 JSON 输出
 *   --root=<dir>  指定数据根（测试用临时副本）
 *   --lib=<file>  指定 lib/tool.js（默认 <root>/lib/tool.js）
 *
 * 只读数、不改文件；不一致时 --check 退出码为 1。
 *
 * @module dsh-math-calculator/scripts/sync-counts
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 取 --name=value 形式的参数。 */
function arg(name, fallback) {
  const hit = process.argv.find((item) => item.startsWith('--' + name + '='))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

const defaultRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const root = resolve(arg('root', defaultRoot))
const libPath = resolve(arg('lib', join(root, 'lib', 'tool.js')))
const checkMode = process.argv.includes('--check')
const jsonMode = process.argv.includes('--json')

/** 读取 JSON 文件；失败时抛出带路径的明确错误。 */
function readJson(relative) {
  const path = join(root, relative)
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** 读取运行时 operation enum。 */
async function countOperations() {
  if (!existsSync(libPath)) return null
  const mod = await import(pathToFileURL(libPath).href)
  const tool = mod.mathExecuteTool ?? (mod.default && mod.default.mathExecuteTool)
  const enumValues = tool?.parameters?.properties?.operation?.enum
  return Array.isArray(enumValues) ? enumValues.length : null
}

/** 收集真源计数。 */
async function collectTruth() {
  const formulas = readJson('src/data/formulas.json')
  const help = readJson('src/data/help.json')
  const chainsDoc = readJson('src/data/model-chains.json')
  const systemsDoc = readJson('src/data/systems.json')
  const chains = Array.isArray(chainsDoc) ? chainsDoc : (Array.isArray(chainsDoc.chains) ? chainsDoc.chains : [])
  const systems = Array.isArray(systemsDoc) ? systemsDoc : (Array.isArray(systemsDoc.systems) ? systemsDoc.systems : [])
  return {
    operation: await countOperations(),
    help: Array.isArray(help) ? help.length : 0,
    formulas: Array.isArray(formulas) ? formulas.length : 0,
    mainFormulas: Array.isArray(formulas) ? formulas.filter((item) => item && item.aliasOf === undefined).length : 0,
    aliases: Array.isArray(formulas) ? formulas.filter((item) => item && item.aliasOf !== undefined).length : 0,
    chains: chains.length,
    systems: systems.length,
  }
}

/** 读取文本文件（不存在返回 null）。 */
function readText(relative) {
  const path = join(root, relative)
  if (!existsSync(path)) return null
  return readFileSync(path, 'utf8')
}

/** 断言一条计数。 */
function expect(label, actual, expected) {
  const normalized = actual === null || actual === undefined ? null : String(actual)
  const target = expected === null || expected === undefined ? null : String(expected)
  return { label, ok: normalized !== null && normalized === target, actual: String(actual), expected: String(expected) }
}

/** 运行全部一致性检查。 */
function runChecks(truth) {
  const checks = []
  const opsRef = readText('skills/world-deduction/reference/operations.md')
  const helpRef = readText('skills/world-deduction/reference/help-index.md')
  const formRef = readText('skills/world-deduction/reference/formulas-index.md')
  checks.push(expect('reference/operations.md 的 operation 数', opsRef === null ? null : (opsRef.match(/共\s*(\d+)\s*个/) || [])[1], truth.operation))
  checks.push(expect('reference/help-index.md 的 help 节数', helpRef === null ? null : (helpRef.match(/共\s*(\d+)\s*节/) || [])[1], truth.help))
  checks.push(expect('reference/formulas-index.md 的公式数', formRef === null ? null : (formRef.match(/共\s*(\d+)\s*条公式/) || [])[1], truth.formulas))

  const webPath = join(root, 'src/data/formula-web.json')
  if (existsSync(webPath)) {
    const web = JSON.parse(readFileSync(webPath, 'utf8'))
    const meta = web.meta || {}
    checks.push(expect('formula-web meta.formulas（总条数）', meta.formulas, truth.formulas))
    checks.push(expect('formula-web meta.mainFormulas（主公式）', meta.mainFormulas, truth.mainFormulas))
    checks.push(expect('formula-web meta.aliasCount', meta.aliasCount, truth.aliases))
    checks.push(expect('formula-web meta.chainCount', meta.chainCount, truth.systems))
  } else {
    checks.push({ label: 'formula-web.json 存在', ok: false, actual: '缺失', expected: '存在' })
  }

  const readme = readText('README.md')
  const readmeHit = readme === null ? null : readme.match(/当前\s*\*{0,2}(\d+)\*{0,2}\s*个 operation\s*\/\s*\*{0,2}(\d+)\*{0,2}\s*个 help 节[\s\S]*?\*{0,2}(\d+)\*{0,2}\s*条公式/)
  checks.push(expect('README 声明的 operation 数', readmeHit && readmeHit[1], truth.operation))
  checks.push(expect('README 声明的 help 节数', readmeHit && readmeHit[2], truth.help))
  checks.push(expect('README 声明的公式数', readmeHit && readmeHit[3], truth.formulas))

  const staleDocs = [
    'docs/公式扩展工作计划_2026-12-08.md',
    'docs/公式网联动与候选半自动化_方案_2026-12-07.md',
  ]
  for (const doc of staleDocs) {
    const text = readText(doc)
    const hit = text === null ? null : text.match(/operation\s+(\d+)\s*·\s*help\s+(\d+)\s*节\s*·\s*formulas\s+(\d+)\s*条\s*·\s*chains\s+(\d+)\s*条/)
    checks.push(expect(doc + ' 的当前计数校正行 operation', hit && hit[1], truth.operation))
    checks.push(expect(doc + ' 的当前计数校正行 help', hit && hit[2], truth.help))
    checks.push(expect(doc + ' 的当前计数校正行 formulas', hit && hit[3], truth.formulas))
    checks.push(expect(doc + ' 的当前计数校正行 chains', hit && hit[4], truth.chains))
  }
  return checks
}

const truth = await collectTruth()
const failures = truth.operation === null ? [{ label: '运行时 operation enum', ok: false, actual: '无法读取（先 npm run build 或检查 --lib）', expected: '数组' }] : []
if (checkMode) failures.push(...runChecks(truth).filter((item) => !item.ok))

if (jsonMode) {
  console.log(JSON.stringify({ truth, checkMode, ok: failures.length === 0, failures }, null, 2))
} else if (failures.length > 0) {
  console.log('✗ 计数检查失败：')
  for (const item of failures) {
    console.log('  - ' + item.label + '：期望 ' + item.expected + '，实际 ' + item.actual)
  }
} else if (checkMode) {
  console.log('✓ 计数一致：operation ' + truth.operation + ' | help ' + truth.help + ' | formulas ' + truth.formulas
    + '（主公式 ' + truth.mainFormulas + ' + 别名 ' + truth.aliases + '）| chains ' + truth.chains + ' | systems ' + truth.systems)
} else {
  console.log(JSON.stringify(truth, null, 2))
}

process.exit(failures.length === 0 ? 0 : 1)
