// test-v3/r211-questions-coverage.mjs
// 世界推演 P3：逐问扫描 questions.json 的「答案关键词是否真的出现在输出里」。
// 判据：不是「调用成功」，而是「答案关键词出现在 result/notice/value 文本中」。
// 统计行口径「通过 X，失败 Y」：X=完成判定的问数，Y=调用本身出错（抛异常/无法判定）的问数。
// 覆盖率（命中/未命中）单列一行，不计入通过/失败。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DSH_MATH_CALC_LOG = 'off';
const home = mkdtempSync(join(tmpdir(), 'qcov-'));
process.env.DSH_MATH_CALC_HOME = home;

const ROOT = 'D:/0cengxu/5/dsh-math-calculator';
await import(pathToFileURL(join(ROOT, 'lib/index.js')).href);
const { mathExecuteTool } = await import(pathToFileURL(join(ROOT, 'lib/tool.js')).href);

const fixture = JSON.parse(readFileSync(join(ROOT, 'test-v3/fixtures/questions.json'), 'utf8'));
const questions = fixture.questions;

function outputText(r) {
  const parts = [];
  if (typeof r.result === 'string') parts.push(r.result);
  if (r.notice) parts.push(String(r.notice));
  if (r.value !== undefined) parts.push(safeStringify(r.value));
  if (r.error) parts.push(String(r.error));
  return parts.join('\n');
}
function safeStringify(x) {
  try { return JSON.stringify(x); } catch { return String(x); }
}

let judged = 0, errored = 0, hit = 0;
const rows = [];
for (const q of questions) {
  let ok = false, threw = false, text = '';
  try {
    const r = await mathExecuteTool.execute({ operation: q.operation, ...q.args }, {});
    text = outputText(r);
    judged++;
    ok = q.keywords.some(k => text.includes(k));
    if (ok) hit++;
  } catch (e) {
    threw = true; errored++;
    text = 'CALL_ERROR: ' + String(e && e.message || e);
  }
  rows.push({ id: q.id, layer: q.layer, question: q.question, kw: q.keywords.join('/'), hit: ok, threw, text: text.slice(0, 60).replace(/\n/g, ' ') });
}

const byLayer = {};
for (const r of rows) {
  const l = r.layer;
  if (!byLayer[l]) byLayer[l] = { total: 0, hit: 0 };
  byLayer[l].total++;
  if (r.hit) byLayer[l].hit++;
}

console.log('id | 层 | 问题 | 关键词 | 命中');
for (const r of rows) console.log(`${r.id} | ${r.layer} | ${r.question} | ${r.kw} | ${r.hit ? '命中' : '未命中'}`);
console.log('');
console.log('分层覆盖：');
for (const [l, v] of Object.entries(byLayer)) console.log(`  ${l}：${v.hit}/${v.total}`);
console.log('');
console.log(`覆盖：命中 ${hit} / ${questions.length}（未命中 ${questions.length - hit}）`);
console.log(`通过 ${judged}，失败 ${errored}`);
if (errored > 0) {
  console.log('调用出错项：');
  for (const r of rows) if (r.threw) console.log(`  ${r.id}：${r.text}`);
  process.exit(1);
}
