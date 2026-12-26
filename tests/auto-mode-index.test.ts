import { expect, test } from "bun:test"
import { evaluate } from "../extensions/auto-mode/index"

const ev = (action: string, resources: string[]) => ({ sessionID: "s", action, resources, effect: "ask" as string, message: undefined as string | undefined })
const run = async (e: ReturnType<typeof ev>, reply?: string | Error, env: Record<string, string> = { PI_AUTO_MODE: "1" }) => {
  const generate = reply === undefined ? undefined : async () => { if (reply instanceof Error) throw reply; return reply }
  await evaluate({ cwd: "/p", users: async () => ["do it"], generate, env })(e)
  return e
}

test("off is a no-op", async () => {
  expect((await run(ev("shell", ["git push --force"]), "ALLOW", {})).effect).toBe("ask")
})
test("rules: allow safe, deny dangerous with message", async () => {
  expect((await run(ev("read", ["a.ts"]))).effect).toBe("allow")
  const d = await run(ev("shell", ["git reset --hard"]), "ALLOW")
  expect(d.effect).toBe("deny")
  expect(d.message).toContain("blocked")
})
test("unknown goes to classifier", async () => {
  expect((await run(ev("shell", ["ls"]), "ALLOW")).effect).toBe("allow")
  const b = await run(ev("shell", ["curl x"]), "BLOCK: exfil")
  expect([b.effect, b.message]).toEqual(["deny", "auto mode: exfil"])
  expect((await run(ev("shell", ["ls"]), new Error("boom"))).effect).toBe("deny")
})
test("no model configured fails closed with clear message", async () => {
  const e = await run(ev("shell", ["ls"]))
  expect(e.effect).toBe("deny")
  expect(e.message).toContain("AUTO_MODE_MODEL")
})
import { parseModel } from "../extensions/auto-mode/index"
test("parseModel", () => {
  expect(parseModel(" a/b/c#hi ")).toEqual({ providerID: "a", id: "b/c", variant: "hi" })
  for (const s of [1, "", "a", "/b", "a/"]) expect(parseModel(s)).toBeUndefined()
})
test("deny never upgraded; errors fail closed", async () => {
  const e = ev("read", ["a"]); e.effect = "deny"
  expect((await run(e, "ALLOW")).effect).toBe("deny")
  const f = ev("shell", ["x"])
  await evaluate({ cwd: "/p", users: async () => { throw new Error("boom") }, generate: async () => "ALLOW", env: { PI_AUTO_MODE: "1" } })(f)
  expect([f.effect, f.message]).toEqual(["deny", "auto mode: boom"])
})
test("3 consecutive denies hand control to the user; allow resets; per session", async () => {
  const h = evaluate({ cwd: "/p", users: async () => [], env: { PI_AUTO_MODE: "1" } })
  const go = async (cmd: string, sessionID = "s") => { const e = { ...ev("shell", [cmd]), sessionID }; await h(e); return e.effect }
  expect([await go("git reset --hard"), await go("git reset --hard"), await go("git reset --hard")]).toEqual(["deny", "deny", "ask"])
  expect(await go("git reset --hard")).toBe("deny")
  await go("git reset --hard"); await h(ev("read", ["a"]))
  expect(await go("git reset --hard")).toBe("deny")
  await go("git reset --hard", "other")
  expect(await go("git reset --hard")).toBe("deny")
})
import { toAction } from "../extensions/auto-mode/index"
import { check } from "../extensions/auto-mode/rules"
test("toAction maps pi tools onto rule actions", () => {
  expect(toAction("bash", { command: "ls" })).toEqual({ action: "shell", resources: ["ls"] })
  expect(toAction("read", { path: "@a.ts" })).toEqual({ action: "read", resources: ["a.ts"] })
  expect(toAction("ls", {})).toEqual({ action: "read", resources: ["."] })
  expect(toAction("write", { path: "a", content: "x" })).toEqual({ action: "edit", resources: ["a"] })
  expect(toAction("find", { pattern: "*.ts", path: "src" }).resources).toEqual(["src/*.ts"])
  expect(toAction("grep", { pattern: "x", path: "." }).action).toBe("grep")
  expect(toAction("mcp_x", { a: 1 })).toEqual({ action: "custom", resources: ['{"a":1}'] })
  const c = (t: string, i: any) => { const a = toAction(t, i); return check(a.action, a.resources, "/p") }
  expect(c("find", { pattern: "*" })).toBe("allow")
  expect(c("find", { pattern: "*", path: "/etc" })).toBe("unknown")
  expect(c("find", { pattern: "*", path: ".." })).toBe("unknown")
  expect(c("ls", { path: "/p/src" })).toBe("allow")
  expect(c("write", { path: ".pi/settings.json" })).toBe("unknown")
})
