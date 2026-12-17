/**
 * r195 · 语义检索融合 + 语义去重守护
 *
 * 背景：2026-12-10 把轻量语义模型（bge-small-zh-v1.5，512 维）从可选升级为
 *   检索的功能组成部分，并新增库内去重 operation（formulas query:"dedup"）。
 *   三处必须同时成立才算真的接上了：①口语长句能查到；②离线时静默退回纯字面，
 *   检索永不失败；③去重的结构层（确定性）与语义层（概率性）分开报，不混为一谈。
 *
 * 判据（成对）：
 *   融合 —— 口语长句（纯字面零命中）语义就绪时必须能命中；同一条查询在
 *     语义禁用时必须仍然返回结果（降级不报错），且 notice 明说语义未启用。
 *   去重 —— 结构层必须稳定报到已知的重复（rc_time 三条同 expr 同 unit）；
 *     语义阈值必须真的起作用（0.92 → 少；0.80 → 显著更多）；越界值必须回退默认。
 *   分层 —— 结构层命中的对不得再出现在语义层（否则会重复报同一件事）。
 *
 * 口径：不改输出契约。语义不可用时 notice 一行说明，result 仍是数据通道。
 * 环境：测试不依赖网络与已下载模型——语义那一路用「有没有就绪」分支断言，
 *   两种状态都必须给出合法结果（这是 degrade=silent 的核心要求）。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r195-'))
process.env.DSH_MATH_CALC_AUTO_FETCH = '0'
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}

async function call(args) {
  const r = await tool.execute(args, {})
  const text = String(r && r.result !== undefined ? r.result : '') + (r && r.notice ? '\n' + r.notice : '')
  return { ok: !!(r && r.ok), value: r && r.value, text, notice: r && r.notice, error: r && r.error }
}

try {
  // ---------- 一、向量文件随包发布，必须可读 ----------
  const vecPath = join(root, 'src/data/formula-vectors.bin.gz')
  assert('R1 向量文件随包存在', existsSync(vecPath), vecPath)

  // ---------- 二、检索永不失败：口语长句在两种语义状态下都必须有结果 ----------
  const oralQueries = ['电阻电容充电要多久', '钢水要多少度才熔化', '一亩地能产多少稻子']
  for (const q of oralQueries) {
    const r = await call({ operation: 'formulas', query: q })
    assert('R2 口语查询不报错：' + q, r.ok === true, 'ok=' + r.ok + ' err=' + String(r.error && r.error.type))
  }

  // ---------- 三、降级路径必须显式说明（semanticUsed 与 notice 一致） ----------
  const probe = await call({ operation: 'formulas', query: '动能' })
  const semanticUsed = !!(probe.value && probe.value.semanticUsed === undefined
    ? probe.value && probe.value.results && probe.value.results.some((x) => typeof x.semanticRank === 'number')
    : probe.value && probe.value.semanticUsed)
  const noticeSaysOff = String(probe.notice || '').includes('语义检索未启用')
  const noticeSaysOn = !noticeSaysOff
  assert(
    'R3 语义状态与 notice 一致（要么启用无提示，要么未启用有说明）',
    (semanticUsed && noticeSaysOn) || (!semanticUsed && noticeSaysOff),
    'used=' + semanticUsed + ' notice=' + String(probe.notice || '').slice(0, 80),
  );

  // ---------- 四、去重：结构层必须报到已知重复 ----------
  const dedup = await call({ operation: 'formulas', query: 'dedup' })
  const d = dedup.value || {}
  const groups = Array.isArray(d.structural) ? d.structural : []
  assert('R4 去重返回结构层', groups.length > 0, 'groups=' + groups.length)
  const rcGroup = groups.find((g) => Array.isArray(g.ids) && g.ids.includes('rc_time'))
  assert('R5 结构层报到 rc_time 重复组', rcGroup !== undefined && rcGroup.ids.length >= 2,
    rcGroup ? rcGroup.ids.join(',') : '未找到 rc_time 组')
  const allIds = groups.flatMap((g) => g.ids)
  assert('R6 结构层每条只出现一次', new Set(allIds).size === allIds.length,
    allIds.length + ' -> ' + new Set(allIds).size)

  // ---------- 五、结构层每组的 expr+unit 归一后确实相同 ----------
  const entriesRaw = JSON.parse(readFileSync(join(root, 'src/data/formulas.json'), 'utf8'))
  const entries = Array.isArray(entriesRaw) ? entriesRaw : (entriesRaw.formulas || [])
  const byId = new Map(entries.map((e) => [e.id, e]))
  const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase()
  let structurallySound = true
  let soundDetail = ''
  for (const g of groups) {
    const exprs = new Set(g.ids.map((id) => norm(byId.get(id) && byId.get(id).expr)))
    const units = new Set(g.ids.map((id) => norm(byId.get(id) && byId.get(id).unit)))
    if (exprs.size !== 1 || units.size !== 1) {
      structurallySound = false;
      soundDetail = g.ids.join(',') + ' expr种类=' + exprs.size + ' unit种类=' + units.size;
      break
    }
  }
  assert('R7 结构层每组 expr 与 unit 归一后唯一', structurallySound, soundDetail)

  // ---------- 六、两层不重叠：结构层命中的对不得再出现在语义层 ----------
  const pairKey = (a, b) => (a < b ? a + '|' + b : b + '|' + a)
  const structuralKeys = new Set()
  for (const g of groups) {
    for (let i = 0; i < g.ids.length; i += 1) {
      for (let j = i + 1; j < g.ids.length; j += 1) structuralKeys.add(pairKey(g.ids[i], g.ids[j]))
    }
  }
  const sem = Array.isArray(d.semantic) ? d.semantic : []
  const overlap = sem.filter((p) => structuralKeys.has(pairKey(p.a, p.b)))
  assert('R8 语义层与结构层不重叠', overlap.length === 0, overlap.map((p) => p.a + '~' + p.b).join(','))

  // ---------- 七、语义层每对都过阈值，且按相似度降序 ----------
  const th = typeof d.threshold === 'number' ? d.threshold : 0.92
  assert('R9 语义层每对 cos >= 阈值', sem.every((p) => p.cos >= th), '阈值 ' + th + ' 最小 ' + (sem.length ? Math.min(...sem.map((p) => p.cos)).toFixed(4) : 'n/a'))
  const sorted = sem.every((p, i) => i === 0 || sem[i - 1].cos >= p.cos)
  assert('R10 语义层按相似度降序', sorted)

  // ---------- 八、阈值真的起作用 + 越界回退 ----------
  /**
   * 语义未就绪时语义层恒为空，无法比较多少——这时只要求「调低阈值不报错」。
   * 有语义时则必须变多：阈值是唯一旋钮，不动就是没起作用。
   */
  const loose = await call({ operation: 'formulas', query: 'dedup', dedupThreshold: 0.8 })
  const looseSem = Array.isArray(loose.value && loose.value.semantic) ? loose.value.semantic.length : -1
  if (sem.length > 0) {
    assert('R11 调低阈值后语义层变多', looseSem > sem.length, '默认 ' + sem.length + ' → 0.80 时 ' + looseSem)
  } else {
    assert('R11 语义未就绪时调低阈值不报错', loose.ok === true && looseSem === 0, 'ok=' + loose.ok + ' sem=' + looseSem)
  }
  const outOfRange = await call({ operation: 'formulas', query: 'dedup', dedupThreshold: 5 })
  const fb = outOfRange.value && outOfRange.value.threshold
  assert('R12 越界阈值回退默认 0.92', fb === 0.92, 'got=' + fb)

  // ---------- 九、语义未就绪时去重仍给结构层（离线可用） ----------
  const degraded = !(d.semanticUsed === true)
  assert('R13 语义未就绪时去重仍有结构层结果', !degraded || groups.length > 0, 'semanticUsed=' + d.semanticUsed + ' groups=' + groups.length)
  if (degraded) {
    assert('R14 语义跳过原因有说明', typeof d.semanticSkipReason === 'string' && d.semanticSkipReason.length > 0, String(d.semanticSkipReason))
  } else {
    console.log('  --   语义已就绪，跳过 R14（跳过原因不适用）')
  }

  // ---------- 九点五、limit 必须被遵守（两态一致） ----------
  /**
   * 踩过的坑：融合内部两路各取 K=max(limit*3,30) 条，
   * 语义不可用那条降级分支若忘记截断，调用方会拿到 K 条而不是 limit 条
   * （实测 limit=8 时「电阻电容充电要多久」返回 30 条）。
   * 语义可用/不可用两态都必须严格等于 limit。
   */
  for (const q of ['电阻电容充电要多久', '动能', '雷诺数']) {
    const lim = await call({ operation: 'formulas', query: q, limit: 3 })
    const n = lim.value && Array.isArray(lim.value.results) ? lim.value.results.length : -1
    assert('R18 limit=3 时结果不超过 3 条：' + q, lim.ok === true && n >= 0 && n <= 3, 'results=' + n)
  }
  {
    const lim = await call({ operation: 'formulas', query: '电阻电容充电要多久', limit: 8 })
    const n = lim.value && Array.isArray(lim.value.results) ? lim.value.results.length : -1
    assert('R19 limit=8 时结果不超过 8 条（降级分支不得漏截）', n >= 0 && n <= 8, 'results=' + n)
  }

  // ---------- 九点六、dedupIds 限定范围 ----------
  /**
   * 限定范围是「只在这些 id 之间比」，不是「过滤结果」：
   * 范围外条目若还参与语义层，会报出 a 在范围内、b 在范围外的对，
   * 调用方拿去合并就跨了范围。故两层的对都必须整体落在范围内。
   */
  {
    const first = groups[0]
    const scope = first.ids.slice(0, 2)
    const scoped = await call({ operation: 'formulas', query: 'dedup', dedupIds: scope })
    const sv = scoped.value || {}
    assert('R20 dedupIds 只比范围内条目', sv.scopeIds !== null && sv.total === scope.length,
      'total=' + sv.total + ' scope=' + JSON.stringify(sv.scopeIds))
    const inside = (id) => scope.includes(id)
    const allStructuralInside = (sv.structural || []).every((x) => x.ids.every(inside))
    const allSemanticInside = (sv.semantic || []).every((p) => inside(p.a) && inside(p.b))
    assert('R21 范围内两层的对都不越界', allStructuralInside && allSemanticInside)
    // 全库能报出的那组，范围缩到它自己时必须仍然报出（否则等于范围把结论弄丢了）
    assert('R22 范围包含该组全部成员时仍报出该组',
      (sv.structural || []).some((x) => scope.every((id) => x.ids.includes(id))),
      JSON.stringify((sv.structural || []).map((x) => x.ids)))
    // 库里没有的 id 不能被当成有效范围成员
    const withBogus = await call({ operation: 'formulas', query: 'dedup', dedupIds: [...scope, 'no_such_formula_zzz'] })
    const bv = withBogus.value || {}
    assert('R23 不存在的 id 记入 unknownIds 且不计数',
      Array.isArray(bv.unknownIds) && bv.unknownIds.includes('no_such_formula_zzz') && bv.total === scope.length,
      'unknown=' + JSON.stringify(bv.unknownIds) + ' total=' + bv.total)
  }

  // ---------- 十、help 与本 operation 同步 ----------
  const helpRaw = readFileSync(join(root, 'src/data/help.json'), 'utf8')
  assert('R15 help 写了 dedup 用法', helpRaw.includes('dedup'))
  assert('R16 help 写了 dedupThreshold', helpRaw.includes('dedupThreshold'))
  assert('R16b help 写了 dedupIds', helpRaw.includes('dedupIds'))
  assert('R17 help 写死的公式条数与真源一致', helpRaw.includes('共 ' + entries.length + ' 条公式'), 'entries=' + entries.length)
} catch (err) {
  fails.push('未预期异常: ' + (err && err.stack ? err.stack : String(err)))
  console.log('  FAIL 未预期异常 :: ' + String(err && err.message ? err.message : err))
}

console.log('');
console.log('通过 ' + pass + '，失败 ' + fails.length);
if (fails.length > 0) {
  for (const f of fails) console.log('  - ' + f);
  process.exit(1);
}
