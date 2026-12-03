import { mkdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
process.env.DSH_MATH_CALC_LOG='off';
const root='D:/0cengxu/5/dsh-math-calculator';
const home='D:/0cengxu/5/.scratch/tmp/home-trade181-'+Date.now();
mkdirSync(home,{recursive:true}); process.env.DSH_MATH_CALC_HOME=home;
const forms = JSON.parse(readFileSync(join(root,'src/data/formulas.json'),'utf8'));
const chains = JSON.parse(readFileSync(join(root,'src/data/model-chains.json'),'utf8')).chains;
const help = JSON.parse(readFileSync(join(root,'src/data/help.json'),'utf8'));
const readme = readFileSync(join(root,'README.md'),'utf8');
const skill = readFileSync(join(root,'skills/world-deduction/SKILL.md'),'utf8');
await import(pathToFileURL(join(root,'lib/index.js')).href);
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root,'lib/tool.js')).href);
const run=a=>tool.execute(a,{});
let pass=0,fail=0;
const chk=(n,c,e)=>{ if(c) pass++; else { fail++; console.log('FAIL',n,e===undefined?'':e); } };
const near=(a,b,t=1e-9)=> typeof a==='number'&&Math.abs(a-b)<=t*Math.max(1,Math.abs(b));
const F=async(id,params)=>{const r=await run({operation:'formula',formula:id,params});return r;};
const val=r=>r&&r.value?r.value.result:undefined;
const fmap=new Map(forms.map(f=>[f.id,f]));
for(const id of ['opportunity_cost','terms_of_trade','tariff_deadweight_loss','trade_openness','transport_cost_share','shipping_delay_cost']){
  const f=fmap.get(id);
  chk('公式存在 '+id, !!f, id);
  if(f){ chk('desc>20 '+id,(f.desc||'').length>20); chk('unit 非空 '+id,!!(f.unit&&f.unit.trim())); chk('output 1-14 '+id,String(f.output||'').length>=1&&String(f.output||'').length<=14,f.output); }
}
let r=await F('opportunity_cost',{input_x_per_unit:2,input_y_per_unit:4}); chk('oc 0.5', r.ok&&near(val(r),0.5), val(r));
r=await F('terms_of_trade',{export_price_index:120,import_price_index:100}); chk('tot 1.2', r.ok&&near(val(r),1.2), val(r));
r=await F('tariff_deadweight_loss',{tariff_rate:0.2,price:10,import_quantity_free:100,import_quantity:60}); chk('dwl 40', r.ok&&near(val(r),40), val(r));
r=await F('trade_openness',{exports:200,imports:180,gdp:1000}); chk('open 0.38', r.ok&&near(val(r),0.38), val(r));
r=await F('transport_cost_share',{transport_cost:15,good_value:100}); chk('tcs 0.15', r.ok&&near(val(r),0.15), val(r));
r=await F('shipping_delay_cost',{good_value:1000,capital_cost_rate:0.08,transit_days:30}); chk('delay', r.ok&&near(val(r),1000*0.08*30/365), val(r));
r=await F('trade_openness',{exports:200,imports:180}); chk('缺 gdp 报错', r.ok===false && /missing_params/.test((r.error&&r.error.type)||''), JSON.stringify(r.error));
const ocA=await F('opportunity_cost',{input_x_per_unit:2,input_y_per_unit:4});
const ocB=await F('opportunity_cost',{input_x_per_unit:4,input_y_per_unit:2});
chk('比较优势方向', ocA.ok&&ocB.ok&&val(ocA)<val(ocB), [val(ocA),val(ocB)]);
r=await F('tariff_deadweight_loss',{tariff_rate:0.2,price:10,import_quantity_free:60,import_quantity:100}); chk('DWL 倒置为负', r.ok&&val(r)<0, val(r));
const p=await run({operation:'pipeline',workflow:[
 {as:'tc',op:'formula',args:{formula:'transport_cost',params:{distance:100,mass:2,rate_per_ton_km:0.1}}},
 {as:'tcs',op:'formula',args:{formula:'transport_cost_share',params:{transport_cost:'{{tc.value.result}}',good_value:100}}}
]});
const steps=(p.value&&p.value.steps)||[]; const ts=steps.find(s=>s.step==='tcs');
chk('pipeline ok', p.ok===true, JSON.stringify(p.error));
chk('pipeline tcs 0.2', ts && near(ts.value.result,0.2), ts&&ts.value.result);
chk('pipeline warnings 空', p.value && Array.isArray(p.value.warnings)&&p.value.warnings.length===0, p.value&&JSON.stringify(p.value.warnings));
const ch=chains.find(c=>c.id==='trade-transport');
chk('链 trade-transport 存在', !!ch);
if(ch){ chk('链 6 步', ch.steps.length===6, ch.steps.length);
  const ids=new Set(forms.map(f=>f.id));
  const dang=ch.steps.filter(s=>s.op==='formula'&&s.formula&&!ids.has(s.formula)).map(s=>s.formula);
  chk('链 0 悬空', dang.length===0, JSON.stringify(dang));
  const fids=ch.steps.map(s=>s.formula);
  chk('链含 opportunity_cost', fids.includes('opportunity_cost'));
  chk('链含 transport_cost_share', fids.includes('transport_cost_share'));
}
const rc=help.find(h=>h.key==='recipe-trade');
chk('help recipe-trade 存在', !!rc);
if(rc){ chk('recipe 含 workflow', rc.body.includes('workflow')); chk('recipe 含 value.result', rc.body.includes('value.result')); chk('recipe 含 比较优势', rc.body.includes('比较优势')); }
chk('formulas>=914', forms.length>=914, forms.length);
chk('help>=74', help.length>=74, help.length);
const helpText=readFileSync(join(root,'src/data/help.json'),'utf8');
chk('help 条数=实际', helpText.includes('共 '+forms.length+' 条自然科学公式'));
chk('skill 条数=实际', skill.includes('内置 '+forms.length+' 条公式'));
chk('README 条数出现>=3', (readme.split(String(forms.length)).length-1)>=3);
chk('README 节数=实际', readme.includes(help.length+' 个 help 节'));
console.log('通过 '+pass+'，失败 '+fail);
process.exit(0);