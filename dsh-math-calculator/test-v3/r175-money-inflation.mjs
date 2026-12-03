// r175：货币与通胀配方（6 条公式 + money-inflation 模型链 + recipe-money 配方）守护
// 锚点全部手算，不拿另一引擎结果当标准答案。
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.DSH_MATH_CALC_LOG = 'off';
const root = 'D:/0cengxu/5/dsh-math-calculator';
const home = 'D:/0cengxu/5/.scratch/tmp/home-r175-' + Date.now();
mkdirSync(home, { recursive: true });
process.env.DSH_MATH_CALC_HOME = home;

await import(pathToFileURL(join(root, 'lib/index.js')).href);
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href);

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass += 1; } else { fails.push(name + (detail === undefined ? '' : ' :: ' + String(detail))); }
};
const run = (args) => tool.execute(args, {});
const F = (formula, params) => run({ operation: 'formula', formula, params });
const num = (r) => Number(r && r.value ? r.value.result : NaN);
const near = (a, b, tol) => Number.isFinite(a) && Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

// ---------- 一、六条公式存在且有基本契约 ----------
const forms = JSON.parse(readFileSync(join(root, 'src/data/formulas.json'), 'utf8'));
const ids = ['price_index_laspeyres', 'inflation_rate_from_index', 'real_money_balance', 'cagan_money_demand', 'seigniorage_max_inflation', 'money_velocity'];
for (const id of ids) {
  const e = forms.find((x) => x.id === id);
  check('公式存在 ' + id, e !== undefined);
  check('有 name ' + id, !!(e && String(e.name || '').trim()));
  check('desc 够长 ' + id, !!(e && String(e.desc || '').length > 20));
  check('有 unit ' + id, !!(e && String(e.unit || '').trim()));
}

// ---------- 二、手算锚点 ----------
const c1 = await F('price_index_laspeyres', { current_basket_cost: 120, base_basket_cost: 100, base_index: 100 });
check('price_index(120/100, 基期100) = 120', near(num(c1), 120, 1e-12), c1 && c1.value && c1.value.result);
const c2 = await F('price_index_laspeyres', { current_basket_cost: 120, base_basket_cost: 100, base_index: 1 });
check('price_index(120/100, 基期1) = 1.2', near(num(c2), 1.2, 1e-12), c2 && c2.value && c2.value.result);
const c3 = await F('inflation_rate_from_index', { index_current: 110, index_previous: 100 });
check('inflation_rate(110/100) = 10（百分数）', near(num(c3), 10, 1e-12), c3 && c3.value && c3.value.result);
check('inflation_rate 的 unit 声明百分数口径', String((c3.value || {}).unit || '').includes('12 表示 12%'), (c3.value || {}).unit);
const c4 = await F('inflation_rate_from_index', { index_current: 105, index_previous: 100 });
check('inflation_rate(105/100) = 5', near(num(c4), 5, 1e-12), c4 && c4.value && c4.value.result);
const c5 = await F('real_money_balance', { money_supply: 1000, price_level: 2 });
check('real_money_balance(1000/2) = 500', near(num(c5), 500, 1e-12), c5 && c5.value && c5.value.result);
const c6 = await F('cagan_money_demand', { expected_inflation: 0.5, alpha: 4, scale: 1 });
check('cagan(π=0.5, α=4) = exp(-2)', near(num(c6), Math.exp(-2), 1e-10), c6 && c6.value && c6.value.result);
const c7 = await F('cagan_money_demand', { expected_inflation: 0, alpha: 4, scale: 1 });
check('cagan(π=0) = 1', near(num(c7), 1, 1e-12), c7 && c7.value && c7.value.result);
const c8 = await F('seigniorage_max_inflation', { alpha: 4 });
check('seigniorage_max(α=4) = 25（百分数）', near(num(c8), 25, 1e-12), c8 && c8.value && c8.value.result);
check('seigniorage_max 的 unit 声明百分数口径', String((c8.value || {}).unit || '').includes('%'), (c8.value || {}).unit);
const c9 = await F('seigniorage_max_inflation', { alpha: 8 });
check('seigniorage_max(α=8) = 12.5', near(num(c9), 12.5, 1e-12), c9 && c9.value && c9.value.result);
const c10 = await F('money_velocity', { price_level: 2, real_output: 500, money_supply: 1000 });
check('money_velocity(2×500/1000) = 1', near(num(c10), 1, 1e-12), c10 && c10.value && c10.value.result);

