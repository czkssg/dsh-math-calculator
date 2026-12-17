/**
 * 插件入口：注册 math_execute + 系统提示注入 + agent 提醒钩子。
 *
 * 阶段 2 起：老工具实现、自动建表、UI 后端路由都已删除。
 * 保留提醒钩子——它决定「模型会不会想起用这个插件」，是插件价值的一部分。
 *
 * @module dsh-math-calculator/index
 */

import { createHash } from "node:crypto"
import { mathExecuteTool, bindLegacy, setToolContext } from "./tool.js"
import { createMathEngineService, MATH_ENGINE_SERVICE } from "./service.js"
import { buildSystemPromptSection, setPromptMode } from "./awareness.js"
import {
  buildReminderMessage,
  DEFAULT_DETECTOR_CONFIG,
  detectMathNeed,
  recordPrompt,
  shouldPromptNow,
  type DetectorConfig,
} from "./detector.js"
import { ensureKernelRuntime, runtimePythonPath } from "./features/kernel/runtime.js"
import { KERNEL_RUNTIME } from "./features/kernel/runtime-manifest.js"
import { runLogEnabled, writeDiagLog } from "./core/run-log.js"

const PLUGIN_NAME = "dsh-math-calculator"
const TOOL_NAME = "math_execute"

/**
 * NFR-4：chat 特化开关，默认开。
 *
 * 设 DSH_MATH_CALC_CHAT_SPECIALIZATION=0 可整体回退：chat 预设下不再静音
 * detector 提醒（即回到非特化行为）。默认开启，符合「可回退开关默认开」。
 */
const chatSpecialization = process.env["DSH_MATH_CALC_CHAT_SPECIALIZATION"] !== "0"
/** FR-2：DSH_MATH_CALC_PROMPT_MODE 是否被显式设过（显式设置优先于 chat 预设默认静音）。 */
let promptModeExplicit = false

let ctxRef: any = null
let detectorConfig: Partial<DetectorConfig> = {}

/**
 * 提醒消息的 source.kind。
 *
 * 必须带插件命名空间：宿主用它区分「插件注入」与真人发言，
 * 下游 session-reference、日志分析也靠它溯源。
 */
const INJECT_SOURCE_KIND = "dsh-math-calculator:reminder"

/** 注入路径的日志前缀。任何失败都必须留痕，不许静默吞掉。 */
const INJECT_LOG_PREFIX = "[dsh-math-calculator][injection] "

/**
 * 注入路径统一留痕。
 *
 * 为什么必须打日志：「对话莫名卡住/莫名没提醒」是这类插件最难排查的故障，
 * 而 `catch { return { kind: "reject" } }` 会让它彻底无线索。
 *
 * @param level - 日志级别
 * @param code - 机器可读的事件码
 * @param detail - 附加信息（错误对象或任意值）
 */
function injectionLog(level: "debug" | "info" | "warn" | "error", code: string, detail?: unknown): void {
  // D1：日志全关（DSH_MATH_CALC_LOG=off）时本通道整体静默，含 warn/error；
  // 只有显式开日志才留痕，避免「关掉日志却仍往控制台刷」的半关状态。
  if (!runLogEnabled()) return
  const tail =
    detail === undefined
      ? ""
      : " " +
        (detail instanceof Error
          ? detail.message
          : typeof detail === "string"
            ? detail
            : JSON.stringify(detail))
  const line = INJECT_LOG_PREFIX + code + tail
  // 控制台是人可见提醒的通道，同时落盘：事后排查「对话莫名卡住」才有线索。
  if (level === "error") console.error(line)
  else if (level === "warn") console.warn(line)
  else if (level === "debug") console.debug(line)
  else console.info(line)
  writeDiagLog({ source: "injection", level, message: line })
}

/**
 * 宿主是否已请求中止。每个 await 之后都要重新问一次——
 * 否则中止后的快照仍会被交回去，等于「用户已经取消了，插件还在写」。
 *
 * @param payload - pre-step 载荷
 * @returns 已中止返回 true
 */
function aborted(payload: any): boolean {
  try {
    return payload?.signal?.aborted === true
  } catch {
    return false
  }
}

