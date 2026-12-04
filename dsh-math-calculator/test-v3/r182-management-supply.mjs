// r182-management-supply.mjs —— A3 管理幅度 + A4 供应链瓶颈配方守护
// 守护 4 条新公式（supervision_load / bottleneck_capacity / bottleneck_share / ramp_up_time）
// + 模型链 supply-chain + help 配方 recipe-management / recipe-supply-chain
// 手算锚点 + 成对缺参断言 + pipeline 端到端 + 悬空校验。
process.env.DSH_MATH_CALC_LOG = "off";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const home = "D:/0cengxu/5/.scratch/tmp/home-r182-" + Date.now();
mkdirSync(home, { recursive: true });
process.env.DSH_MATH_CALC_HOME = home;
const root = "D:/0cengxu/5/dsh-math-calculator";
await import(pathToFileURL(join(root, "lib/index.js")).href);
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, "lib/tool.js")).href);
const run = (args) => tool.execute(args, {});
let pass = 0;
const fails = [];
function check(name, ok, extra) {
  if (ok) { pass++; } else { fails.push(name + (extra !== undefined ? " :: " + String(extra) : "")); }
}
const F = JSON.parse(readFileSync(join(root, "src/data/formulas.json"), "utf8"));
const H = JSON.parse(readFileSync(join(root, "src/data/help.json"), "utf8"));
const MC = JSON.parse(readFileSync(join(root, "src/data/model-chains.json"), "utf8"));
const idSet = new Set(F.map((x) => x.id));
const byId = (id) => F.find((x) => x.id === id);
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// 一、静态：4 条新公式存在且字段齐全
for (const id of ["supervision_load", "bottleneck_capacity", "bottleneck_share", "ramp_up_time"]) {
  const e = byId(id);
  check("公式存在 " + id, !!e);
  check("公式字段 " + id, !!e && !!e.name && (e.desc || "").length > 20 && !!e.unit, e && e.unit);
}
check("公式库 ≥918 条", F.length >= 918, F.length);
check("help ≥76 节", H.length >= 76, H.length);

// 二、手算锚点
let r = await run({ operation: "formula", formula: "supervision_load", params: { direct_reports: 12, max_span: 6 } });
check("supervision_load(12,6)=2", r.ok && near(r.value.result, 2, 1e-12), JSON.stringify(r.value));
r = await run({ operation: "formula", formula: "bottleneck_capacity", params: { process_1: 10, process_2: 20, process_3: 30 } });
check("bottleneck_capacity(10,20,30)=10", r.ok && near(r.value.result, 10, 1e-12), JSON.stringify(r.value));
r = await run({ operation: "formula", formula: "bottleneck_share", params: { bottleneck: 10, process_1: 10, process_2: 20, process_3: 30 } });
check("bottleneck_share(10,10,20,30)=1/6", r.ok && near(r.value.result, 1 / 6, 1e-12), JSON.stringify(r.value));
r = await run({ operation: "formula", formula: "ramp_up_time", params: { target_factor: 0.9, rate: 0.5 } });
check("ramp_up_time(0.9,0.5)=ln(10)", r.ok && near(r.value.result, 4.605170185988092, 1e-9), JSON.stringify(r.value));

// 三、成对缺参：该拒的拒
r = await run({ operation: "formula", formula: "supervision_load", params: { max_span: 6 } });
check("supervision_load 缺 direct_reports 报 missing_params", r.ok === false && r.error && r.error.type === "missing_params", r.error && r.error.type);
r = await run({ operation: "formula", formula: "bottleneck_capacity", params: { process_1: 10, process_2: 20 } });
check("bottleneck_capacity 缺 process_3 报 missing_params", r.ok === false && r.error && r.error.type === "missing_params", r.error && r.error.type);
r = await run({ operation: "formula", formula: "ramp_up_time", params: { rate: 0.5 } });
check("ramp_up_time 缺 target_factor 报 missing_params", r.ok === false && r.error && r.error.type === "missing_params", r.error && r.error.type);

// 四、pipeline 端到端：三工序 → 瓶颈占比 → 达产时间，成对无警告
const steps = [
  { as: "p1", op: "evaluate", args: { expression: "10" } },
  { as: "p2", op: "evaluate", args: { expression: "20" } },
  { as: "p3", op: "evaluate", args: { expression: "30" } },
  { as: "bc", op: "formula", args: { formula: "bottleneck_capacity", params: { process_1: "{{p1.value}}", process_2: "{{p2.value}}", process_3: "{{p3.value}}" } } },
  { as: "sh", op: "formula", args: { formula: "bottleneck_share", params: { bottleneck: "{{bc.value.result}}", process_1: "{{p1.value}}", process_2: "{{p2.value}}", process_3: "{{p3.value}}" } } },
  { as: "ru", op: "formula", args: { formula: "ramp_up_time", params: { target_factor: 0.9, rate: 0.5 } } },
];
r = await run({ operation: "pipeline", workflow: steps });
check("供应链 pipeline ok", r.ok, JSON.stringify(r.error || ""));
if (r.ok) {
  const st = (r.value.steps || []);
  const bc = st.find((s) => s.step === "bc");
  const sh = st.find((s) => s.step === "sh");
  check("bc 步结果=10", !!bc && near(bc.value.result, 10, 1e-12), bc && bc.value);
  check("sh 步结果=1/6", !!sh && near(sh.value.result, 1 / 6, 1e-12), sh && sh.value);
  check("pipeline 无口径警告", (r.value.warnings || []).length === 0, JSON.stringify(r.value.warnings));
}

// 五、模型链 supply-chain：存在、3 步、0 悬空
const chain = MC.chains.find((c) => c.id === "supply-chain");
check("模型链 supply-chain 存在", !!chain);
if (chain) {
  check("supply-chain 3 步", chain.steps.length === 3, chain.steps.length);
  const missing = chain.steps.filter((s) => s.op === "formula" && s.formula && !idSet.has(s.formula)).map((s) => s.formula);
  check("supply-chain 0 悬空", missing.length === 0, JSON.stringify(missing));
  check("supply-chain 含 bottleneck_capacity", chain.steps.some((s) => s.formula === "bottleneck_capacity"));
  check("supply-chain 含 ramp_up_time", chain.steps.some((s) => s.formula === "ramp_up_time"));
}

// 六、help 配方：recipe-management / recipe-supply-chain
for (const key of ["recipe-management", "recipe-supply-chain"]) {
  const e = H.find((x) => x.key === key);
  check("help 配方 " + key, !!e);
  if (e) {
    const body = e.body || "";
    check("help 配方 " + key + " 含 pipeline/workflow", body.includes("pipeline") || body.includes("workflow"));
    check("help 配方 " + key + " 含 value.result 取数规则", body.includes("value.result"));
  }
}

// 七、A3 复用 span_of_control（不重复造），与 supervision_load 互补
check("span_of_control 已存在（A3 复用）", !!byId("span_of_control"));
const sl = byId("supervision_load");
const sc = byId("span_of_control");
if (sl && sc) {
  check("supervision_load desc 点名 span_of_control", (sl.desc || "").includes("span_of_control"));
  check("span_of_control desc 点名 supervision_load", (sc.desc || "").includes("supervision_load"));
}

console.log("通过 " + pass + "，失败 " + fails.length);
if (fails.length) console.log(fails.join(String.fromCharCode(10)));
process.exit(0);