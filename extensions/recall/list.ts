import { readFileSync } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { getAgentDir, type SessionInfo } from "@earendil-works/pi-coding-agent"
import {
  type CachedSessionMeta,
  loadMetadataCache,
  saveMetadataCache,
} from "./store"

const MAX_CONCURRENT_SESSION_LOADS = 10
const MAX_CONCURRENT_DIR_DISCOVERY = 64
const LINE_PREFIX = 400
const TYPE_RE = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/
const ROLE_RE = /"role"\s*:\s*"([^"]*)"/

type Progress = (loaded: number, total: number) => void

const fingerprints = new WeakMap<object, { mtimeMs: number; size: number }>()

export const getSessionFingerprint = (info: unknown): { mtimeMs: number; size: number } | undefined =>
  info && typeof info === "object" ? fingerprints.get(info as object) : undefined

const parseLine = (line: string): any | null => {
  if (!line.trim()) return null
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

const isMessageWithContent = (message: any): boolean =>
  !!message && typeof message.role === "string" && "content" in message

const extractTextContent = (message: any): string => {
  const content = message?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((block: any) => block?.type === "text")
    .map((block: any) => block.text)
    .join(" ")
}

const extractMessagesFromRaw = (raw: string): string => {
  const messages: string[] = []
  let seenHeader = false
  for (const line of raw.split("\n")) {
    const entry = parseLine(line)
    if (!entry) continue
    if (!seenHeader) {
      if (entry.type !== "session") continue
      seenHeader = true
      continue
    }
    if (entry.type !== "message") continue
    const message = entry.message
    if (!isMessageWithContent(message)) continue
    if (message.role !== "user" && message.role !== "assistant") continue
    const text = extractTextContent(message)
    if (!text) continue
    messages.push(text)
  }
  return messages.join(" ")
}

/** Read full transcript text only when something actually searches/renders it. */
const loadAllMessagesText = (filePath: string): string => {
  try {
    return extractMessagesFromRaw(readFileSync(filePath, "utf8"))
  } catch {
    return ""
  }
}

export const loadSessionText = async (filePath: string, signal?: AbortSignal): Promise<string> => {
  try {
    signal?.throwIfAborted()
    const raw = await readFile(filePath, { encoding: "utf8", signal })
    signal?.throwIfAborted()
    return extractMessagesFromRaw(raw)
  } catch {
    signal?.throwIfAborted()
    return ""
  }
}

const lastTimestampActivity = (raw: string, start: number, end: number): number | undefined => {
  const key = raw.lastIndexOf('"timestamp"', end - 1)
  if (key < start) return undefined
  let index = key + '"timestamp"'.length
  while (index < end && raw.charCodeAt(index) <= 32) index++
  if (raw[index] !== ":") return undefined
  index++
  while (index < end && raw.charCodeAt(index) <= 32) index++
  if (raw[index] === '"') {
    let close = index + 1
    while (close < end) {
      const char = raw[close]
      if (char === "\\") close += 2
      else if (char === '"') break
      else close++
    }
    if (close >= end) return undefined
    const time = new Date(raw.slice(index + 1, close)).getTime()
    return Number.isNaN(time) ? undefined : time
  }
  let close = index
  while (close < end && /[0-9eE+.\-]/.test(raw[close]!)) close++
  if (close === index) return undefined
  const time = Number(raw.slice(index, close))
  return Number.isFinite(time) ? time : undefined
}

const readSessionMeta = async (
  filePath: string,
  signal?: AbortSignal,
  knownStats?: { mtimeMs: number; size: number },
): Promise<CachedSessionMeta | null> => {
  try {
    const stats = knownStats ?? (await stat(filePath))
    const raw = await readFile(filePath, "utf8")
    let header: any = null
    let messageCount = 0
    let firstMessage = ""
    let name: string | undefined
    let lastActivityTime: number | undefined

    let pos = 0
    while (pos <= raw.length) {
      signal?.throwIfAborted()
      let end = raw.indexOf("\n", pos)
      if (end < 0) end = raw.length
      if (end > pos) {
        const prefix = raw.slice(pos, Math.min(end, pos + LINE_PREFIX))
        if (prefix.trim()) {
          const typeMatch = TYPE_RE.exec(prefix)
          let type = typeMatch?.[1]
          let entry: any
          if (!type) {
            entry = parseLine(raw.slice(pos, end))
            type = entry?.type
          }
          if (!type) {
            // Malformed/blank line.
          } else if (!header) {
            if (type !== "session") return null
            entry ??= parseLine(raw.slice(pos, end))
            if (!entry) return null
            header = entry
          } else if (type === "session_info") {
            entry ??= parseLine(raw.slice(pos, end))
            if (entry) name = entry.name?.trim() || undefined
          } else if (type === "message") {
            messageCount++
            const messageKey = raw.indexOf('"message"', pos)
            const messageStart = messageKey >= 0 && messageKey < end ? messageKey : -1
            let role: string | undefined
            if (messageStart >= 0) {
              const roleSlice = raw.slice(messageStart, Math.min(end, messageStart + 500))
              role = ROLE_RE.exec(roleSlice)?.[1]
            }
            if (!role) {
              entry = parseLine(raw.slice(pos, end))
              role = entry?.message?.role
            }
            if (role === "user" && !firstMessage) {
              entry ??= parseLine(raw.slice(pos, end))
              if (entry && isMessageWithContent(entry.message)) {
                const text = extractTextContent(entry.message)
                if (text) firstMessage = text
              }
            }
            if (role === "user" || role === "assistant") {
              const contentKey = messageStart >= 0 ? raw.indexOf('"content"', messageStart) : -1
              if (contentKey >= 0 && contentKey < end) {
                const activityTime = lastTimestampActivity(raw, pos, end)
                if (typeof activityTime === "number") {
                  lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime)
                }
              }
            }
          }
        }
      }
      if (end >= raw.length) break
      pos = end + 1
    }

    signal?.throwIfAborted()
    if (!header) return null

    const cwd = typeof header.cwd === "string" ? header.cwd : ""
    const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN
    const modifiedMs =
      typeof lastActivityTime === "number" && lastActivityTime > 0
        ? lastActivityTime
        : !Number.isNaN(headerTime)
          ? headerTime
          : stats.mtimeMs

    return {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      id: header.id,
      cwd,
      name,
      parentSessionPath: typeof header.parentSession === "string" ? header.parentSession : undefined,
      created: new Date(header.timestamp).getTime(),
      modified: modifiedMs,
      messageCount,
      firstMessage: firstMessage || "(no messages)",
    }
  } catch {
    signal?.throwIfAborted()
    return null
  }
}