// ---------- 三、缺参不猜 + appliedOverrides 只含显式键 ----------
const miss = await F('cagan_money_demand', { alpha: 4 });
check('cagan 缺 expected_inflation 不猜', miss.ok === false && String((miss.error || {}).type || '') === 'missing_params', JSON.stringify(miss.error || {}));
check('错误文案点名缺的参数', String((miss.error || {}).message || '').includes('expected_inflation'), (miss.error || {}).message);
check('appliedOverrides 只含显式传入的键', JSON.stringify((c3.value || {}).appliedOverrides) === JSON.stringify(['index_current', 'index_previous']), JSON.stringify((c3.value || {}).appliedOverrides));

// ---------- 四、pipeline 跨步口径：错例必须点名、对例必须干净（成对） ----------
const bad = await run({ operation: 'pipeline', workflow: [
  { as: 'pi', op: 'formula', args: { formula: 'price_index_laspeyres', params: { current_basket_cost: 120, base_basket_cost: 100, base_index: 100 } } },
  { as: 'infl', op: 'formula', args: { formula: 'inflation_rate_from_index', params: { index_current: '{{pi.value.result}}', index_previous: 100 } } },
  { as: 'pp', op: 'formula', args: { formula: 'purchasing_power', params: { P: 1000, inflation: '{{infl.value.result}}', years: 10 } } }
] });
const bw = (bad.value || {}).warnings || [];
check('错例仍跑完（ok=true）', bad.ok === true, bad.ok);
check('错例恰好一条口径警告', bw.length === 1, JSON.stringify(bw));
check('警告点名 inflation 与上游公式', bw.length === 1 && bw[0].includes('inflation') && bw[0].includes('inflation_rate_from_index'), bw[0]);
check('警告说明差 100 倍', bw.length === 1 && bw[0].includes('100 倍'), bw[0]);
check('警告写进结果文本', String(bad.result || '').includes('口径不一致'));
const good = await run({ operation: 'pipeline', workflow: [
  { as: 'pi', op: 'formula', args: { formula: 'price_index_laspeyres', params: { current_basket_cost: 120, base_basket_cost: 100, base_index: 100 } } },
  { as: 'infl', op: 'formula', args: { formula: 'inflation_rate_from_index', params: { index_current: '{{pi.value.result}}', index_previous: 100 } } },
  { as: 'dec', op: 'evaluate', args: { expression: '{{infl.value.result}} / 100' } },
  { as: 'pp', op: 'formula', args: { formula: 'purchasing_power', params: { P: 1000, inflation: '{{dec.value}}', years: 10 } } }
] });
const gw = (good.value || {}).warnings || [];
check('对例无警告', good.ok === true && gw.length === 0, JSON.stringify(gw));
const ppStep = ((good.value || {}).steps || []).find((s) => s.step === 'pp');
const ppVal = ppStep && typeof ppStep.value === 'object' ? ppStep.value.result : (ppStep ? ppStep.value : NaN);
check('对例 1000/1.2^10 = 161.505582890', near(Number(ppVal), 1000 / Math.pow(1.2, 10), 1e-12), ppVal);

