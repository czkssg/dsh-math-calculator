
process.env.DSH_MATH_CALC_LOG = 'off';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const base = 'D:/0cengxu/5/dsh-math-calculator';
const home = base + '/.scratch/tmp/home-r178-' + Date.now();
fs.mkdirSync(home, { recursive: true });
process.env.DSH_MATH_CALC_HOME = home;

await import(pathToFileURL(base + '/lib/index.js').href);
const { mathExecuteTool: tool } = await import(pathToFileURL(base + '/lib/tool.js').href);
const run = (a) => tool.execute(a, {});

let pass = 0, fail = 0;
const chk = (n, c, e) => { if (c) { pass++; } else { fail++; console.log('FAIL ' + n + ' :: ' + String(e)); } };
const near = (a, b, t = 1e-6) => typeof a === 'number' && Math.abs(a - b) <= t * Math.max(1, Math.abs(b));

const forms = JSON.parse(fs.readFileSync(base + '/src/data/formulas.json', 'utf8'));
const byId = new Map(forms.map((f) => [f.id, f]));
const chains = JSON.parse(fs.readFileSync(base + '/src/data/model-chains.json', 'utf8')).chains;
const helps = JSON.parse(fs.readFileSync(base + '/src/data/help.json', 'utf8'));
const val = (r) => (r && r.value ? r.value.result : undefined);
const F = (id, params) => run({ operation: 'formula', formula: id, params });

// 1. 条数下限
chk('formulas >= 908', forms.length >= 908, forms.length);
chk('help >= 73', helps.length >= 73, helps.length);

// 2. 14 公式存在 + desc/unit
const ids = ['expected_loss','gross_premium','loss_ratio','expense_ratio','combined_ratio','solvency_margin',
  'support_ratio','labor_force_participation','demographic_dividend','per_capita_output_from_labor',
  'direct_input_coefficient','output_multiplier_simple','total_requirement_coefficient','value_added_share'];
for (const id of ids) {
  const f = byId.get(id);
  chk(id + ' 存在', !!f, 'missing');
  chk(id + ' desc>20', f && typeof f.desc === 'string' && f.desc.length > 20, f && f.desc);
  chk(id + ' unit 非空', f && typeof f.unit === 'string' && f.unit.length > 0, f && f.unit);
}

// 3. 手算锚点
const cases = [
  ['expected_loss', { frequency: 0.05, severity: 10000 }, 500],
  ['gross_premium', { expected_loss: 500, expense_ratio: 0.2, profit_margin: 0.05 }, 666.6666667],
  ['loss_ratio', { incurred_losses: 600, earned_premium: 1000 }, 0.6],
  ['expense_ratio', { underwriting_expenses: 300, written_premium: 1000 }, 0.3],
  ['combined_ratio', {}, 0.9],
  ['solvency_margin', { available_capital: 1200, net_premium_written: 1000 }, 1.2],
  ['support_ratio', { working_age_pop: 600, non_working_age_pop: 400 }, 1.5],
  ['labor_force_participation', { labor_force: 500, working_age_pop: 600 }, 0.8333333],
  ['demographic_dividend', { labor_force_growth: 0.02, total_pop_growth: 0.005 }, 0.015],
  ['per_capita_output_from_labor', { labor_force: 500, total_pop: 1000, output_per_worker: 20000 }, 10000],
  ['direct_input_coefficient', { intermediate_input: 200, total_output: 1000 }, 0.2],
  ['output_multiplier_simple', { direct_requirement: 0.2 }, 1.25],
  ['total_requirement_coefficient', { leontief_column_sum: 1.25 }, 0.25],
  ['value_added_share', { value_added: 300, gross_output: 1000 }, 0.3],
];
for (const [id, p, exp] of cases) {
  const r = await F(id, p);
  chk(id + ' = ' + exp, r && r.ok !== false && near(val(r), exp, 1e-5), 'val=' + val(r) + ' err=' + (r && r.error && r.error.message));
}

// 4. 缺参成对（不猜）
{
  const r = await F('support_ratio', { working_age_pop: 600 });
  chk('support_ratio 缺参不猜', r.ok === false, JSON.stringify(r.error));
  const r2 = await F('gross_premium', { expense_ratio: 0.2 });
  chk('gross_premium 缺参不猜', r2.ok === false, JSON.stringify(r2.error));
}

