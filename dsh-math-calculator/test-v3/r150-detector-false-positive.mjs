/** r150：检测器误伤守护（2026-11-30 另一会话报告「几乎每条带日期的消息都提醒」）。
 *
 * 误伤根因：「完整算式」模式是 `数字 运算符 数字`，分不开减号与连字符 ——
 *   `2026-11-30` → 命中 `2026-11`
 *   `11/30`      → 命中 `11/30`
 *   `138-0013-8000` → 命中 `138-0013`
 * 这些片段一命中就拿 0.65，再加数字密度必然越阈，而且被原样列进提醒正文的「检测到的算式片段」。
 *
 * 本测试把误伤逐类钉死（日期/时刻/电话/编号/ISBN/路径/范围/纯陈述带单位），
 * 同时成对断言真需求仍被识别 —— 只测「该拒绝的拒绝了」会掩盖「该放行的也拒了」。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r150-'))

const here = dirname(fileURLToPath(import.meta.url))
const load = (rel) => import(pathToFileURL(join(here, '..', 'lib', rel)).href)
const { detectMathNeed, stripIdentifierLike, resetDetectionState } = await load('detector.js')
const { apply } = await load('index.js')

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) pass += 1
  else fails.push(name + (detail ? '（' + detail + '）' : ''))
}

// ── 一、误伤：全部不得提醒 ──
const FALSE_POSITIVES = [
  ['日期', '2026-11-30 的会议纪要'],
  ['日期', '我在 11/30 那天把稿子交了'],
  ['日期', '2026年11月30日 定稿'],
  ['日期', '2026年11月30日23:58:16 生成'],
  ['日期', '11-30 更新'],
  ['时刻', '下午 3:30 见'],
  ['时刻', '20:30:15 开始'],
  ['时间戳', '2026-11-30T15:45:59 报错'],
  ['电话', '电话 138-0013-8000'],
  ['电话', '+86 13800138000 联系'],
  ['编号', '房间号 3-204'],
  ['编号', '页码 12/345'],
  ['编号', '第 12/345 页'],
  ['编号', 'ISBN 978-7-111-12345-6'],
  ['编号', '工号 A-1024'],
  ['路径', '路径 D:/0cengxu/5'],
  ['路径', 'C:/Users/Cao/AppData/Local'],
  ['版本', '版本 v3.2.2 已发布'],
  ['版本', 'v1.2 发布'],
  ['范围', '来了 3-5 个人'],
  ['范围', '花 2-3 天时间'],
  ['范围', '范围 3-5 厘米'],
  ['陈述', '他 25 岁，她 23 岁'],
  ['陈述', '3 个苹果、5 个梨'],
  ['陈述', '坐标 (31.2, 121.5)'],
  ['陈述', '功率 100 kW'],
  ['陈述', '温度 25°C'],
  ['陈述', '3.5 万人口'],
  ['陈述', '海平面气压 101.3 kPa'],
  ['陈述', '主角身高 1.8 米'],
  ['陈述', '增长 5.2%'],
  ['章节', '第 3 章第 12 节写完了'],
  ['列表', '1. 第一条 2. 第二条'],
]

for (const [kind, text] of FALSE_POSITIVES) {
  const r = detectMathNeed(text)
  assert('误伤不提醒[' + kind + ']：' + text, r.shouldPrompt === false, 'score=' + r.score.toFixed(2) + ' candidates=' + JSON.stringify(r.candidates))
  assert('误伤无候选片段：' + text, r.candidates.length === 0, JSON.stringify(r.candidates))
}

// ── 二、真需求：必须提醒（simple 档除外，那是设计上的「可以心算」） ──
const TRUE_POSITIVES = [
  '1.5 倍重力下，花岗岩山能长多高',
  '把 20 个数字求和',
  '这颗星球的逃逸速度是多少',
  '∫ x^2 dx 等于多少',
  'sqrt(2*9.8*100) 是多少',
  '3 千米等于多少米',
  '解方程 2x+3=7',
  '速度 100/3.6 米每秒等于多少',
  '2026-11-30 那天算一下 2 的 30 次方是多少',
  '载重翻倍，吃水会加深到什么程度',
  '2 倍重力下的山有多高',
  '把这个 CSV 里所有销售额加起来',
]
for (const text of TRUE_POSITIVES) {
  const r = detectMathNeed(text)
  assert('真需求必须提醒：' + text, r.shouldPrompt === true, 'score=' + r.score.toFixed(2) + ' class=' + r.demandClass)
}

// ── 三、stripIdentifierLike 的契约：位置等长替换 ──
const stripCases = ['2026-11-30 与 11/30 都是日期', '电话 138-0013-8000', '功率 100 kW']
for (const text of stripCases) {
  const out = stripIdentifierLike(text)
  assert('剥除后长度不变：' + text, out.length === text.length, out.length + ' vs ' + text.length)
}
assert('剥除掉日期片段', !stripIdentifierLike('2026-11-30').trim(), JSON.stringify(stripIdentifierLike('2026-11-30')))
assert('剥除保留真除法', stripIdentifierLike('100/3.6').includes('100/3.6'), stripIdentifierLike('100/3.6'))
assert('剥除保留真减法', stripIdentifierLike('1-2+3').includes('1-2'), stripIdentifierLike('1-2+3'))

// ── 四、端到端：钩子层不再对日期消息注入 ──
let handler = null
const ctx = {
  tools: { register() {} },
  on(name, fn) { if (name === 'agent/pre-step') handler = fn },
  get() { return undefined },
  provide() {},
}
apply(ctx)
assert('apply 注册了 agent/pre-step 钩子', typeof handler === 'function')

function userText(text) {
  return { id: 'u1', role: 'user', content: text, source: { kind: 'user' } }
}
async function fire(text, session) {
  const decision = { kind: 'enter', messages: [userText(text)] }
  return handler({ agent: { sessionId: session }, step: 5 }, async () => decision)
}

resetDetectionState()
const dateOut = await fire('2026-11-30 的会议纪要', 'r150-date')
assert('日期消息不注入提醒', Array.isArray(dateOut.messages) && dateOut.messages.length === 1, String(dateOut.messages && dateOut.messages.length))

const calcOut = await fire('把 20 个数字求和', 'r150-calc')
assert('真计算消息注入提醒', Array.isArray(calcOut.messages) && calcOut.messages.length === 2, String(calcOut.messages && calcOut.messages.length))
const injected = calcOut.messages.length === 2 ? calcOut.messages[1] : {}
const injectedText = Array.isArray(injected.content) ? injected.content.map((b) => b.text || '').join('') : ''
assert('注入正文不含日期片段的形态', !/2026-11|11\/30/.test(injectedText), injectedText.slice(0, 80))

if (fails.length > 0) {
  console.log('失败 ' + fails.length + '，通过 ' + pass)
  for (const f of fails) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log('通过 ' + pass + '，失败 0')
process.exit(0)
