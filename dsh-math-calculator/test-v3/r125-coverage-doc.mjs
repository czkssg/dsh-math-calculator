/** 56 领域覆盖落账文档的机器守护。
 *
 * 为什么要这一套：docs/56领域覆盖落账.md 是一张承诺表——它宣称 56 个领域各覆盖到哪一档、
 * 靠哪个内核能力。这类文档最容易腐坏的方式是：内核加了能力、删了能力、改了名，文档没跟上，
 * 于是「表上写着能算」而实际调不通，或者「明明有实现」却没人知道。人肉核对不可靠，做成断言。
 *
 * 本套件只读文件、不启动内核（毫秒级），断言六件事：
 *   1. 表在标记区内、56 行齐全、编号 1..56 连续；
 *   2. 每行 7 列、覆盖值只取三档；
 *   3. 三档计数为 9/45/2，且与开头口径表写的数字一致；
 *   4. 表里出现的每个内核能力名都真实存在于 CAPABILITIES（不编造）；
 *   5. 每个内核能力至少被一个领域认领（不遗漏）；
 *   6. 锚点列不写「待补/理论上」这类空话。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const BT = String.fromCharCode(96) // 反引号

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}

const doc = readFileSync(join(root, 'docs/56领域覆盖落账.md'), 'utf8')
const pySrc = readFileSync(join(root, 'kernel/localmath_kernel.py'), 'utf8')

// ---- 内核能力真值表：CAPABILITIES 的键都写在 4 空格缩进、以 双引号+冒号+空格+左花括号 结尾 ----
const caps = new Set()
for (const line of pySrc.split('\n')) {
  if (!line.startsWith('    "')) continue
  const cut = line.indexOf('": {')
  if (cut > 5) caps.add(line.slice(5, cut))
}
assert('内核能力清单可解析且不少于 50 项', caps.size >= 50, 'size=' + caps.size)

// ---- 表格切片 ----
const START = '<!-- coverage-table:start -->'
const END = '<!-- coverage-table:end -->'
const i0 = doc.indexOf(START)
const i1 = doc.indexOf(END)
assert('文档含覆盖表标记区', i0 >= 0 && i1 > i0)
const table = i0 >= 0 && i1 > i0 ? doc.slice(i0 + START.length, i1) : ''
const rows = []
for (const l of table.split('\n')) {
  if (!l.startsWith('|')) continue
  const first = l.split('|')[1].trim()
  if (/^[0-9]+$/.test(first)) rows.push(l)
}

// ---- 1) 行数与编号 ----
assert('覆盖表恰好 56 行', rows.length === 56, 'rows=' + rows.length)
const nums = rows.map((l) => Number(l.split('|')[1].trim()))
assert('编号 1..56 连续无重复', nums.length === 56 && nums.every((n, i) => n === i + 1), nums.join(','))

// ---- 2) 列结构与覆盖档位 ----
const TIERS = new Set(['完整', '部分', '未覆盖'])
const parsed = rows.map((l) => {
  const c = l.split('|').map((s) => s.trim())
  return { num: Number(c[1]), domain: c[2], caps: c[3], tier: c[5], anchor: c[6] }
})
assert('每行领域/能力/档位/锚点四列都非空', parsed.every((r) => r.domain && r.caps && r.tier && r.anchor))
assert('覆盖值只取三档', parsed.every((r) => TIERS.has(r.tier)), parsed.filter((r) => !TIERS.has(r.tier)).map((r) => r.num + ':' + r.tier).join(', '))

// ---- 3) 三档计数 ----
const tally = { full: 0, part: 0, none: 0 }
for (const r of parsed) { if (r.tier === '完整') tally.full += 1; else if (r.tier === '部分') tally.part += 1; else tally.none += 1 }
assert('完整 11 个（改档位时同步改这里）', tally.full === 11, 'got ' + tally.full)
assert('部分 43 个（改档位时同步改这里）', tally.part === 43, 'got ' + tally.part)
assert('未覆盖 2 个', tally.none === 2, 'got ' + tally.none)
assert('三档合计 56', tally.full + tally.part + tally.none === 56)

// 开头口径表用 **完整** / **部分** / **未覆盖** 三行声明数量，必须与表格一致
function statRow(label) {
  for (const l of doc.split('\n')) {
    if (!l.startsWith('|') || !l.includes('**' + label + '**')) continue
    const c = l.split('|').map((s) => s.trim())
    const n = Number(c[c.length - 2])
    return n
  }
  return NaN
}
for (const pair of [['完整', tally.full], ['部分', tally.part], ['未覆盖', tally.none]]) {
  const got = statRow(pair[0])
  assert('开头口径表的数量与表格一致：' + pair[0] + ' = ' + pair[1], got === pair[1], 'doc=' + got)
}

// ---- 4) 能力名不编造：表里每个反引号包的名字都要在 CAPABILITIES 里 ----
const mentioned = new Set()
for (const r of parsed) {
  const parts = r.caps.split(BT)
  for (let i = 1; i < parts.length; i += 2) {
    const name = parts[i].trim()
    if (/^[a-z_0-9]+$/.test(name)) mentioned.add(name)
  }
}
assert('覆盖表提到过内核能力', mentioned.size > 0)
const ghost = [...mentioned].filter((n) => !caps.has(n))
assert('表里提到的每个内核能力都真实存在', ghost.length === 0, ghost.join(', '))

// ---- 5) 能力不遗漏 ----
const unowned = [...caps].filter((n) => !mentioned.has(n))
assert('每个内核能力都被至少一个领域认领', unowned.length === 0, unowned.join(', '))

// ---- 6) 锚点列不许写空话 ----
const vague = parsed.filter((r) => /待补|TODO|理论上|暂无/.test(r.anchor))
assert('锚点列没有待补/理论上这类空话', vague.length === 0, vague.map((r) => r.num).join(', '))

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  · ' + f); process.exitCode = 1 }
process.exit(fails.length > 0 ? 1 : 0)