// ---------- 五、money-inflation 模型链 ----------
const mc = JSON.parse(readFileSync(join(root, 'src/data/model-chains.json'), 'utf8')).chains;
const chain = mc.find((c) => c.id === 'money-inflation');
check('模型链 money-inflation 存在', chain !== undefined);
check('模型链 5 步', !!(chain && chain.steps.length === 5), chain && chain.steps.length);
const known = new Set(forms.map((x) => x.id));
const dangling = chain ? chain.steps.filter((s) => s.op === 'formula' && s.formula !== undefined && !known.has(s.formula)).map((s) => s.formula) : ['<no chain>'];
check('模型链 0 悬空公式', dangling.length === 0, JSON.stringify(dangling));
const cf = chain ? chain.steps.filter((s) => s.op === 'formula').map((s) => s.formula) : [];
check('链含 price_index_laspeyres 与 seigniorage_max_inflation', cf.includes('price_index_laspeyres') && cf.includes('seigniorage_max_inflation'), JSON.stringify(cf));
const bt = await run({ operation: 'backtrace', target: '这个国家的通胀是多少' });
check('backtrace 自然语言命中 money-inflation', String(((bt.value || {}).modelChain || {}).id || '') === 'money-inflation', ((bt.value || {}).modelChain || {}).id);
check('backtrace 的 missingFormulas 为空', JSON.stringify(((bt.value || {}).modelChain || {}).missingFormulas || []) === '[]', JSON.stringify(((bt.value || {}).modelChain || {}).missingFormulas));

// ---------- 六、help 配方 recipe-money ----------
const help = JSON.parse(readFileSync(join(root, 'src/data/help.json'), 'utf8'));
const rm = help.find((h) => h.key === 'recipe-money');
check('help 有 recipe-money', rm !== undefined);
const rmBody = String((rm || {}).body || '');
check('配方讲清百分数与小数', rmBody.includes('百分数') && rmBody.includes('0.12'), rmBody.slice(0, 60));
check('配方说明差 100 倍', rmBody.includes('100 倍'));
check('配方给了 pipeline 模板', rmBody.includes('workflow') && rmBody.includes('op:"formula"'), rmBody.includes('workflow'));
check('配方写明跨步取数值规则', rmBody.includes('value.result'));
check('配方提到 Cagan 与 α 的读法', rmBody.includes('Cagan') && rmBody.includes('α'));

// ---------- 七、数据文件与写死条数同步 ----------
check('formulas.json ≥ 888 条（下限）', forms.length >= 888, forms.length);
check('help.json ≥ 69 节（下限）', help.length >= 69, help.length);
const helpText = readFileSync(join(root, 'src/data/help.json'), 'utf8');
check('help 里写死条数与库一致', helpText.includes('共 ' + forms.length + ' 条自然科学公式'), forms.length);
check('skill 写死条数与库一致', readFileSync(join(root, 'skills/world-deduction/SKILL.md'), 'utf8').includes('内置 ' + forms.length + ' 条公式'), forms.length);
const readmeText = readFileSync(join(root, 'README.md'), 'utf8');
check('README 写死条数与库一致', (readmeText.split(String(forms.length)).length - 1) >= 3, readmeText.split(String(forms.length)).length - 1);
check('README 写死节数与库一致', readmeText.includes(String(help.length) + ' 个 help 节'), help.length);

// ---------- 八、dispatch 静态：两条百分数公式在跨步检查名单内 ----------
const dispSrc = readFileSync(join(root, 'src/dispatch.ts'), 'utf8');
const setSeg = dispSrc.slice(dispSrc.indexOf('const PERCENT_OUTPUT_FORMULAS'), dispSrc.indexOf('const DECIMAL_PARAM_HINTS'));
check('inflation_rate_from_index 在 PERCENT_OUTPUT_FORMULAS', setSeg.includes("'inflation_rate_from_index'"));
check('seigniorage_max_inflation 在 PERCENT_OUTPUT_FORMULAS', setSeg.includes("'seigniorage_max_inflation'"));

// ---------- 九、output 文案长度（r73 要求 1–14 字） ----------
for (const id of ids) {
  const e = forms.find((x) => x.id === id);
  const o = String((e || {}).output || '').trim();
  check('output 1–14 字 ' + id, o.length >= 1 && o.length <= 14, o);
}

rmSync(home, { recursive: true, force: true });
console.log(fails.length === 0 ? '通过 ' + pass + '，失败 0' : '通过 ' + pass + '，失败 ' + fails.length);
for (const f of fails) console.log('  FAIL ' + f);
process.exit(0);
