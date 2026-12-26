import { History } from "./history"
import { audit } from "./audit"
import { posix } from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { classify, type Generate } from "./classify"
import { check, linkedPath } from "./rules"

type Deps = {
  cwd: string
  users: (sessionID: string) => Promise<string[]>
  generate?: Generate
  env?: Record<string, string | undefined>
  history?: () => string[]
  signal?: AbortSignal
}

type Decision = {
  sessionID: string
  action: string
  resources: string[]
  tool?: string
  input?: string
  effect: string
  rule?: string
  message?: string
}

const MAX_DENIES = 3

export const parseModel = (spec: unknown) => {
  if (typeof spec !== "string") return
  const [path, variant] = spec.trim().split("#")
  const [providerID, ...rest] = path.split("/")
  const id = rest.join("/")
  return providerID && id ? { providerID, id, ...(variant ? { variant } : {}) } : undefined
}

// Only the local rules use this projection. The reviewer gets the original tool and all its arguments.
const at = (p: unknown) => (typeof p === "string" ? p.replace(/^@/, "") : "")
export const toAction = (tool: string, input: any): { action: string; resources: string[] } => {
  if (tool === "bash") return { action: "shell", resources: [String(input?.command ?? "")] }
  if (tool === "read") return { action: "read", resources: [at(input?.path)] }
  if (tool === "ls") return { action: "read", resources: [at(input?.path) || "."] }
  if (tool === "edit" || tool === "write") return { action: "edit", resources: [at(input?.path)] }
  if (tool === "find") return { action: "glob", resources: [posix.join(at(input?.path) || ".", String(input?.pattern ?? ""))] }
  return { action: tool === "grep" ? "grep" : "custom", resources: [JSON.stringify(input ?? {})] }
}

export const evaluate = ({ cwd, users, generate, history, env = process.env, signal }: Deps, denies = new Map<string, number>()) => {
  const run = async (event: Decision) => {
    try {
      const v = check(event.action, event.resources, cwd)
      event.rule = v === "deny" ? "dangerous" : "local-safe"
      if (v === "allow" && event.action !== "edit") return void (event.effect = "allow")
      let reason = `blocked dangerous ${event.action}`
      if (v !== "deny") {
        event.rule = "missing-model"
        if (!generate) reason = "no classifier model: set `autoMode.model` in settings or AUTO_MODE_MODEL (provider/modelId)"
        else {
          const args = event.input === undefined ? event.resources : [event.input]
          const r = await classify(generate, await users(event.sessionID), event.tool ?? event.action, args, 30000, cwd, signal, history?.())
          event.rule = r.allow ? "classifier-allow" : r.reason === "classifier error: length" ? "length" : r.reason.startsWith("classifier error:") ? "provider-error" : ["classifier timeout", "classifier cancelled", "action too large", "unrecognized classifier reply"].includes(r.reason) ? r.reason : "classifier-block"
          if (r.allow) return void (event.effect = "allow")
          reason = r.reason
        }
      }
      event.effect = "deny"
      event.message = `auto mode: ${reason}`
    } catch (e) {
      event.effect = "deny"
      event.message = `auto mode: ${e instanceof Error ? e.message : e}`
    }
  }
  return async (event: Decision) => {
    if (env.PI_AUTO_MODE !== "1" || event.effect === "deny") return
    await run(event)
    const n = event.effect === "deny" ? (denies.get(event.sessionID) ?? 0) + 1 : 0
    if (n >= MAX_DENIES) event.effect = "ask"
    denies.set(event.sessionID, n >= MAX_DENIES ? 0 : n)
  }
}

const textOf = (c: unknown) =>
  typeof c === "string" ? c : Array.isArray(c) ? c.flatMap((b: any) => (b?.type === "text" ? [b.text] : [])).join("\n") : ""

function generator(ctx: ExtensionContext, setting: unknown): Generate | undefined {
  const spec = parseModel(setting)
  const model = spec && ctx.modelRegistry.find(spec.providerID, spec.id)
  if (!spec || !model) return
  return async (prompt, signal) => {
    for (const maxTokens of [2048, 4096]) {
      signal.throwIfAborted()
      const msg = await ctx.modelRegistry
      .streamSimple(model, { messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] }, {
        sessionId: ctx.sessionManager.getSessionId(),
        maxTokens, signal,
        reasoning: (spec.variant ?? "off") as any,
      })
      .result()
      if (msg.stopReason === "stop") return textOf(msg.content)
      if (msg.stopReason !== "length") throw new Error(msg.errorMessage || msg.stopReason)
    }
    throw new Error("length")
  }
}

