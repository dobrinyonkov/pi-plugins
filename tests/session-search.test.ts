import { expect, test } from "bun:test"
import {
  buildMatchPreview,
  collectExtraSessionDirs,
  expandHome,
  formatAge,
  prepareSession,
  rankSessions,
  type SessionLike,
  sessionTitle,
  shortenCwd,
} from "../extensions/session-search/search"

const session = (overrides: Partial<SessionLike> & { id: string }): SessionLike => ({
  path: `/sessions/${overrides.id}.jsonl`,
  cwd: "/home/me/project",
  created: new Date("2026-01-01T00:00:00Z"),
  modified: new Date("2026-01-01T00:00:00Z"),
  messageCount: 2,
  firstMessage: "initial request",
  allMessagesText: "initial request assistant reply",
  ...overrides,
})

test("sessionTitle prefers name, then first message, then fallback", () => {
  expect(sessionTitle(session({ id: "a", name: "  Auth refactor " }))).toBe("Auth refactor")
  expect(sessionTitle(session({ id: "b", firstMessage: "Fix\n the   tests" }))).toBe("Fix the tests")
  expect(sessionTitle(session({ id: "c", firstMessage: "(no messages)" }))).toBe("(untitled session)")
  expect(sessionTitle(session({ id: "d", firstMessage: "" }))).toBe("(untitled session)")
})

test("rankSessions with no query sorts by modified time", () => {
  const old = prepareSession(session({ id: "old", modified: new Date("2026-01-01T00:00:00Z") }))
  const recent = prepareSession(session({ id: "recent", modified: new Date("2026-03-01T00:00:00Z") }))
  expect(rankSessions([old, recent], "").map((s) => s.info.id)).toEqual(["recent", "old"])
})

test("rankSessions searches names, projects, and full transcripts", () => {
  const items = [
    prepareSession(session({ id: "name", name: "Billing webhook retry", cwd: "/home/me/billing" })),
    prepareSession(session({ id: "cwd", name: "Unrelated", cwd: "/home/me/design-system" })),
    prepareSession(session({
      id: "content",
      name: "Bug hunt",
      firstMessage: "investigate crash",
      allMessagesText: "investigate crash ... later we discussed OAuth callback state",
    })),
    prepareSession(session({ id: "none", name: "Other", allMessagesText: "nothing relevant" })),
  ]

  expect(rankSessions(items, "billing").map((s) => s.info.id)[0]).toBe("name")
  expect(rankSessions(items, "design-system").map((s) => s.info.id)).toEqual(["cwd"])
  expect(rankSessions(items, "oauth callback").map((s) => s.info.id)).toEqual(["content"])
  expect(rankSessions(items, "not-present-anywhere")).toEqual([])
})

test("rankSessions requires all tokens and supports fuzzy metadata", () => {
  const items = [
    prepareSession(session({ id: "auth", name: "Auth token refresh", cwd: "/home/me/api" })),
    prepareSession(session({ id: "other", name: "Database migration", cwd: "/home/me/api" })),
  ]
  expect(rankSessions(items, "auth api").map((s) => s.info.id)).toEqual(["auth"])
  expect(rankSessions(items, "atrf").map((s) => s.info.id)).toEqual(["auth"])
  expect(rankSessions(items, "auth database")).toEqual([])
})

test("content matches show a snippet around the match", () => {
  const text = `${"x".repeat(100)} important OAuth failure ${"y".repeat(100)}`
  const prepared = prepareSession(session({
    id: "content",
    name: "Debugging",
    firstMessage: "something else",
    allMessagesText: text,
  }))
  const preview = buildMatchPreview(prepared, "oauth")!
  expect(preview).toContain("OAuth failure")
  expect(preview.startsWith("…")).toBe(true)
  expect(preview.endsWith("…")).toBe(true)
  expect(buildMatchPreview(prepared, "missing")).toContain("something else")
})

test("formatting helpers", () => {
  const now = new Date("2026-03-10T12:00:00Z").getTime()
  expect(formatAge(new Date("2026-03-10T11:59:40Z"), now)).toBe("just now")
  expect(formatAge(new Date("2026-03-10T11:45:00Z"), now)).toBe("15m ago")
  expect(formatAge(new Date("2026-03-10T09:00:00Z"), now)).toBe("3h ago")
  expect(formatAge(new Date("2026-03-07T12:00:00Z"), now)).toBe("3d ago")
  expect(formatAge(new Date("2026-01-01T12:00:00Z"), now)).toBe("2mo ago")
  expect(formatAge(new Date("2024-03-10T12:00:00Z"), now)).toBe("2y ago")

  expect(shortenCwd("/home/me/projects/app", "/home/me")).toBe("~/projects/app")
  expect(shortenCwd("/home/me", "/home/me")).toBe("~")
  expect(shortenCwd("/tmp/other", "/home/me")).toBe("/tmp/other")
  expect(shortenCwd("", "/home/me")).toBe("(unknown project)")
})

test("extra session dirs from settings are expanded, resolved, and deduped", () => {
  expect(expandHome("~/chats", "/home/me")).toBe("/home/me/chats")
  expect(expandHome("~", "/home/me")).toBe("/home/me")
  const home = "/home/me"
  const dirs = collectExtraSessionDirs({
    sessionSearch: {
      extraDirs: ["~/chats", "/tmp/sessions", "/tmp/sessions", "", 42, "  ~/chats  "],
    },
  }, home)
  expect(dirs).toEqual(["/home/me/chats", "/tmp/sessions"])
  expect(collectExtraSessionDirs({}, home)).toEqual([])
  expect(collectExtraSessionDirs(undefined, home)).toEqual([])
})
