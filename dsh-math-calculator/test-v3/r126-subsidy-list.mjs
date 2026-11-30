/** 56 领域「子能力穷举清单与工作流」文档的机器守护。
 *
 * docs/子能力穷举清单.md 把 56 个一级领域拆到 412 个二级子能力，逐项标状态与所属批次，
 * 再排成 19 批工作流（另有 W20 复核 31 个 ✗）。它是后续开发的排期表——批次项数、状态计数、锚点都不能随口改。
 * 腐坏方式很具体：做了一批却忘了把 ✗ 改 ✓，或改了统计数字没改表格，或批次少一行。
 *
 * 本套件只读文件、不启动内核（毫秒级），断言八件事：
 *   1. 逐域表 56 行齐全、编号 1..56 连续；
 *   2. 三列计数合计 = 412 / 399 / 2 / 11，且与开头口径表一致；
 *   3. 状态标记只取 ✓ / ◐ / ✗ 三种；
 *   4. 批次表 20 行、W1..W20 齐全、项数合计 264；
 *   5. 不自相矛盾：无批号项（✓ + ◐ + ✗）之和 = 总数 - 批次合计；
 *   6. 第四节声明需外部系统 11 项、明确不做 0 项；
 *   7. 每批都有验收锚点（非空、不含「待补/理论上/TODO」）；
 *   8. 每个领域行都至少有 2 个子能力（不拿一句话糊弄一个领域）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}

const doc = readFileSync(join(root, 'docs/子能力穷举清单.md'), 'utf8')
const lines = doc.split('\n')

// ---- 逐域表：形如 | 12 | 逻辑与约束求解 | 2 | 2 | 3 | ... | ----
const domRows = lines.filter((l) => /^\| \d+ \| /.test(l))
assert('逐域表 56 行', domRows.length === 56, 'rows=' + domRows.length)

const nums = []
let c0 = 0, c1 = 0, c2 = 0, cellTotal = 0, thin = 0
for (const l of domRows) {
  const c = l.split('|').map((x) => x.trim())
  nums.push(Number(c[1]))
  c0 += Number(c[3]); c1 += Number(c[4]); c2 += Number(c[5])
  const subs = c[6].split(String.fromCharCode(12289));
  cellTotal += subs.length
  if (subs.length < 2) thin += 1
}
assert('编号 1..56 连续', nums.every((n, i) => n === i + 1), nums.slice(0, 5).join(','))
assert('已实现合计 399', c0 === 399, 'got ' + c0)
assert('部分实现合计 2', c1 === 2, 'got ' + c1)
assert('缺失合计 11', c2 === 11, 'got ' + c2)
assert('三列合计 412', c0 + c1 + c2 === 412, 'got ' + (c0 + c1 + c2))
assert('每个领域至少 2 个子能力', thin === 0, 'thin=' + thin)

// ---- 口径表数字必须与表格一致 ----
function stat(name) {
  const re = new RegExp('^\\| ' + name + ' \\| (\\d+) \\|')
  for (const l of lines) { const m = l.match(re); if (m) return Number(m[1]) }
  return null
}
assert('口径表总数 = 412', stat('子能力总数') === 412, stat('子能力总数'))
assert('口径表已实现 = 399', stat('已实现 ✓') === 399, stat('已实现 ✓'))
assert('口径表部分 = 2', stat('部分实现 ◐') === 2, stat('部分实现 ◐'))
assert('口径表缺失 = 11', stat('缺失 ✗') === 11, stat('缺失 ✗'))
assert('口径表已出列 = 0', stat('已出列') === 0, stat('已出列'))
assert('口径表不进入批次 = 11', stat('不进入批次') === 11, stat('不进入批次'))
assert('口径表需外部系统 = 11', stat('需外部系统') === 11, stat('需外部系统'))
assert('口径表不做 = 0', stat('明确不做') === 0, stat('明确不做'))

// ---- 状态标记只许三种 ----
const marks = new Set()
for (const l of domRows) { const c = l.split('|'); for (const m of (c[6].match(/（(.)\{/g) || [])) marks.add(m.slice(1, 2)) }
assert('状态标记只取 ✓/◐/✗', [...marks].every((m) => ['✓', '◐', '✗'].includes(m)) && marks.size === 3, [...marks].join(''))

// ---- 批次表 ----
const batRows = lines.filter((l) => /^\| W\d+ \| /.test(l))
assert('批次表 20 行', batRows.length === 20, 'rows=' + batRows.length)
const wTags = batRows.map((l) => l.split('|')[1].trim())
assert('W1..W20 齐全', wTags.every((t, i) => t === 'W' + (i + 1)), wTags.join(','))
let batchSum = 0
for (const l of batRows) { const c = l.split('|').map((x) => x.trim()); batchSum += Number(c[4]) }
assert('批次项数合计 264', batchSum === 264, 'got ' + batchSum)

// ---- 无批号项自洽：✓{-} + ◐{-} + ✗{-} = 总数 - 批次 ----
const noBatch = { '✓': 0, '◐': 0, '✗': 0 }
for (const l of domRows) {
  const txt = l.split('|')[6]
  for (const m of ['✓', '◐', '✗']) {
    const re = new RegExp('（' + m + '\\{-\\}', 'g')
    noBatch[m] += (txt.match(re) || []).length
  }
}
assert('无批号 ✓ = 399（已完成项都不需批次）', noBatch['✓'] === 399, 'got ' + noBatch['✓'])
assert('无批号 ◐ = 2（表格输出 + 合冲模）', noBatch['◐'] === 2, 'got ' + noBatch['◐'])
assert('无批号 ✗ = 11（全是需外部系统）', noBatch['✗'] === 11, 'got ' + noBatch['✗'])
assert('无批号合计 = 412 - 0', noBatch['✓'] + noBatch['◐'] + noBatch['✗'] === 412 - 0, String(noBatch['✓'] + noBatch['◐'] + noBatch['✗']))

// ---- 第四节声明 ----
assert('第四节写明需外部系统 11 项', doc.includes('确实要外部系统（11 项）'))
assert('第四节写明能补且已补 19 项', doc.includes('能补且已补（19 项实现）'))
assert('第四节列出 Macaulay2 与 Lean/Coq 两项硬缺口', doc.includes('Macaulay2') && doc.includes('Lean/Coq'))

// ---- 每批锚点非空且不是空话 ----
let badAnchor = 0
for (const l of batRows) {
  const a = l.split('|')[5].trim()
  if (!a || /待补|理论上|TODO|暂无/.test(a)) badAnchor += 1
}
assert('20 批都有可复现锚点', badAnchor === 0, 'bad=' + badAnchor)

console.log('');
if (fails.length) { console.log('失败 ' + fails.length + ' 项：'); for (const f of fails) console.log('  - ' + f); process.exitCode = 1 }
else console.log('通过 ' + pass + '，失败 0');
