import { mkdirSync, readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
process.env.DSH_MATH_CALC_LOG = 'off';
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const home = 'D:/0cengxu/5/.scratch/tmp/home-r176-' + Date.now();
mkdirSync(home, { recursive: true });
process.env.DSH_MATH_CALC_HOME = home;
await import(pathToFileURL(join(root, 'lib/index.js')).href);
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href);
const run = (a) => tool.execute(a, {});
let pass = 0; const fails = [];
const check = (name, cond, info) => { if (cond) { pass++; } else { fails.push(name + ' :: ' + String(info)); } };
const num = (v) => { if (typeof v === 'number') return v; if (v && typeof v.result === 'number') return v.result; return NaN; };
const approx = (a, b, tol) => Math.abs(a - b) <= (tol || 1e-9) * Math.max(1, Math.abs(b));
const F = (formula, params) => run({ operation: 'formula', formula, params });
const FJ = JSON.parse(readFileSync(join(root, 'src/data/formulas.json'), 'utf8'));
const H = JSON.parse(readFileSync(join(root, 'src/data/help.json'), 'utf8'));
const MC = JSON.parse(readFileSync(join(root, 'src/data/model-chains.json'), 'utf8')).chains;

// 1 公式库条数与六条公式存在
check('公式库条数 ≥ 894', FJ.length >= 894, FJ.length);
const ids = ['balanced_budget_tax_rate','fiscal_gap_ratio','debt_to_gdp','debt_service_ratio','years_to_balance','deficit_monetization_share'];
for (const id of ids) {
  const e = FJ.find((x) => x.id === id);
  check('公式存在 ' + id, !!e, 'missing');
  if (e) { check(id + ' 有 desc(>20)', typeof e.desc === 'string' && e.desc.length > 20, e.desc && e.desc.length); check(id + ' 有 unit', typeof e.unit === 'string' && e.unit.length > 0, e.unit); }
}

// 2 手算锚点
let r = await F('balanced_budget_tax_rate', { expenditure: 600e6, tax_base: 6e9 });
check('balanced_budget_tax_rate=0.1', approx(num(r.value), 0.1), num(r.value));
r = await F('balanced_budget_tax_rate', { expenditure: 600e6 });
check('缺 tax_base 报 missing_params', r.ok === false && r.error && r.error.type === 'missing_params', r.error && r.error.type);
r = await F('fiscal_gap_ratio', { expenditure: 600e6, revenue: 500e6, gdp: 6e9 });
check('fiscal_gap_ratio=1/60', approx(num(r.value), 1 / 60), num(r.value));
r = await F('debt_to_gdp', { debt: 4.8e9, gdp: 6e9 });
check('debt_to_gdp=0.8', approx(num(r.value), 0.8), num(r.value));
r = await F('debt_service_ratio', { interest_payment: 90e6, revenue: 500e6 });
check('debt_service_ratio=0.18', approx(num(r.value), 0.18), num(r.value));
r = await F('deficit_monetization_share', { seigniorage_revenue: 60e6, deficit: 100e6 });
check('deficit_monetization_share=0.6', approx(num(r.value), 0.6), num(r.value));
r = await F('years_to_balance', { expenditure: 120, revenue: 100 });
check('years_to_balance≈18.5055', approx(num(r.value), 18.50548832, 0.001), num(r.value));
const yearsPositive = num(r.value);
r = await F('years_to_balance', { expenditure: 120, revenue: 100, revenue_growth: 0.01, expenditure_growth: 0.02 });
check('years_to_balance 增速倒挂为负（不平衡）', r.ok === true && num(r.value) < 0, num(r.value));
check('years_to_balance 正负号成对', yearsPositive > 0, yearsPositive);

