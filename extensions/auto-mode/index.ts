import { posix } from "path"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { classify, type Generate } from "./classify"
import { check } from "./rules"

type Deps = { cwd: string; users: (sessionID: string) => Promise<string[]>; generate?: Generate; env?: Record<string, string | undefined> }

const MAX_DENIES = 3

export const parseModel = (spec: unknown) => {
  if (typeof spec !== "string") return
  const [path, variant] = spec.trim().split("#")
  const [providerID, ...rest] = path.split("/")
  const id = rest.join("/")
  return providerID && id ? { providerID, id, ...(variant ? { variant } : {}) } : undefined
}

// Map a pi tool call to the opencode-style action and resources that rules.ts understands.
const at = (p: unknown) => (typeof p === "string" ? p.replace(/^@/, "") : "")
export const toAction = (tool: string, input: any): { action: string; resources: string[] } => {
  if (tool === "bash") return { action: "shell", resources: [String(input?.command ?? "")] }
  if (tool === "read") return { action: "read", resources: [at(input?.path)] }
  if (tool === "ls") return { action: "read", resources: [at(input?.path) || "."] }
  if (tool === "edit" || tool === "write") return { action: "edit", resources: [at(input?.path)] }
  if (tool === "find") return { action: "glob", resources: [posix.join(at(input?.path) || ".", String(input?.pattern ?? ""))] }
  if (tool === "grep") return { action: "grep", resources: [String(input?.pattern ?? "")] }
  return { action: tool, resources: [JSON.stringify(input ?? {})] }
}

export const evaluate = ({ cwd, users, generate, env = process.env }: Deps) => {
  const denies = new Map<string, number>()
  const run = async (event: any) => {
    try {
      const v = check(event.action, event.resources, cwd)
      if (v === "allow") return void (event.effect = "allow")
      let reason = `blocked dangerous ${event.action}: ${event.resources.join(", ")}`
      if (v === "unknown") {
        if (!generate) reason = "no classifier model: set `autoMode.model` in settings or AUTO_MODE_MODEL (provider/modelId)"
        else {
          const r = await classify(generate, await users(event.sessionID), event.action, event.resources, undefined, cwd)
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
  return async (event: any) => {
    if (env.PI_AUTO_MODE !== "1" || event.effect === "deny") return
    await run(event)
    const n = event.effect === "deny" ? (denies.get(event.sessionID) ?? 0) + 1 : 0
    if (n >= MAX_DENIES) event.effect = "ask"
    denies.set(event.sessionID, n >= MAX_DENIES ? 0 : n)
  }
}

const textOf = (c: unknown) =>
  typeof c === "string" ? c : Array.isArray(c) ? c.flatMap((b: any) => (b?.type === "text" ? [b.text] : [])).join("\n") : ""

export default function (pi: ExtensionAPI) {
  let ctx: ExtensionContext
  let hook: ReturnType<typeof evaluate> | undefined
  const generate = (): Generate | undefined => {
    const spec = parseModel((pi.getSettings() as any)?.autoMode?.model || process.env.AUTO_MODE_MODEL)
    const model = spec && ctx.modelRegistry.find(spec.providerID, spec.id)
    if (!spec || !model) return
    return async (prompt) => {
      const msg = await ctx.modelRegistry
        .streamSimple(model, { messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] }, {
          maxTokens: 200,
          signal: ctx.signal,
          ...(spec.variant ? { reasoning: spec.variant as any } : {}),
        })
        .result()
      if (msg.stopReason === "error" || msg.stopReason === "aborted") throw new Error(msg.errorMessage || msg.stopReason)
      return textOf(msg.content)
    }
  }
  pi.on("tool_call", async (event, c) => {
    if (process.env.PI_AUTO_MODE !== "1") return
    ctx = c
    hook ??= evaluate({
      cwd: ctx.cwd,
      generate: generate(),
      users: async () =>
        ctx.sessionManager.getBranch().flatMap((e: any) => (e.type === "message" && e.message.role === "user" ? [textOf(e.message.content)] : [])),
    })
    const e = { sessionID: ctx.sessionManager.getSessionId(), ...toAction(event.toolName, event.input), effect: "ask", message: undefined as string | undefined }
    await hook(e)
    if (e.effect === "allow") return
    if (e.effect === "ask" && ctx.hasUI && (await ctx.ui.confirm("Auto mode: blocked 3 actions in a row", `${e.message}\n\nAllow ${event.toolName}?\n${e.resources.join("\n").slice(0, 500)}`)))
      return
    return { block: true, reason: e.message ?? "auto mode: blocked" }
  })
}
