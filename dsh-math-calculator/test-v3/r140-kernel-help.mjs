// r140：内核能力查询（help）与技能瘦身守护
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.DSH_MATH_CALC_LOG = 'off'
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-help-'))
const { mathExecuteTool } = await import('../lib/tool.js')

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; return }
  fails.push(name + (detail ? ' :: ' + detail : ''))
}
function val(r, key) { return r && r.value ? r.value[key] : undefined }
const capsOf = (r) => val(r, 'capabilities') || {}
const namesOf = (r) => Object.keys(capsOf(r))

const all = await mathExecuteTool.execute({ operation: 'kernel', capability: 'capabilities' })
assert('全量 ok', all.ok === true, String(all.ok))
assert('全量 72 项', namesOf(all).length === 72, String(namesOf(all).length))
assert('total=72', val(all, 'total') === 72, String(val(all, 'total')))
assert('全量文本带数字', String(all.result || '').includes('72'), String(all.result || '').slice(0, 60))

const queue = await mathExecuteTool.execute({ operation: 'kernel', capability: 'capabilities', query: 'queue' })
assert('queue 命中 1 项', namesOf(queue).length === 1 && namesOf(queue)[0] === 'queue', namesOf(queue).join(','))
const queueParams = (capsOf(queue)['queue'] || {}).params || {}
assert('queue 带参数清单', Object.keys(queueParams).length > 0, String(Object.keys(queueParams).length))
assert('queue 文本标命中数', String(queue.result || '').includes('1/72'), String(queue.result || '').slice(0, 60))

const zh = await mathExecuteTool.execute({ operation: 'kernel', capability: 'capabilities', query: '排队' })
assert('中文排队命中 queue', namesOf(zh).includes('queue'), namesOf(zh).join(','))
assert('中文展开记录 expanded', Array.isArray(val(zh, 'expanded')) && val(zh, 'expanded').includes('queue'), String(val(zh, 'expanded')))
const zhProof = await mathExecuteTool.execute({ operation: 'kernel', capability: 'capabilities', query: '证明' })
assert('中文证明命中 prover', namesOf(zhProof).includes('prover'), namesOf(zhProof).join(','))
assert('中文证明命中 3 项', namesOf(zhProof).length === 3, namesOf(zhProof).join(','))

const none = await mathExecuteTool.execute({ operation: 'kernel', capability: 'capabilities', query: '考古学' })
assert('无匹配 0 项', namesOf(none).length === 0, String(namesOf(none).length))
assert('无匹配给提示', String(none.result || '').includes('换个关键词'), String(none.result || '').slice(0, 80))

const bad = await mathExecuteTool.execute({ operation: 'kernel', capability: 'no_such_capability_xyz' })
assert('未知能力报错', bad.ok === false, String(bad.ok))
assert('未知能力错误类型', String(bad.error && bad.error.type) === 'unknown_subcommand', String(bad.error && bad.error.type))

const health = await mathExecuteTool.execute({ operation: 'kernel', capability: 'health' })
assert('health ok', health.ok === true, String(health.ok))

const refPath = fileURLToPath(new URL('../skills/world-deduction/reference/kernel-capabilities.md', import.meta.url))
const ref = readFileSync(refPath, 'utf8')
assert('reference 精简', ref.length < 4000, String(ref.length))
assert('reference 无参数表头', !ref.includes('| 能力 | 参数 |'), 'still has table header')
assert('reference 教怎么查', ref.includes('capabilities') && ref.includes('query'), 'missing help hint')
assert('reference 列关键能力名', ['integrate', 'queue', 'prover', 'survival', 'homology', 'numethods'].every((n) => ref.includes(n)), 'missing names')
const skillPath = fileURLToPath(new URL('../skills/world-deduction/SKILL.md', import.meta.url))
const skill = readFileSync(skillPath, 'utf8')
assert('SKILL 讲 help', skill.includes('capabilities') && skill.includes('query'), 'missing help')
assert('SKILL 仍 < 15000', skill.length < 15000, String(skill.length))

console.log('通过 ' + pass + '，失败 ' + fails.length)
for (const f of fails) console.log('  FAIL ' + f)
process.exit(fails.length ? 1 : 0)