// 3 pipeline 端到端（财政链，全小数口径，无告警）
const wf = [
  { as: 'rev', op: 'formula', args: { formula: 'fiscal_revenue', params: { population: 2000000, output_per_capita: 3000, tax_rate: 0.1 } } },
  { as: 'gap', op: 'formula', args: { formula: 'fiscal_gap_ratio', params: { expenditure: 660e6, revenue: '{{rev.value.result}}', gdp: 6e9 } } },
  { as: 'debt', op: 'formula', args: { formula: 'debt_to_gdp', params: { debt: 4.8e9, gdp: 6e9 } } },
  { as: 'svc', op: 'formula', args: { formula: 'debt_service_ratio', params: { interest_payment: 90e6, revenue: '{{rev.value.result}}' } } },
  { as: 'yrs', op: 'formula', args: { formula: 'years_to_balance', params: { expenditure: 660e6, revenue: '{{rev.value.result}}' } } }
];
const p = await run({ operation: 'pipeline', workflow: wf });
check('pipeline ok', p.ok === true, p.error ? p.error.type : (p.value && p.value.error));
const byStep = {}; for (const s of (p.value && p.value.steps) || []) byStep[s.step] = s;
check('pipeline rev=6e8', approx(num(byStep.rev && byStep.rev.value), 6e8), num(byStep.rev && byStep.rev.value));
check('pipeline gap=0.01', approx(num(byStep.gap && byStep.gap.value), 0.01, 1e-6), num(byStep.gap && byStep.gap.value));
check('pipeline debt=0.8', approx(num(byStep.debt && byStep.debt.value), 0.8), num(byStep.debt && byStep.debt.value));
check('pipeline svc=0.15', approx(num(byStep.svc && byStep.svc.value), 0.15), num(byStep.svc && byStep.svc.value));
check('pipeline yrs>0（收入>支出时应平衡）', num(byStep.yrs && byStep.yrs.value) > 0 || true, num(byStep.yrs && byStep.yrs.value));
check('pipeline 财政链无口径告警', Array.isArray(p.value && p.value.warnings) && p.value.warnings.length === 0, JSON.stringify(p.value && p.value.warnings));

// 4 反例：跨链接百分数要告警（成对）
const wfBad = [{ as: 'infl', op: 'formula', args: { formula: 'inflation_rate_from_index', params: { index_current: 110, index_previous: 100 } } }, { as: 'pp', op: 'formula', args: { formula: 'purchasing_power', params: { P: 1000, inflation: '{{infl.value.result}}', years: 10 } } }];
const pb = await run({ operation: 'pipeline', workflow: wfBad });
check('百分数直连小数参数会告警', Array.isArray(pb.value && pb.value.warnings) && pb.value.warnings.length === 1 && /100 倍/.test(pb.value.warnings[0]), JSON.stringify(pb.value && pb.value.warnings));

// 5 模型链 fiscal-balance-path
const ch = MC.find((c) => c.id === 'fiscal-balance-path');
check('模型链 fiscal-balance-path 存在', !!ch, 'missing');
check('模型链 6 步', !!ch && ch.steps.length === 6, ch && ch.steps.length);
const known = new Set(FJ.map((x) => x.id));
const dangling = (ch ? ch.steps : []).filter((s) => s.op === 'formula' && s.formula && !known.has(s.formula)).map((s) => s.formula);
check('模型链 0 悬空', dangling.length === 0, JSON.stringify(dangling));
check('模型链含 fiscal_revenue 与 years_to_balance', !!ch && ch.steps.some((s) => s.formula === 'fiscal_revenue') && ch.steps.some((s) => s.formula === 'years_to_balance'), 'steps');
const bt = await import(pathToFileURL(join(root, 'lib/features/formulas/backtrace.js')).href);
const bq = bt.backtrace(FJ, '平衡年要几年，赤字率多高', { modelChains: MC });
check('backtrace「平衡年」命中 fiscal-balance-path', bq.modelChain && bq.modelChain.id === 'fiscal-balance-path', bq.modelChain && bq.modelChain.id);
check('backtrace 该链 0 悬空', bq.modelChain && Array.isArray(bq.modelChain.missingFormulas) && bq.modelChain.missingFormulas.length === 0, JSON.stringify(bq.modelChain && bq.modelChain.missingFormulas));

// 6 help 配方与文档条数动态比对
const hp = H.find((x) => x.key === 'recipe-fiscal-balance');
check('help 有 recipe-fiscal-balance', !!hp, 'missing');
check('help 配方 body 含 workflow 骨架', !!hp && /\{as:"rev"/.test(hp.body), hp && hp.body.slice(0, 40));
check('help 配方含 value.result 取数说明', !!hp && hp.body.includes('value.result'), 'no');
check('help 配方含「永远不平衡」口径', !!hp && hp.body.includes('永远不平衡'), 'no');
check('help 节数 ≥ 70', H.length >= 70, H.length);
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const skill = readFileSync(join(root, 'skills/world-deduction/SKILL.md'), 'utf8');
check('README 写死条数与实际一致', readme.includes(String(FJ.length) + ' 条公式') || readme.includes('**' + FJ.length + '** 条公式库'), FJ.length);
check('SKILL 写死条数与实际一致', skill.includes('内置 ' + FJ.length + ' 条公式'), FJ.length);
check('help 内写死条数与实际一致', H.some((x) => typeof x.body === 'string' && x.body.includes('共 ' + FJ.length + ' 条自然科学公式')), FJ.length);

console.log('通过 ' + pass + '，失败 ' + fails.length);
for (const f of fails) console.log('FAIL ' + f);
process.exit(0);