const toSessionInfo = (filePath: string, meta: CachedSessionMeta): SessionInfo => {
  let cachedAllMessagesText: string | undefined
  const info = {
    path: filePath,
    id: meta.id,
    cwd: meta.cwd,
    name: meta.name,
    parentSessionPath: meta.parentSessionPath,
    created: new Date(meta.created),
    modified: new Date(meta.modified),
    messageCount: meta.messageCount,
    firstMessage: meta.firstMessage,
    get allMessagesText(): string {
      return (cachedAllMessagesText ??= loadAllMessagesText(filePath))
    },
  }
  fingerprints.set(info, { mtimeMs: meta.mtimeMs, size: meta.size })
  return info as SessionInfo
}

const mapLimit = async <T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> => {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (true) {
      signal?.throwIfAborted()
      const index = next++
      if (index >= items.length) return
      results[index] = await mapper(items[index]!, index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}

const listJsonlFiles = async (dir: string, signal?: AbortSignal): Promise<string[]> => {
  try {
    signal?.throwIfAborted()
    const entries = await readdir(dir)
    return entries.filter((file) => file.endsWith(".jsonl")).map((file) => join(dir, file))
  } catch {
    signal?.throwIfAborted()
    return []
  }
}

const discoverFiles = async (extraDirs: string[], signal?: AbortSignal): Promise<string[]> => {
  const files = new Map<string, string>()
  const add = (paths: string[]) => {
    for (const path of paths) {
      if (!files.has(path)) files.set(path, path)
    }
  }

  // Default layout: <agentDir>/sessions/<encoded-project-dir>/*.jsonl
  const sessionsRoot = join(getAgentDir(), "sessions")
  try {
    signal?.throwIfAborted()
    const entries = await readdir(sessionsRoot, { withFileTypes: true })
    const projectDirs = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => join(sessionsRoot, entry.name))
    const listings = await mapLimit(
      projectDirs,
      MAX_CONCURRENT_DIR_DISCOVERY,
      (dir) => listJsonlFiles(dir, signal),
      signal,
    )
    for (const list of listings) add(list)
  } catch {
    signal?.throwIfAborted()
  }

  // Extra dirs point directly at session files, matching SessionManager.listAll(dir).
  for (const dir of extraDirs) {
    signal?.throwIfAborted()
    add(await listJsonlFiles(dir, signal))
  }

  return [...files.values()]
}

export const loadSessions = async (
  extraDirs: string[],
  signal: AbortSignal,
  onProgress: Progress,
): Promise<SessionInfo[]> => {
  const files = await discoverFiles(extraDirs, signal)
  const cached = await loadMetadataCache()
  const total = files.length
  let loaded = 0
  let dirty = false
  const nextCache = new Map<string, CachedSessionMeta>()

  const sessions = await mapLimit(
    files,
    MAX_CONCURRENT_SESSION_LOADS,
    async (filePath) => {
      let meta: CachedSessionMeta | null = null
      try {
        const stats = await stat(filePath)
        const existing = cached.get(filePath)
        if (existing && existing.mtimeMs === stats.mtimeMs && existing.size === stats.size) {
          meta = existing
        } else {
          meta = await readSessionMeta(filePath, signal, { mtimeMs: stats.mtimeMs, size: stats.size })
          if (meta) dirty = true
        }
      } catch {
        signal?.throwIfAborted()
        meta = null
      }
      loaded++
      onProgress(loaded, total)
      if (!meta) return null
      nextCache.set(filePath, meta)
      return toSessionInfo(filePath, meta)
    },
    signal,
  )

  if (nextCache.size !== cached.size) dirty = true
  if (dirty) await saveMetadataCache(nextCache)

  return sessions
    .filter((session): session is SessionInfo => session !== null)
    .sort((a, b) => b.modified.getTime() - a.modified.getTime())
}