/**
 * 取一条消息的纯文本（字符串或块数组两种形态）。
 *
 * @param message - 任意消息对象
 * @returns 文本；取不到返回空串
 */
function messageText(message: any): string {
  if (!message || typeof message !== "object") return ""
  const content = message.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((block: any) => block && block.type === "text")
    .map((block: any) => String(block.text ?? ""))
    .join("\n")
}

/**
 * 统计一批消息里「本插件已注入过几次、累计多少字符」。
 *
 * 幂等判据必须来自**已提交历史**，不能只看进程内 Map：
 * 内存态随宿主重启清空，于是「每会话最多 3 次」实际变成「每进程最多 3 次」，
 * 长会话被反复提醒、日志持续膨胀而用户毫无感知（2026-12-01 实测 25 条记录 = 跨 7 个时段约 8 轮）。
 *
 * @param messages - 历史消息（完整上下文最佳）
 * @returns 已注入条数与累计字符
 */
function injectionUsage(messages: any[]): { count: number; chars: number } {
  let count = 0
  let chars = 0
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const kind = message.source && message.source.kind
    if (kind !== INJECT_SOURCE_KIND) continue
    count += 1
    chars += messageText(message).length
  }
  return { count, chars }
}

/**
 * 内容哈希，写进 source.revision。
 *
 * 用途：同一条提醒重复出现时可判等、可去重，日志里也能看出「哪一版文案」。
 *
 * @param text - 提醒正文
 * @returns 12 位十六进制摘要
 */
function revisionOf(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex").slice(0, 12)
}

/**
 * 宿主 createUserMessage 的懒加载句柄。
 *
 * `undefined` = 还没试过；`null` = 试过拿不到（此后一律走降级，不再重试）。
 * 消息形状必须由宿主构造：role 与 id 由宿主补齐，插件不可能写错——
 * 这正是这条纪律的意义（手写形状已致 3 次事故）。
 */
let createUserMessageRef: ((input: any) => any) | null | undefined = undefined

/**
 * 取宿主的 createUserMessage；拿不到返回 null（调用方据此降级，不阻断对话）。
 *
 * @returns 构造函数或 null
 */
async function hostCreateUserMessage(): Promise<((input: any) => any) | null> {
  if (createUserMessageRef !== undefined) return createUserMessageRef
  try {
    const mod: any = await import("@deepseek-ai/dsh-llm")
    createUserMessageRef =
      mod && typeof mod.createUserMessage === "function" ? mod.createUserMessage : null
  } catch (error) {
    injectionLog("warn", "host-create-user-message-unavailable", error)
    createUserMessageRef = null
  }
  if (createUserMessageRef === null) {
    injectionLog(
      "error",
      "injection-degraded-to-section",
      "拿不到宿主 createUserMessage：主动提醒降级为 systemPrompt 静态提示（不写任何消息）",
    )
  }
  return createUserMessageRef ?? null
}

/**
 * 读一个**可选**宿主服务（cordis 明文的读法是 ctx.get；桩环境退回属性访问）。
 *
 * @param ctx - 插件上下文
 * @param name - 服务名
 * @returns 服务实例或 undefined
 */
function optionalService(ctx: any, name: string): any {
  try {
    if (ctx && typeof ctx.get === "function") return ctx.get(name)
  } catch {
    /* 未注册的服务：ctx.get 也可能抛错，按“没有”处理 */
  }
  try {
    return ctx ? ctx[name] : undefined
  } catch {
    return undefined
  }
}

/**
 * 读取当前 Agent 实际挂载的预设 id（FR-3 判定「现在是不是 chat」用）。
 *
 * 口径：取**当前 Agent 上下文**经 agentPresets 注册表的 composedPreset，
 * 而非会话记录的 presetForSession——前者是「当前挂载」，后者是「历史记录」。
 * FR-3 要判断的是「这一轮实际跑在哪个预设下」，所以用 composedPreset。
 *
 * @param agent - pre-step 载荷里的 agent（含 ctx）
 * @returns 预设 id（如 "chat"），取不到返回 null
 */
