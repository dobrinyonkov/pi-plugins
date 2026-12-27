import { expect, test } from "bun:test"
import { mkdtempSync, symlinkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import install from "../extensions/auto-mode/index"
import { check } from "../extensions/auto-mode/rules"

function fixture() {
  const handlers: Record<string, Function> = {}
  const autoMode = { enabled: true, model: "local/one" }
  const calls: any[] = []
  const status: string[] = []
  install({
    getSettings: () => ({ autoMode }),
    on: (name: string, handler: Function) => { handlers[name] = handler },
    registerCommand: () => {},
  } as any)
  const ctx = {
    cwd: "/p", hasUI: true,
    ui: { setStatus: (_: string, s: string) => status.push(s), notify: (s: string) => status.push(s), confirm: async () => true },
    sessionManager: { getSessionId: () => "test-session", getBranch: () => [] },
    modelRegistry: {
      find: (_: string, id: string) => id,
      streamSimple(model: string, context: any, options: any) {
        calls.push({ model, prompt: context.messages[0].content[0].text, options })
        return { result: async () => ({ stopReason: "stop", content: "ALLOW" }) }
      },
    },
  }
  const run = (toolName: string, input: object) => handlers.tool_call({ toolName, input }, ctx)
  return { calls, status, autoMode, ctx, run, start: () => handlers.session_start({}, ctx) }
}

test("hook reviews full arguments, uses current model, session ID and cwd", async () => {
  const { calls, autoMode, ctx, run } = fixture()
  for (const [tool, input] of [
    ["write", { path: "test.ts", content: "new file" }],
    ["edit", { path: "package.json", edits: [{ oldText: "old", newText: "new" }] }],
    ["grep", { path: "../other", pattern: "hello", glob: "*.ts" }],
    ["glob", { path: "custom tool" }],
  ] as const) {
    expect(await run(tool, input)).toBeUndefined()
    const { prompt, options } = calls.at(-1)
    expect(prompt).toContain(JSON.stringify(JSON.stringify(input)))
    expect(options.sessionId).toBe("test-session")
  }
  ctx.cwd = "/other"
  autoMode.model = "local/two"
  await run("read", { path: "/p/a" })
  expect(calls.at(-1).model).toBe("two")
  expect(calls.at(-1).prompt).toContain("/other")
})

test("pairs approvals with the preceding completed proposal only, preserving corrections", async () => {
  const { ctx, calls, run } = fixture()
  const msg = (role: string, text: string, extra = {}) => ({ type: "message", message: { role, content: [{ type: "text", text }], ...extra } })
  ctx.sessionManager.getBranch = () => [
    msg("user", "plan a migration"),
    msg("assistant", "", { stopReason: "stop", content: [{ type: "thinking", thinking: "PRIVATE" }, { type: "text", text: "1. Back up 2. Migrate" }] }),
    msg("user", "yes, only #2"),
    msg("assistant", "ignored plan", { stopReason: "aborted" }),
    msg("user", "wait, don't migrate"),
    msg("toolResult", "raw output", { toolName: "bash", isError: false }),
    msg("assistant", "new plan", { stopReason: "toolUse" }),
  ] as any
  await run("bash", { command: "pwd" })
  const prompt = calls[0].prompt
  expect(prompt).toContain(JSON.stringify({ precedingAssistant: "1. Back up 2. Migrate", user: "yes, only #2" }))
  expect(prompt).toContain("wait, don't migrate")
  for (const hidden of ["PRIVATE", "ignored plan", "new plan", "raw output"]) expect(prompt).not.toContain(hidden)
  expect((await run("bash", { command: "git reset --hard" })).block).toBe(true)
  expect(calls).toHaveLength(1)
})

test("startup status and missing-model warning; noninteractive never overrides", async () => {
  const { start, status, autoMode, ctx, run } = fixture()
  start()
  expect(status[0]).toContain("local/one")
  autoMode.model = ""
  start()
  expect(status.at(-1)).toContain("AUTO_MODE_MODEL")
  ctx.hasUI = false
  for (let i = 0; i < 3; i++) expect((await run("bash", { command: "pwd" })).block).toBe(true)
})

test("linked targets, parents and dangling links are blocked before classifier approval", async () => {
  const { ctx, calls, run } = fixture()
  const dir = mkdtempSync(join(tmpdir(), "auto-mode-"))
  try {
    ctx.cwd = dir
    symlinkSync(tmpdir(), join(dir, "outside"))
    symlinkSync("missing", join(dir, "broken"))
    for (const path of ["outside/new", "broken", "outside/../file"]) {
      for (const tool of ["read", "ls", "write", "edit", "find", "grep"]) {
        expect((await run(tool, { path, pattern: "*" })).block).toBe(true)
      }
    }
    expect(calls).toHaveLength(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("shell checks flag ordering, dynamic evaluation and quoted verbs", () => {
  for (const cmd of ["git -C src reset --hard", "git 'push' --force", "rm / -rf", "rm -rf ${HOME};", "eval $cmd"]) {
    expect(check("shell", [cmd], "/p")).toBe("deny")
  }
})
