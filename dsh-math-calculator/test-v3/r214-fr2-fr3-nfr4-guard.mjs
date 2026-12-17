/** r214：FR-2 / FR-3 / NFR-4 开关与静音守护（2026-12-17）。
 *
 * FR-2 教学提示档位按环境变量初始化（DSH_MATH_CALC_PROMPT_MODE：off/brief/full，
 *      缺省 brief；非法值不切换）。
 * FR-3 chat 预设下 detector 主动提醒整体静音（取当前挂载 composedPreset）；
 *      取不到预设时不静音（保守）。
 * NFR-4 DSH_MATH_CALC_CHAT_SPECIALIZATION=0 整体回退（chat 下不再静音），默认开。
 *
 * 每条断言成对：静音 vs 不静音、回退 vs 默认、各档位之间有区分。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r214-'))
process.env.DSH_MATH_CALC_AUTO_FETCH = '0'
delete process.env.DSH_MATH_CALC_CHAT_SPECIALIZATION
delete process.env.DSH_MATH_CALC_PROMPT_MODE
delete process.env.DSH_MATH_CALC_NO_INJECT

const here = dirname(fileURLToPath(import.meta.url))
const load = (rel) => import(pathToFileURL(join(here, '..', 'lib', rel)).href)
const { resetDetectionState } = await load('detector.js')
const awareness = await load('awareness.js')
// 每次加载一份新的 index.js 模块实例：chatSpecialization 是模块顶层常量，按导入时的 env 固化。
let generation = 0
function loadIndexFresh() {
  generation += 1
  return import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href + '?r214=' + generation)
}

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}

function makeCtx() {
  let handler = null
  let section = null
  const ctx = {
    tools: { register() {} },
    on(name, fn) { if (name === 'agent/pre-step') handler = fn },
    get(name) { return name === 'systemPrompt' ? { section(s) { section = s } } : undefined },
    provide() {},
  }
  return { ctx, handler: () => handler, section: () => section }
}

/** forced 档文本（沿用 r135）：数据多、要求汇总，检测器必定提醒。 */
const FORCED = '把这 12 个数求和：3、7、11、19、23、29、31、37、41、43、47、53'
function userText(text) {
  return { id: 'u1', role: 'user', content: text, source: { kind: 'user' } }
}
/** preset === undefined 时不提供 agentPresets 服务（模拟取不到预设）。 */
async function fire(handler, preset, session, step) {
  const agent = { sessionId: session }
  if (preset !== undefined) {
    const agentPresets = { composedPreset: () => preset }
    agent.ctx = { get(name) { return name === 'agentPresets' ? agentPresets : undefined } }
  }
  const decision = { kind: 'enter', messages: [userText(FORCED)] }
  return handler({ agent, step: step || 5 }, async () => decision)
}
function count(r) { return r && Array.isArray(r.messages) ? r.messages.length : -1 }

