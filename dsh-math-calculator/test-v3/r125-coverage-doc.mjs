/** 56 领域覆盖落账文档的机器守护。
 *
 * 为什么要这一套：docs/56领域覆盖落账.md 是一张承诺表——它宣称 56 个领域各覆盖到哪一档、
 * 靠哪个内核能力。这类文档最容易腐坏的方式是：内核加了能力、删了能力、改了名，文档没跟上，
 * 于是「表上写着能算」而实际调不通，或者「明明有实现」却没人知道。人肉核对不可靠，做成断言。
 *
 * 2026-11-30 起档位改为四档（完整/基本/薄弱/未覆盖），按「方案附录 B 关键能力列」的项级实现度判，
 * 不再按「有没有一个能跑的入口」判。详见 docs/覆盖水分审计.md。
 *
 * 本套件只读文件、不启动内核（毫秒级），断言七件事：
 *   1. 表在标记区内、56 行齐全、编号 1..56 连续；
 *   2. 每行 8 列、覆盖值只取四档；
 *   3. 四档计数为 10/31/11/4，且与开头口径表写的数字一致；
 *   4. 实现度百分比与档位自洽（完整 >=80、基本 50-79、薄弱 1-49、未覆盖 0）；
 *   5. 表里出现的每个内核能力名都真实存在于 CAPABILITIES（不编造）；
 *   6. 每个内核能力至少被一个领域认领（不遗漏）；
 *   7. 锚点列不写「待补/理论上」这类空话。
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
const TIERS = new Set(['完整', '基本', '薄弱', '未覆盖'])
const parsed = rows.map((l) => {
  const c = l.split('|').map((s) => s.trim())
  return { num: Number(c[1]), domain: c[2], caps: c[3], tier: c[5], pct: c[6], anchor: c[7] }
})
assert('每行领域/能力/档位/实现度/锚点五列都非空', parsed.every((r) => r.domain && r.caps && r.tier && r.pct && r.anchor))
assert('覆盖值只取四档', parsed.every((r) => TIERS.has(r.tier)), parsed.filter((r) => !TIERS.has(r.tier)).map((r) => r.num + ':' + r.tier).join(', '))

// ---- 3) 四档计数 ----
const tally = { full: 0, good: 0, weak: 0, none: 0 }
for (const r of parsed) {
  if (r.tier === '完整') tally.full += 1
  else if (r.tier === '基本') tally.good += 1
  else if (r.tier === '薄弱') tally.weak += 1
  else tally.none += 1
}
assert('完整 10 个（改档位时同步改这里）', tally.full === 10, 'got ' + tally.full)
assert('基本 31 个（改档位时同步改这里）', tally.good === 31, 'got ' + tally.good)
assert('薄弱 11 个（改档位时同步改这里）', tally.weak === 11, 'got ' + tally.weak)
assert('未覆盖 4 个（改档位时同步改这里）', tally.none === 4, 'got ' + tally.none)
assert('四档合计 56', tally.full + tally.good + tally.weak + tally.none === 56)

// 开头口径表用 **完整** / **基本** / **薄弱** / **未覆盖** 四行声明数量，必须与表格一致
function statRow(label) {
  for (const l of doc.split('\n')) {
    if (!l.startsWith('|') || !l.includes('**' + label + '**')) continue
    const c = l.split('|').map((s) => s.trim())
    const n = Number(c[c.length - 2])
    return n
  }
  return NaN
}
for (const pair of [['完整', tally.full], ['基本', tally.good], ['薄弱', tally.weak], ['未覆盖', tally.none]]) {
  const got = statRow(pair[0])
  assert('开头口径表的数量与表格一致：' + pair[0] + ' = ' + pair[1], got === pair[1], 'doc=' + got)
}

// ---- 4) 实现度与档位自洽 ----
function tierOf(p) { return p >= 80 ? '完整' : p >= 50 ? '基本' : p > 0 ? '薄弱' : '未覆盖' }
const badPct = parsed.filter((r) => {
  const m = /^([0-9]+)%$/.exec(r.pct)
  return !m || tierOf(Number(m[1])) !== r.tier
})
assert('实现度百分比与档位自洽', badPct.length === 0, badPct.map((r) => r.num + ':' + r.tier + '/' + r.pct).join(', '))

// ---- 5) 能力名不编造：表里每个反引号包的名字都要在 CAPABILITIES 里 ----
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

// ---- 6) 能力不遗漏 ----
const unowned = [...caps].filter((n) => !mentioned.has(n))
assert('每个内核能力都被至少一个领域认领', unowned.length === 0, unowned.join(', '))

// ---- 7) 锚点列不许写空话 ----
const vague = parsed.filter((r) => /待补|TODO|理论上|暂无/.test(r.anchor))
assert('锚点列没有待补/理论上这类空话', vague.length === 0, vague.map((r) => r.num).join(', '))

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  · ' + f); process.exitCode = 1 }
process.exit(fails.length > 0 ? 1 : 0)
