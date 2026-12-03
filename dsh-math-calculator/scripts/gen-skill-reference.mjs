#!/usr/bin/env node
/**
 * 生成技能目录 reference 索引表（operations / help 节 / 公式分类）。
 *
 * 为什么生成而不手抄：SKILL.md 有 15000 字符硬上限（test-v3/skill-sync.mjs 断言），
 * 能力索引放 reference/ 不占额度；手抄必漂移，生成物可重跑且幂等。
 *
 * 安全约束（来自 skill-sync 的内容扫描）：reference 会被扫，index 里不许出现
 * 带反引号的 snake_case 标识符——公式 id（如 class_income_share）会被误判成
 * 不存在的 operation。故公式只按分类（含斜杠）统计、不列 id；help key 不加反引号。
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.DSH_MATH_CALC_LOG = 'off'
const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const refDir = join(root, 'skills', 'world-deduction', 'reference')
mkdirSync(refDir, { recursive: true })

const home = join(root, '.scratch', 'tmp', 'genref-' + process.pid)
mkdirSync(home, { recursive: true })
process.env.DSH_MATH_CALC_HOME = home

const { mathExecuteTool } = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
const ops = [...mathExecuteTool.parameters.properties.operation.enum].sort()
const formulas = JSON.parse(readFileSync(join(root, 'src', 'data', 'formulas.json'), 'utf8'))
const help = JSON.parse(readFileSync(join(root, 'src', 'data', 'help.json'), 'utf8'))

const clean = (s) => String(s == null ? '' : s).replace(/`/g, '').replace(/\s+/g, ' ').trim()

const opLines = ['# operation 索引（自动生成，勿手改）', '', '> 由 npm run gen:skill-ref 从 lib 的 operation enum 生成，共 ' + ops.length + ' 个。', '', '| operation |', '|---|']
for (const op of ops) opLines.push('| `' + op + '` |')
writeFileSync(join(refDir, 'operations.md'), opLines.join('\n') + '\n', 'utf8')

const helpLines = ['# help 节索引（自动生成，勿手改）', '', '> 共 ' + help.length + ' 节。key 供 helpTopic 用，摘要供检索。', '', '| key | 标题 | 摘要 |', '|---|---|---|']
for (const t of help) helpLines.push('| ' + clean(t.key) + ' | ' + clean(t.title) + ' | ' + clean(t.summary) + ' |')
writeFileSync(join(refDir, 'help-index.md'), helpLines.join('\n') + '\n', 'utf8')

const catMap = new Map()
for (const f of formulas) catMap.set(f.cat, (catMap.get(f.cat) || 0) + 1)
const cats = [...catMap.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
const fLines = ['# 公式库分类索引（自动生成，勿手改）', '', '> 共 ' + formulas.length + ' 条公式，' + cats.length + ' 个分类。按分类查公式用 operation formula / help。', '', '| 分类 | 条数 |', '|---|---|']
for (const [cat, n] of cats) fLines.push('| ' + clean(cat) + ' | ' + n + ' |')
writeFileSync(join(refDir, 'formulas-index.md'), fLines.join('\n') + '\n', 'utf8')

rmSync(home, { recursive: true, force: true })
console.log('gen:skill-ref 完成：operations ' + ops.length + ' / help ' + help.length + ' / formulas ' + formulas.length + '（' + cats.length + ' 分类）')