function currentPresetId(agent: any): string | null {
  try {
    const agentCtx = agent?.ctx ?? agent
    const presets = optionalService(agentCtx, "agentPresets")
    if (!presets || typeof presets.composedPreset !== "function") return null
    const id = presets.composedPreset(agentCtx)
    return typeof id === "string" ? id : null
  } catch {
    return null
  }
}

/**
 * 插件入口：注册工具 → 系统提示注入 → agent 提醒钩子。
 * 每一步独立 try/catch：任何一步失败都不能让插件判为未激活（否则工具注册不上）。
 *
 * @param ctx - cordis 插件上下文
 */
export function apply(ctx: any): void {
  if (!ctx || typeof ctx.tools?.register !== "function") {
    throw new Error(PLUGIN_NAME + ": 宿主未提供 tools 服务，无法注册 " + TOOL_NAME)
  }
  ctxRef = ctx
  setToolContext(ctx)

  // ── FR-2：教学提示档位按环境变量初始化（off/brief/full，缺省 brief）──
  // awareness.ts 已实现三档与 setPromptMode/getPromptMode，这里补上运行期入口：
  // DSH_MATH_CALC_PROMPT_MODE=off 可整体关掉教学提示，=full 拉满教学密度，
  // 缺省走 brief（既有默认）。非法值不切换，保持缺省，避免误伤。
  try {
    const raw = process.env["DSH_MATH_CALC_PROMPT_MODE"]
    if (raw === "off" || raw === "brief" || raw === "full") {
      setPromptMode(raw)
      promptModeExplicit = true
      injectionLog("info", "prompt-mode-init", { mode: raw })
    }
  } catch (error) {
    injectionLog("warn", "prompt-mode-init-failed", error)
  }

  ctx.tools.register(mathExecuteTool)

  /**
   * 程序化门面：mathEngine 服务（其他插件用 ctx.get('mathEngine') 调用）。
   * 不经过工具流水线、不写会话；失败不影响工具注册（服务不是核心）。
   */
  try {
    if (typeof ctx.provide === "function") ctx.provide(MATH_ENGINE_SERVICE, createMathEngineService())
  } catch {
    /* 桩环境/旧版 cordis 没有 provide：忽略 */
  }

  // ── 第三层提醒：实时检测模型「思维中的计算需求」──
  //
  // 用 agent/pre-step 钩子：它在模型发起请求前介入，
  // 能通过 { kind: 'enter', messages } 往对话里插入提醒消息。
  //
  // 之所以需要这一层：系统提示注入是「被动提醒」，模型可能读而不采；
  // 这一层是「主动询问」——检测到用户消息里有大量数字或数学运算时，
  // 直接把提醒放进消息流。
  //
  // 注入纪律（docs/注入红线.md 的 M1–M12）：
  //   M1  消息一律由宿主 createUserMessage 构造 —— role/id 不由本插件写；
  //   M2  source.kind 带插件命名空间；M3 source.revision 带内容哈希；
  //   M4  幂等判据来自已提交历史，重启后不重放；
  //   M5  只在 enter 且 messages 非空时注入；M6 每个 await 后复查 abort；
  //   M7  任何失败都留痕；M8 双预算（次数 + 累计字符）；
  //   M9  文案不自称系统消息；M10 总开关关闭时不注册钩子；
  //   M11 失败降级到 systemPrompt 静态提示，绝不阻断对话。
  const injectionEnabled = process.env["DSH_MATH_CALC_NO_INJECT"] !== "1"
  if (injectionEnabled) {
    try {
      const ctxAny = ctx as any
      if (typeof ctxAny.on === "function") {
        ctxAny.on("agent/pre-step", async (payload: any, next: () => Promise<any>) => {
          let decided: any = null
          try {
            const decision = await next()
            decided = decision
            if (!decision || decision.kind !== "enter") return decision
            if (aborted(payload)) {
              injectionLog("info", "skipped-aborted-after-next")
              return decision
            }
            const messages = Array.isArray(decision.messages) ? decision.messages : []
            if (messages.length === 0) return decision

            // 取最后一条用户消息的文本
            const lastUser = [...messages].reverse().find((m: any) => m && m.role === "user")
            if (!lastUser) return decision
            const text = messageText(lastUser)
            if (text.trim() === "") return decision

            // 会话标识：优先用 sessionId，退化为 agent 标识
            const sessionKey = String(
              payload?.agent?.sessionId ?? payload?.agent?.id ?? payload?.sessionId ?? "default",
            )
            const step = typeof payload?.step === "number" ? payload.step : 0

            // 本会话是否已用过插件。
            //
            // ⚠️ 必须看**结构化的工具调用痕迹**，绝不能看文本里有没有 "math_execute"。
            // 曾经写成 `content.includes('math_execute')`，而我们的系统提示每轮注入、
            // 且必然包含这个词 —— 于是 toolUsed 恒为 true，检测器从第一轮之后永久静默，
            // 主动提醒的命中率归零（检测器本身命中率其实有 72%）。
            // 另外「用户问 math_execute 怎么用」也会被误判成「已用过」。
            //
            // 三种真实形态都算用过：
            //   · OpenAI 风格：assistant 消息带 tool_calls 数组
            //   · Anthropic 风格：content 数组里有 type === 'tool_use' 的块
            //   · 工具结果消息：role === 'tool'
            const toolUsedInSession = messages.some((m: any) => {
              if (!m || typeof m !== "object") return false
              if (m.role === "tool") return true
              if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) return true
              if (Array.isArray(m.content)) {
                return m.content.some(
                  (block: any) => block && typeof block === "object" && block.type === "tool_use",
                )
              }
              return false
            })

            // 双预算：先按**已提交历史**统计，再叠加内存态（取较大者）。
            const merged: DetectorConfig = { ...DEFAULT_DETECTOR_CONFIG, ...detectorConfig }
            const fromHistory = injectionUsage(messages)
            const budgetCount = Math.max(fromHistory.count, 0)
            const budgetChars = Math.max(fromHistory.chars, 0)
            if (budgetCount >= merged.maxPromptsPerSession) {
              injectionLog("info", "skipped-count-budget", { count: budgetCount })
              return decision
            }
            if (budgetChars >= merged.maxCharsPerSession) {
              injectionLog("info", "skipped-char-budget", { chars: budgetChars })
              return decision
            }

            // FR-3：chat 预设下 detector 主动提醒整体静音。
            // 口径取「当前挂载」的 composedPreset；NFR-4 开关可整体回退，
            // 取不到预设时不静音（保守：不误伤未挂预设的非 chat 会话）。
            if (chatSpecialization) {
              const preset = currentPresetId(payload?.agent)
              if (preset === "chat") {
                injectionLog("info", "skipped-chat-preset", { preset })
                return decision
              }
            }

            const detection = shouldPromptNow(sessionKey, text, step, toolUsedInSession, detectorConfig)
            if (!detection.shouldPrompt) return decision
            if (aborted(payload)) {
              injectionLog("info", "skipped-aborted-before-build")
              return decision
            }

            const reminderText = buildReminderMessage(detection)
            const createUserMessage = await hostCreateUserMessage()
            if (aborted(payload)) {
              injectionLog("info", "skipped-aborted-after-host-lookup")
              return decision
            }
            if (createUserMessage === null) {
              // M11：拿不到宿主构造函数就降级到 systemPrompt 静态提示，不写消息、不阻断。
              return decision
            }

            const reminder = createUserMessage({
              content: [{ type: "text", text: reminderText }],
              source: { kind: INJECT_SOURCE_KIND, revision: revisionOf(reminderText) },
            })
            recordPrompt(sessionKey, step)
            if (aborted(payload)) {
              injectionLog("info", "skipped-aborted-before-return")
              return decision
            }
            injectionLog("info", "injected", { chars: reminderText.length, revision: revisionOf(reminderText) })

            return {
              ...decision,
              messages: [...messages, reminder],
            }
          } catch (error) {
            // M7：留痕；M11：绝不因为提醒失败去 reject 整个 step。
            injectionLog("error", "pre-step-failed", error)
            if (decided !== null) return decided
            try {
              return await next()
            } catch (innerError) {
              injectionLog("error", "pre-step-next-failed", innerError)
              return { kind: "reject" }
            }
          }
        })
      }
    } catch (error) {
      /* 宿主不支持 agent/pre-step 时跳过这一层（静态提示仍在） */
      injectionLog("warn", "pre-step-hook-unavailable", error)
    }
  }

  // ── 系统提示注入：每轮带一句「有这个插件」，解决「对话长了忘记」──
  const systemPrompt = optionalService(ctx, "systemPrompt")
  if (systemPrompt && typeof systemPrompt.section === "function") {
    try {
      systemPrompt.section({
        name: "math-calculator",
        order: 180,
        // FR-2：chat 预设下教学提示默认不常驻（返回空串，教学内容改走 help 按需查）；
        // 显式设置 DSH_MATH_CALC_PROMPT_MODE（brief/full/off）优先；取不到预设时按既有默认。
        // 宿主以 context.agent / context.scope 传入当前 Agent（assembleContextFor）。
        text: (context?: any) => {
          try {
            if (!promptModeExplicit && chatSpecialization && currentPresetId(context?.agent ?? context?.scope) === "chat") return ""
          } catch {
            /* 取不到预设按默认档 */
          }
          return buildSystemPromptSection()
        },
      })
    } catch {
      /* 注入失败不影响工具 */
    }
  }

  // ── 内置 Python 内核：启用时后台准备（仅 Windows x64，首启自动下载 ~60MB）──
  // 分发见 docs/内置内核分发.md：平台限 win-x64、来源本插件 GitHub Releases、
  // DSH_MATH_CALC_AUTO_FETCH=0 可关闭、DSH_MATH_CALC_RUNTIME_DIR 可指定现成目录。
  // 下载前、成功、失败各给一条用户可见提醒——下载不允许静默。
  void (async () => {
    try {
      if (runtimePythonPath() !== null) return /* 已就绪，静默 */
      if (process.platform !== "win32" || process.arch !== "x64") return
      if (process.env["DSH_MATH_CALC_AUTO_FETCH"] === "0") {
        injectionLog("info", "kernel.fetch-skipped", "[dsh-math-calculator] 已按 DSH_MATH_CALC_AUTO_FETCH=0 跳过内置内核下载（将回退系统 Python 或内置能力）。")
        return
      }
      const sizeMb = Math.round(KERNEL_RUNTIME.size / 1048576)
      injectionLog(
        "warn",
        "kernel.download-start",
        "[dsh-math-calculator] 首次启用：正在后台下载内置 Python 内核（约 " +
          String(sizeMb) +
          " MB，来源本插件 GitHub Releases）。下载完成前不影响插件其它功能；如需取消，设 DSH_MATH_CALC_AUTO_FETCH=0 并重启。",
      )
      const result = await ensureKernelRuntime()
      if (result.status === "installed") {
        injectionLog("warn", "kernel.installed", "[dsh-math-calculator] 内置 Python 内核已就绪：" + String(result.python))
      } else if (result.status === "disabled" || result.status === "unsupported") {
        injectionLog("info", "kernel.disabled", "[dsh-math-calculator] 未启用内置内核：" + String(result.error))
      } else if (result.status === "failed") {
        injectionLog("warn", "kernel.download-failed", "[dsh-math-calculator] 内置内核下载失败，已回退系统 Python / 内置能力：" + String(result.error))
      }
    } catch (error) {
      injectionLog("warn", "kernel.prepare-error", "[dsh-math-calculator] 内置内核准备过程出错（已忽略）：" + (error instanceof Error ? error.message : String(error)))
    }
  })()
}

/** cordis 插件名：必须与 package.json 的 name 一致（宿主用它去重与排序）。 */
export const name = PLUGIN_NAME

/** 必需服务：只有 tools（其它服务一律走 optionalService）。 */
export const inject = ["tools"]

export { mathExecuteTool }

export default { name, inject, apply, mathExecuteTool }

/** 老入口已移除：dispatch 未覆盖的路径直接报 internal。 */
bindLegacy(
  () => {
    throw new Error("这个 operation 没有可用实现（dispatch 未覆盖）")
  },
  (error: unknown) => ({
    type: "internal",
    message: error instanceof Error ? error.message : String(error),
  }),
)
