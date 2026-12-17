/**
 * r192 · 计数守卫与公式网同步守护
 *
 * 覆盖：
 *   1. 真源计数（运行时 operation enum、help、formulas、model-chains、systems）与脚本输出一致；
 *   2. 文档、技能索引、formula-web 派生快照与真源一致；
 *   3. 临时副本中故意改错一处（派生 meta、真源条数、README、校正行）必须 fail-closed。
 *
 * 环境：不联网；lib 需已构建（npm run build）。
 */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const script = join(root, 'scripts', 'sync-counts.mjs')
const libPath = join(root, 'lib', 'tool.js')

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

function runCli(args) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' })
  return { status: r.status, out: String(r.stdout || '') + String(r.stderr || '') }
}

const tmp = mkdtempSync(join(tmpdir(), 'dsh-r192-'))
try {
  const mod = await import(pathToFileURL(libPath).href)
  const enumValues = mod.mathExecuteTool?.parameters?.properties?.operation?.enum
  const formulas = JSON.parse(readFileSync(join(root, 'src/data/formulas.json'), 'utf8'))
  const help = JSON.parse(readFileSync(join(root, 'src/data/help.json'), 'utf8'))
  const chainsDoc = JSON.parse(readFileSync(join(root, 'src/data/model-chains.json'), 'utf8'))
  const systemsDoc = JSON.parse(readFileSync(join(root, 'src/data/systems.json'), 'utf8'))
  const web = JSON.parse(readFileSync(join(root, 'src/data/formula-web.json'), 'utf8'))
  const chains = Array.isArray(chainsDoc) ? chainsDoc : chainsDoc.chains
  const systems = Array.isArray(systemsDoc) ? systemsDoc : systemsDoc.systems
  const mains = formulas.filter((f) => f.aliasOf === undefined).length
  const aliases = formulas.filter((f) => f.aliasOf !== undefined).length

  assert('运行时 operation enum 为数组且 69 个', Array.isArray(enumValues) && enumValues.length === 69, String(enumValues && enumValues.length))
  assert('真源：help 81 节', help.length === 81, String(help.length))
  assert('真源：formulas 1081 条（主公式 1052 + 别名 29）', formulas.length === 1081 && mains === 1052 && aliases === 29, [formulas.length, mains, aliases].join('/'))
  assert('真源：model-chains 19 条、systems 28 条', chains.length === 19 && systems.length === 28, chains.length + '/' + systems.length)

  const okRun = runCli(['--check', '--json'])
  const okJson = JSON.parse(okRun.out.slice(okRun.out.indexOf('{')))
  assert('--check 退出码 0', okRun.status === 0, okRun.out.slice(0, 200))
  assert('--check 输出真源与运行时一致', okJson.ok === true && okJson.truth.operation === enumValues.length
    && okJson.truth.help === help.length && okJson.truth.formulas === formulas.length
    && okJson.truth.chains === chains.length && okJson.truth.systems === systems.length, okRun.out.slice(0, 300))

  assert('formula-web meta 与真源一致（formulas/主公式/别名/链）',
    web.meta.formulas === formulas.length && web.meta.mainFormulas === mains
    && web.meta.aliasCount === aliases && web.meta.chainCount === systems.length,
    JSON.stringify({ formulas: web.meta.formulas, mainFormulas: web.meta.mainFormulas, aliasCount: web.meta.aliasCount, chainCount: web.meta.chainCount }))

  const opsRef = readFileSync(join(root, 'skills/world-deduction/reference/operations.md'), 'utf8')
  const helpRef = readFileSync(join(root, 'skills/world-deduction/reference/help-index.md'), 'utf8')
  const formRef = readFileSync(join(root, 'skills/world-deduction/reference/formulas-index.md'), 'utf8')
  assert('技能索引计数与真源一致',
    opsRef.includes('共 ' + enumValues.length + ' 个') && helpRef.includes('共 ' + help.length + ' 节') && formRef.includes('共 ' + formulas.length + ' 条公式'),
    [opsRef.split('\n')[2], helpRef.split('\n')[2], formRef.split('\n')[2]].join(' | '))

  const plan = readFileSync(join(root, 'docs/公式扩展工作计划_2026-12-08.md'), 'utf8')
  const netplan = readFileSync(join(root, 'docs/公式网联动与候选半自动化_方案_2026-12-07.md'), 'utf8')
  assert('计划文档有当前计数校正行', plan.includes('计数校正（2026-12-17，真源为准）：operation 69 · help 81 节 · formulas 1081 条 · chains 19 条'))
  assert('方案文档有当前计数校正行', netplan.includes('计数校正（2026-12-17，真源为准）：operation 69 · help 81 节 · formulas 1081 条 · chains 19 条'))
  assert('方案文档 operation 表格已校正', netplan.includes('| src/dispatch.ts:201 | 69 个 operation') && !netplan.includes('| src/dispatch.ts:201 | 64 个 operation |'))

  // 临时副本：复制校验涉及的输入，故意改错必须 fail-closed
  cpSync(join(root, 'src/data/formulas.json'), join(tmp, 'src/data/formulas.json'))
  cpSync(join(root, 'src/data/help.json'), join(tmp, 'src/data/help.json'))
  cpSync(join(root, 'src/data/model-chains.json'), join(tmp, 'src/data/model-chains.json'))
  cpSync(join(root, 'src/data/systems.json'), join(tmp, 'src/data/systems.json'))
  cpSync(join(root, 'src/data/formula-web.json'), join(tmp, 'src/data/formula-web.json'))
  cpSync(join(root, 'README.md'), join(tmp, 'README.md'))
  cpSync(join(root, 'docs/公式扩展工作计划_2026-12-08.md'), join(tmp, 'docs/公式扩展工作计划_2026-12-08.md'))
  cpSync(join(root, 'docs/公式网联动与候选半自动化_方案_2026-12-07.md'), join(tmp, 'docs/公式网联动与候选半自动化_方案_2026-12-07.md'))
  mkdirSync(join(tmp, 'skills/world-deduction/reference'), { recursive: true })
  for (const name of ['operations.md', 'help-index.md', 'formulas-index.md']) {
    cpSync(join(root, 'skills/world-deduction/reference', name), join(tmp, 'skills/world-deduction/reference', name))
  }
  const tmpArgs = ['--check', '--root=' + tmp, '--lib=' + libPath]
  const copyOk = runCli(tmpArgs)
  assert('临时副本 --check 放行', copyOk.status === 0, copyOk.out.slice(0, 200))

  const webPath = join(tmp, 'src/data/formula-web.json')
  const webCopy = JSON.parse(readFileSync(webPath, 'utf8'))
  webCopy.meta.mainFormulas -= 1
  writeFileSync(webPath, JSON.stringify(webCopy))
  const badMeta = runCli(tmpArgs)
  assert('派生 meta 改错 → 拒绝并点名 mainFormulas', badMeta.status !== 0 && badMeta.out.includes('mainFormulas'), badMeta.out.slice(0, 240))
  writeFileSync(webPath, readFileSync(join(root, 'src/data/formula-web.json')))

  const fPath = join(tmp, 'src/data/formulas.json')
  const fCopy = JSON.parse(readFileSync(fPath, 'utf8'))
  fCopy.pop()
  writeFileSync(fPath, JSON.stringify(fCopy))
  const badFormula = runCli(tmpArgs)
  assert('真源少一条公式 → 与索引/文档不一致被拒', badFormula.status !== 0 && badFormula.out.includes('formulas'), badFormula.out.slice(0, 240))
  writeFileSync(fPath, readFileSync(join(root, 'src/data/formulas.json')))

  const readmePath = join(tmp, 'README.md')
  const readme = readFileSync(readmePath, 'utf8')
  const badReadme = readme.replace('69 个 operation', '68 个 operation')
  writeFileSync(readmePath, badReadme)
  const badReadmeRun = runCli(tmpArgs)
  assert('README 写错 operation 数 → 被拒并点名 README', badReadmeRun.status !== 0 && badReadmeRun.out.includes('README 声明的 operation'), badReadmeRun.out.slice(0, 240))
  writeFileSync(readmePath, readme)

  const planPath = join(tmp, 'docs/公式扩展工作计划_2026-12-08.md')
  const planCopy = readFileSync(planPath, 'utf8')
  writeFileSync(planPath, planCopy.replace('help 81 节', 'help 80 节'))
  const badDoc = runCli(tmpArgs)
  assert('校正行写错 help 数 → 被拒', badDoc.status !== 0 && badDoc.out.includes('当前计数校正行 help'), badDoc.out.slice(0, 240))
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log('通过 ' + pass + '，失败 ' + fails.length)
for (const item of fails) console.log('  FAIL ' + item)
process.exit(fails.length === 0 ? 0 : 1)
