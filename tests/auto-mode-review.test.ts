import { test, expect } from "bun:test"
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { History } from "../extensions/auto-mode/history"
import { check } from "../extensions/auto-mode/rules"
import install from "../extensions/auto-mode/index"

test("literal benchmarks and metadata assignments require review, not automatic denial", () => {
  for (const cmd of ["bun -e 'console.log(`x`)'", "cat > /tmp/bench.ts <<'EOF'\nconst x = `hello`\nEOF", "f=$(ls -t sessions/*.jsonl | head -1); echo $f"]) expect(check("shell", [cmd], "/p")).toBe("unknown")
  for (const cmd of ["echo `whoami`", "echo $(id)", "bun -e '1' && git reset --hard", "f=$(ls; rm a)", "cat > x <<'EOF'\nx\nEOF\necho $(id)"]) expect(check("shell", [cmd], "/p")).toBe("deny")
  expect(check("shell", ["true"], "/p")).toBe("allow")
})

test("only successful creations with unchanged stamps supply evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-"))
  try {
    const h = new History()
    h.before("1", dir, "bench.ts")
    writeFileSync(join(dir, "bench.ts"), "1")
    h.finish("1", true)
    expect(h.relevant("rm bench.ts")).toHaveLength(1)
    writeFileSync(join(dir, "bench.ts"), "changed")
    h.before("2", dir, "bench.ts")
    h.finish("2", true)
    expect(h.relevant("rm bench.ts")).toHaveLength(0)
  } finally { rmSync(dir, { recursive: true }) }
})

test("length retries once; private audit omits raw input, session and reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-"))
  const prev = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = dir
  try {
    const handlers: any = {}
    install({ on: (k: string, f: Function) => handlers[k] = f, getSettings: () => ({ autoMode: { enabled: true, model: "local/test" } }) } as any)
    const budgets: number[] = []
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => "secret-session", getBranch: () => [] }, modelRegistry: {
      find: () => ({}), streamSimple: (_: any, __: any, options: any) => {
        budgets.push(options.maxTokens)
        return { result: async () => ({ stopReason: "length", content: "ALLOW" }) }
      },
    } }
    const r = await handlers.tool_call({ toolName: "bash", toolCallId: "secret-call", input: { command: "echo secret" } }, ctx)
    expect(r.block).toBe(true)
    expect(budgets).toEqual([2048, 4096])
    const line = readFileSync(join(dir, "auto-mode.jsonl"), "utf8")
    expect(line).not.toContain("secret")
    expect(JSON.parse(line).rule).toBe("length")
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prev
    rmSync(dir, { recursive: true })
  }
})