export default function (pi: ExtensionAPI) {
  const denies = new Map<string, number>()
  let history = new History()
  let warned = false
  pi.on("tool_execution_end", event => history.finish(event.toolCallId, !event.isError))
  const config = () => {
    const settings = (pi.getSettings() as { autoMode?: { enabled?: boolean; model?: string } }).autoMode
    return {
      enabled: process.env.PI_AUTO_MODE === undefined ? settings?.enabled === true : process.env.PI_AUTO_MODE === "1",
      model: process.env.AUTO_MODE_MODEL || settings?.model,
    }
  }
  pi.on("session_start", (_, ctx) => {
    history = new History()
    const { enabled, model } = config()
    if (!ctx.hasUI) return
    const ready = enabled && !!generator(ctx, model)
    ctx.ui.setStatus("auto-mode", enabled ? ready ? `Auto: ${model}` : "Auto: no classifier" : undefined)
    if (enabled && !ready) ctx.ui.notify("Auto mode: classifier missing or unknown. Set autoMode.model or AUTO_MODE_MODEL. Unreviewed actions will be blocked.", "warning")
  })
  pi.on("tool_call", async (event, ctx) => {
    const { enabled, model } = config()
    if (!enabled) return
    const { toolName: tool, input } = event
    const start = Date.now()
    const action = toAction(tool, input)
    const log = (rule: string, decision: string, override?: boolean) => {
      if (!event.toolCallId) return
      try { audit(ctx.sessionManager.getSessionId(), event.toolCallId, action.action, rule, decision, Date.now() - start, override) }
      catch {
        if (!warned && ctx.hasUI) ctx.ui.notify("Auto mode: cannot write audit log", "warning")
        warned = true
      }
    }
    if (["read", "ls", "write", "edit", "grep", "find"].includes(tool)) {
      const path = at(input.path) || "."
      if (linkedPath(ctx.cwd, path)) {
        log("linked-path", "deny")
        return { block: true, reason: "auto mode: linked path; use the actual target path" }
      }
      // A joined pattern must not conceal the search root.
      if (tool === "find" && check("read", [path], ctx.cwd) !== "allow") action.action = "custom"
    }
    const e: Decision = {
      sessionID: ctx.sessionManager.getSessionId(), ...action, tool, input: JSON.stringify(input), effect: "ask",
    }
    const outcomes: string[] = []
    await evaluate({
      history: () => outcomes.reverse().concat(tool === "bash" ? history.relevant(action.resources[0]) : []),
      cwd: ctx.cwd, signal: ctx.signal, env: { PI_AUTO_MODE: "1" }, generate: generator(ctx, model),
      users: async () => {
        const branch = ctx.sessionManager.getBranch()
        const recent: string[] = []
        for (let i = branch.length - 1; i >= 0 && recent.length < 5; i--) {
          const entry: any = branch[i]
          if (entry.type === "message" && entry.message.role === "toolResult" && outcomes.length < 6) {
            const m = entry.message
            outcomes.push(toAction(m.toolName, {}).action + (m.isError ? " failed" : " succeeded"))
          }
          if (entry.type === "message" && entry.message.role === "user") {
            recent.push(textOf(entry.message.content))
          }
        }
        return recent.reverse()
      },
    }, denies)(e)
    let override: boolean | undefined
    if (!ctx.signal?.aborted && e.effect === "ask" && ctx.hasUI && e.input && e.input.length <= 32000) {
      override = await ctx.ui.confirm("Auto mode: blocked 3 actions in a row", `${e.message}\n\nAllow ${tool}?\n${e.input}`, { signal: ctx.signal })
    }
    if (ctx.signal?.aborted) {
      log("cancelled", "deny")
      return { block: true, reason: "auto mode: cancelled" }
    }
    const allowed = e.effect === "allow" || override === true
    log(e.rule ?? "error", allowed ? "allow" : "deny", override)
    if (!allowed) return { block: true, reason: e.message ?? "auto mode: blocked" }
    if (tool === "write" || tool === "edit") history.before(event.toolCallId, ctx.cwd, at(input.path))
  })
}
