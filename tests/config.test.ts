import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  boolParam,
  handleSettingsCommand,
  intParam,
  listParam,
  PluginSettings,
  setTopLevelSetting,
  settingsPath,
  splitArgs,
  stringParam,
  unsetTopLevelSetting,
} from "../extensions/lib/config"
import install from "../extensions/auto-mode/index"

let dir: string
let previous: string | undefined

beforeEach(() => {
  previous = process.env.PI_CODING_AGENT_DIR
  dir = mkdtempSync(join(tmpdir(), "pi-config-test-"))
  process.env.PI_CODING_AGENT_DIR = dir
})

afterEach(() => {
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})

const read = () => JSON.parse(readFileSync(settingsPath(), "utf8"))
const ui = () => {
  const messages: Array<[string, string | undefined]> = []
  return { messages, notify: (message: string, level?: string) => messages.push([message, level]) }
}

test("splitArgs honors quotes and empty quoted values", () => {
  expect(splitArgs(`set root "~/my dir" --x`)).toEqual(["set", "root", "~/my dir", "--x"])
  expect(splitArgs(`set exclude ""`)).toEqual(["set", "exclude", ""])
  expect(splitArgs(`  a  'b c'  `)).toEqual(["a", "b c"])
})

test("PluginSettings persists object keys and preserves unrelated settings", () => {
  writeFileSync(settingsPath(), JSON.stringify({ theme: "dark", cd: { levels: 4, stale: true } }))
  const settings = new PluginSettings("cd", { levels: 4, stale: true })
  expect(settings.set("levels", 3)).toBeUndefined()
  expect(settings.set("includeHidden", true)).toBeUndefined()
  expect(settings.unset("stale")).toBeUndefined()
  expect(read()).toEqual({ theme: "dark", cd: { levels: 3, includeHidden: true } })
  expect(settings.toObject()).toEqual({ levels: 3, includeHidden: true })
  expect(settings.reset()).toBeUndefined()
  expect(read()).toEqual({ theme: "dark" })
  expect(settings.toObject()).toEqual({})
})

test("PluginSettings defers reading settings until first use", () => {
  let calls = 0
  const settings = new PluginSettings("cd", () => {
    calls++
    return { levels: 5 }
  })
  expect(calls).toBe(0)
  expect(settings.get("levels")).toBe(5)
  expect(calls).toBe(1)
})

test("auto-mode loads without calling runtime actions", () => {
  expect(() => install({
    getSettings: () => { throw new Error("runtime not initialized") },
    on: () => {},
    registerCommand: () => {},
  } as any)).not.toThrow()
})

test("top-level settings can be set and unset", () => {
  writeFileSync(settingsPath(), JSON.stringify({ autoMode: { enabled: true } }))
  setTopLevelSetting("compactTools", "hidden")
  expect(read()).toEqual({ autoMode: { enabled: true }, compactTools: "hidden" })
  unsetTopLevelSetting("compactTools")
  expect(read()).toEqual({ autoMode: { enabled: true } })
})

test("handleSettingsCommand supports status, set, unset, reset and validation", async () => {
  const settings = new PluginSettings("cd", { levels: 2 })
  const params = {
    levels: intParam("levels", { min: 0, max: 10 }),
    includeHidden: boolParam("hidden"),
    exclude: listParam("exclude"),
    root: stringParam("root"),
  }
  const out = ui()
  const changes: unknown[] = []
  const run = (args: string[]) => handleSettingsCommand({
    command: "cd",
    args,
    settings,
    params,
    ui: out,
    describe: () => ["current"],
    allowToggle: false,
    onChange: (change) => { changes.push(change) },
  })

  await run(["status"])
  expect(out.messages.at(-1)![0]).toContain("current")
  await run(["set", "levels", "3"])
  expect(settings.get("levels")).toBe(3)
  await run(["set", "includeHidden", "on"])
  expect(settings.get("includeHidden")).toBe(true)
  await run(["set", "exclude", "node_modules,.git", "dist"])
  expect(settings.get("exclude")).toEqual(["node_modules", ".git", "dist"])
  await run(["levels", "4"])
  expect(settings.get("levels")).toBe(4)
  expect(changes.map((c: any) => [c.action, c.key, c.value])).toContainEqual(["set", "levels", 4])
  expect(read().cd).toEqual({ levels: 4, includeHidden: true, exclude: ["node_modules", ".git", "dist"] })

  await run(["set", "levels", "99"])
  expect(out.messages.at(-1)![1]).toBe("error")
  expect(settings.get("levels")).toBe(4)

  await run(["unset", "exclude"])
  expect(settings.get("exclude")).toBeUndefined()
  await run(["reset"])
  expect(settings.toObject()).toEqual({})
  expect(read().cd).toBeUndefined()
})

test("auto-mode command persists and applies on/off and model immediately", async () => {
  writeFileSync(settingsPath(), JSON.stringify({ autoMode: { enabled: false, model: "local/old" } }))
  const commands: Record<string, any> = {}
  const statuses: Array<string | undefined> = []
  const notices: Array<[string, string | undefined]> = []
  const autoMode = { enabled: false, model: "local/old" }
  const pi = {
    getSettings: () => ({ autoMode }),
    on: () => {},
    registerCommand: (name: string, opts: any) => { commands[name] = opts },
  }
  install(pi as any)
  const ctx = {
    hasUI: true,
    ui: {
      setStatus: (_: string, value: string | undefined) => statuses.push(value),
      notify: (message: string, level?: string) => notices.push([message, level]),
    },
    modelRegistry: { find: (_: string, id: string) => ({ id }), streamSimple: () => ({ result: async () => ({ stopReason: "stop", content: "" }) }) },
    sessionManager: { getSessionId: () => "s", getBranch: () => [] },
  }
  const cmd = commands["auto-mode"]
  await cmd.handler("on", ctx)
  expect(read().autoMode.enabled).toBe(true)
  expect(statuses.at(-1)).toContain("Auto:")
  await cmd.handler("model local/new", ctx)
  expect(read().autoMode.model).toBe("local/new")
  expect(statuses.at(-1)).toContain("local/new")
  await cmd.handler("off", ctx)
  expect(read().autoMode.enabled).toBe(false)
  expect(statuses.at(-1)).toBeUndefined()
  await cmd.handler("reset", ctx)
  expect(read().autoMode).toBeUndefined()
})