try {
  // ── 一、NFR-4 默认开 + FR-3：chat 静音、非 chat 照常、取不到预设不静音 ──
  const a = makeCtx()
  const modA = await loadIndexFresh()
  modA.apply(a.ctx)
  assert('FR-3 默认配置下注册了 agent/pre-step 钩子', typeof a.handler() === 'function')

  resetDetectionState()
  const chatOut = await fire(a.handler(), 'chat', 'r214-chat', 5)
  assert('FR-3 chat 预设下 detector 提醒静音（messages 保持 1 条）', count(chatOut) === 1, String(count(chatOut)))

  resetDetectionState()
  const stdOut = await fire(a.handler(), 'standard', 'r214-std', 5)
  assert('FR-3 非 chat 预设（standard）照常注入提醒（messages 变 2 条）', count(stdOut) === 2, String(count(stdOut)))

  resetDetectionState()
  const unknownOut = await fire(a.handler(), undefined, 'r214-unknown', 5)
  assert('FR-3 取不到预设时不静音（保守，照常注入）', count(unknownOut) === 2, String(count(unknownOut)))

  resetDetectionState()
  const sessionPresetOut = await fire(a.handler(), 'chat-extra', 'r214-other-chat', 5)
  assert('FR-3 只看精确 chat id：chat-extra 不静音', count(sessionPresetOut) === 2, String(count(sessionPresetOut)))

  // ── 二、NFR-4 回退：DSH_MATH_CALC_CHAT_SPECIALIZATION=0 时 chat 下不再静音 ──
  process.env.DSH_MATH_CALC_CHAT_SPECIALIZATION = '0'
  const b = makeCtx()
  const modB = await loadIndexFresh()
  modB.apply(b.ctx)
  resetDetectionState()
  const chatOffOut = await fire(b.handler(), 'chat', 'r214-chat-off', 5)
  assert('NFR-4 开关=0 回退：chat 预设下照常注入提醒', count(chatOffOut) === 2, String(count(chatOffOut)))
  delete process.env.DSH_MATH_CALC_CHAT_SPECIALIZATION

  // ── 三、FR-2：提示档位按环境变量初始化 ──
  // 3.1 缺省：不设环境变量 → brief
  awareness.setPromptMode('full')
  const c = makeCtx()
  const modC = await loadIndexFresh()
  modC.apply(c.ctx)
  assert('FR-2 未设 DSH_MATH_CALC_PROMPT_MODE 时不切换档位（不误改既有档位）', awareness.getPromptMode() === 'full', awareness.getPromptMode())
  awareness.setPromptMode('brief')

  // 3.2 off：关掉教学提示
  process.env.DSH_MATH_CALC_PROMPT_MODE = 'off'
  const d = makeCtx()
  const modD = await loadIndexFresh()
  modD.apply(d.ctx)
  assert('FR-2 PROMPT_MODE=off 切换档位为 off', awareness.getPromptMode() === 'off', awareness.getPromptMode())
  assert('FR-2 off 档系统提示段为空', awareness.buildSystemPromptSection() === '', String(awareness.buildSystemPromptSection()).slice(0, 40))

  // 3.3 brief：成对反例——brief 档提示段非空
  process.env.DSH_MATH_CALC_PROMPT_MODE = 'brief'
  const e = makeCtx()
  const modE = await loadIndexFresh()
  modE.apply(e.ctx)
  assert('FR-2 PROMPT_MODE=brief 切换档位为 brief', awareness.getPromptMode() === 'brief', awareness.getPromptMode())
  const briefSection = awareness.buildSystemPromptSection()
  assert('FR-2 brief 档系统提示段非空', typeof briefSection === 'string' && briefSection.length > 0, String(briefSection.length))

  // 3.4 full：与 brief 有区分（更长）
  process.env.DSH_MATH_CALC_PROMPT_MODE = 'full'
  const f = makeCtx()
  const modF = await loadIndexFresh()
  modF.apply(f.ctx)
  assert('FR-2 PROMPT_MODE=full 切换档位为 full', awareness.getPromptMode() === 'full', awareness.getPromptMode())
  const fullSection = awareness.buildSystemPromptSection()
  assert('FR-2 full 档系统提示段比 brief 更长（档位有区分）', fullSection.length > briefSection.length, fullSection.length + ' vs ' + briefSection.length)

  // 3.5 非法值：不切换，保持当前档位
  process.env.DSH_MATH_CALC_PROMPT_MODE = 'garbage'
  awareness.setPromptMode('brief')
  const g = makeCtx()
  const modG = await loadIndexFresh()
  modG.apply(g.ctx)
  assert('FR-2 非法档位值不切换（保持 brief）', awareness.getPromptMode() === 'brief', awareness.getPromptMode())
  delete process.env.DSH_MATH_CALC_PROMPT_MODE

  // ── 四、FR-2 chat 预设默认静音教学提示段（与 standard 成对；宿主按 context.agent 传入 Agent）──
  delete process.env.DSH_MATH_CALC_PROMPT_MODE
  const agentCtxOf = (preset) => ({ ctx: { get(name) { return name === 'agentPresets' ? { composedPreset: () => preset } : undefined } } })
  const p = makeCtx()
  const modP = await loadIndexFresh()
  modP.apply(p.ctx)
  const sec = p.section()
  assert('FR-2 注册了系统提示段', !!sec && typeof sec.text === 'function')
  awareness.setPromptMode('brief')
  const chatText = sec.text({ agent: agentCtxOf('chat') })
  assert('FR-2 chat 预设默认不注入教学提示段（空串）', chatText === '', String(chatText).length)
  const stdText = sec.text({ agent: agentCtxOf('standard') })
  assert('FR-2 standard 预设照常注入 brief 教学提示段（非空）', stdText.length > 0, String(stdText.length))
  const unknownText = sec.text({})
  assert('FR-2 取不到预设时按默认非空（保守）', unknownText.length > 0, String(unknownText.length))
  const scopeText = sec.text({ scope: { ctx: { get(name) { return name === 'agentPresets' ? { composedPreset: () => 'chat' } : undefined } } } })
  assert('FR-2 context.scope 回退路径也能识别 chat（空串）', scopeText === '', String(scopeText).length)
  // 显式环境变量优先于 chat 默认静音
  process.env.DSH_MATH_CALC_PROMPT_MODE = 'brief'
  const q = makeCtx()
  const modQ = await loadIndexFresh()
  modQ.apply(q.ctx)
  const chatExplicit = q.section().text({ agent: agentCtxOf('chat') })
  assert('FR-2 显式 PROMPT_MODE=brief 时 chat 也注入（显式优先）', chatExplicit.length > 0, String(chatExplicit.length))
  // NFR-4 开关关闭（回退）→ chat 也按默认 brief
  delete process.env.DSH_MATH_CALC_PROMPT_MODE
  process.env.DSH_MATH_CALC_CHAT_SPECIALIZATION = '0'
  const s = makeCtx()
  const modS = await loadIndexFresh()
  modS.apply(s.ctx)
  const chatFallback = s.section().text({ agent: agentCtxOf('chat') })
  assert('NFR-4 开关=0 回退：chat 预设恢复教学提示段', chatFallback.length > 0, String(chatFallback.length))
  delete process.env.DSH_MATH_CALC_CHAT_SPECIALIZATION

  // ── 五、钩子与其他开关互不破坏：NO_INJECT=1 时仍不注册钩子，且不受 chat 特化影响 ──
  process.env.DSH_MATH_CALC_NO_INJECT = '1'
  const h = makeCtx()
  const modH = await loadIndexFresh()
  modH.apply(h.ctx)
  assert('M10 总开关 NO_INJECT=1 时不注册 pre-step 钩子', h.handler() === null)
  delete process.env.DSH_MATH_CALC_NO_INJECT
} finally {
  console.log('')
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) for (const f of fails) console.log('  - ' + f)
  process.exit(fails.length ? 1 : 0)
}