// 5. 三条 pipeline 端到端
async function pipe(wf, name, checks) {
  const r = await run({ operation: 'pipeline', workflow: wf });
  chk(name + ' ok', r && r.ok !== false, JSON.stringify(r && r.value && r.value.warnings) + ' ' + (r && r.error && r.error.message));
  if (r && r.ok !== false) checks(r.value);
}
await pipe([
  { as: 'el', op: 'formula', args: { formula: 'expected_loss', params: { frequency: 0.05, severity: 10000 } } },
  { as: 'gp', op: 'formula', args: { formula: 'gross_premium', params: { expected_loss: '{{el.value.result}}', expense_ratio: 0.2, profit_margin: 0.05 } } },
  { as: 'lr', op: 'formula', args: { formula: 'loss_ratio', params: { incurred_losses: 600, earned_premium: 1000 } } },
  { as: 'cr', op: 'formula', args: { formula: 'combined_ratio', params: { loss_ratio: '{{lr.value.result}}', expense_ratio: 0.3 } } },
], 'insurance-pipe', (v) => {
  chk('insurance cr=0.9', near(v.steps.find((s) => s.step === 'cr').value.result, 0.9, 1e-6), v.steps.find((s) => s.step === 'cr').value.result);
  chk('insurance warnings 空', Array.isArray(v.warnings) && v.warnings.length === 0, JSON.stringify(v.warnings));
});
await pipe([
  { as: 'sr', op: 'formula', args: { formula: 'support_ratio', params: { working_age_pop: 600, non_working_age_pop: 400 } } },
  { as: 'lfp', op: 'formula', args: { formula: 'labor_force_participation', params: { labor_force: 500, working_age_pop: 600 } } },
  { as: 'pc', op: 'formula', args: { formula: 'per_capita_output_from_labor', params: { labor_force: 500, total_pop: 1000, output_per_worker: 20000 } } },
  { as: 'dd', op: 'formula', args: { formula: 'demographic_dividend', params: { labor_force_growth: 0.02, total_pop_growth: 0.005 } } },
], 'demo-pipe', (v) => {
  chk('demo pc=10000', near(v.steps.find((s) => s.step === 'pc').value.result, 10000, 1e-9), v.steps.find((s) => s.step === 'pc').value.result);
  chk('demo dd=0.015', near(v.steps.find((s) => s.step === 'dd').value.result, 0.015, 1e-9), v.steps.find((s) => s.step === 'dd').value.result);
  chk('demo warnings 空', Array.isArray(v.warnings) && v.warnings.length === 0, JSON.stringify(v.warnings));
});
await pipe([
  { as: 'a', op: 'formula', args: { formula: 'direct_input_coefficient', params: { intermediate_input: 200, total_output: 1000 } } },
  { as: 'm', op: 'formula', args: { formula: 'output_multiplier_simple', params: { direct_requirement: 0.2 } } },
  { as: 'v', op: 'formula', args: { formula: 'value_added_share', params: { value_added: 300, gross_output: 1000 } } },
], 'io-pipe', (v) => {
  chk('io m=1.25', near(v.steps.find((s) => s.step === 'm').value.result, 1.25, 1e-9), v.steps.find((s) => s.step === 'm').value.result);
  chk('io v=0.3', near(v.steps.find((s) => s.step === 'v').value.result, 0.3, 1e-9), v.steps.find((s) => s.step === 'v').value.result);
  chk('io warnings 空', Array.isArray(v.warnings) && v.warnings.length === 0, JSON.stringify(v.warnings));
});

// 6. 三条模型链存在 + 0 悬空
const knownIds = new Set(forms.map((f) => f.id));
for (const [cid, expectSteps] of [['insurance-risk', 5], ['demographic-economy', 4], ['io-multiplier', 4]]) {
  const c = chains.find((x) => x.id === cid);
  chk('链 ' + cid + ' 存在', !!c, 'missing');
  if (c) {
    chk('链 ' + cid + ' 步数 ' + expectSteps, c.steps.length === expectSteps, c.steps.length);
    const dangling = c.steps.filter((s) => s.op === 'formula' && s.formula && !knownIds.has(s.formula)).map((s) => s.formula);
    chk('链 ' + cid + ' 0 悬空', dangling.length === 0, JSON.stringify(dangling));
  }
}

// 7. help 配方
for (const key of ['recipe-insurance', 'recipe-demography', 'recipe-io']) {
  const h = helps.find((x) => x.key === key);
  chk('help ' + key + ' 存在', !!h, 'missing');
  chk('help ' + key + ' body 含 workflow', h && typeof h.body === 'string' && h.body.includes('workflow'), h && h.body && h.body.slice(0, 40));
  chk('help ' + key + ' body 含 value.result', h && typeof h.body === 'string' && h.body.includes('value.result'), h && h.body && h.body.slice(0, 40));
}

console.log('通过 ' + pass + '，失败 ' + fail);
process.exit(0);
