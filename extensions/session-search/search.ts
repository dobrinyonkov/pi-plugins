import { homedir } from "node:os"
import { resolve } from "node:path"

export interface SessionLike {
  path: string
  id: string
  cwd: string
  name?: string
  created: Date
  modified: Date
  messageCount: number
  firstMessage: string
  allMessagesText: string
}

export interface PreparedSession<T extends SessionLike = SessionLike> {
  info: T
  title: string
  nameLower: string
  cwdLower: string
  firstLower: string
  contentLower: string
  idLower: string
  pathLower: string
  modifiedMs: number
}

const normalizeSingleLine = (text: string): string => text.replace(/\s+/g, " ").trim()

export const sessionTitle = (info: SessionLike): string => {
  const name = info.name?.trim()
  if (name) return name
  const first = normalizeSingleLine(info.firstMessage ?? "")
  if (first && first !== "(no messages)") return first
  return "(untitled session)"
}

export const prepareSession = <T extends SessionLike>(info: T): PreparedSession<T> => {
  const title = sessionTitle(info)
  let contentLower: string | undefined
  return {
    info,
    title,
    nameLower: (info.name ?? "").toLowerCase(),
    cwdLower: (info.cwd ?? "").toLowerCase(),
    firstLower: normalizeSingleLine(info.firstMessage ?? "").toLowerCase(),
    // Lowercasing a full transcript can be expensive. Defer it until a
    // search actually needs to inspect the session contents.
    get contentLower() {
      return (contentLower ??= (info.allMessagesText ?? "").toLowerCase())
    },
    idLower: (info.id ?? "").toLowerCase(),
    pathLower: (info.path ?? "").toLowerCase(),
    modifiedMs: info.modified instanceof Date ? info.modified.getTime() : new Date(info.modified).getTime(),
  }
}

const tokenize = (query: string): string[] =>
  query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean)

/**
 * Rank sessions for a query. Lower scores sort first; with no query sessions
 * are ordered by most recent activity.
 */
export const rankSessions = <T extends SessionLike>(
  sessions: PreparedSession<T>[],
  query: string,
  now: number = Date.now(),
  includeContent: boolean = true,
): PreparedSession<T>[] => {
  const tokens = tokenize(query)
  if (tokens.length === 0) {
    return [...sessions].sort((a, b) => b.modifiedMs - a.modifiedMs)
  }

  const scored: Array<{ session: PreparedSession<T>; score: number }> = []

  for (const session of sessions) {
    let total = 0
    let allMatched = true
    const metadata = `${session.title} ${session.cwdLower} ${session.firstLower}`

    for (const token of tokens) {
      let best: number | undefined
      const consider = (text: string, base: number) => {
        const idx = text.indexOf(token)
        if (idx < 0) return
        const value = base + Math.min(idx, 200)
        if (best === undefined || value < best) best = value
      }

      consider(session.nameLower, -500)
      consider(session.cwdLower, -320)
      consider(session.firstLower, -180)
      consider(session.idLower, -150)
      consider(session.pathLower, -140)
      // A content match can never score below -40. If metadata already
      // matched better, touching contentLower would force lowercasing the
      // whole transcript for no benefit.
      if (includeContent && (best === undefined || best > -40)) consider(session.contentLower, -40)

      if (best === undefined) {
        const fuzzy = fuzzyMatch(token, metadata)
        if (fuzzy.matches) best = 100 + fuzzy.score
      }

      if (best === undefined) {
        allMatched = false
        break
      }
      total += best
    }

    if (!allMatched) continue

    const ageDays = Math.max(0, (now - session.modifiedMs) / 86_400_000)
    total += Math.min(120, ageDays * 1.5)
    scored.push({ session, score: total })
  }

  scored.sort((a, b) => a.score - b.score || b.session.modifiedMs - a.session.modifiedMs)
  return scored.map((entry) => entry.session)
}

export interface RankSessionsAsyncOptions {
  now?: number
  signal?: AbortSignal
  yieldEveryMs?: number
  getContent: (session: PreparedSession<SessionLike>) => Promise<string>
  skipContent?: (session: PreparedSession<SessionLike>, token: string) => boolean
}

/**
 * Async transcript-aware ranking. Metadata is scored first; transcript text is
 * fetched only for sessions that actually need it, and work yields between
 * sessions so the TUI stays responsive while typing.
 */
export const rankSessionsAsync = async <T extends SessionLike>(
  sessions: PreparedSession<T>[],
  query: string,
  options: RankSessionsAsyncOptions,
): Promise<PreparedSession<T>[]> => {
  const tokens = tokenize(query)
  if (tokens.length === 0) {
    return [...sessions].sort((a, b) => b.modifiedMs - a.modifiedMs)
  }

  const { now = Date.now(), signal, yieldEveryMs = 8, getContent } = options
  const scored: Array<{ session: PreparedSession<T>; score: number }> = []
  let lastYield = Date.now()

  const maybeYield = async () => {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted")
    if (Date.now() - lastYield < yieldEveryMs) return
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    if (signal?.aborted) throw signal.reason ?? new Error("aborted")
    lastYield = Date.now()
  }

  for (const session of sessions) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted")
    let total = 0
    let allMatched = true
    let contentLower: string | undefined
    const metadata = `${session.title} ${session.cwdLower} ${session.firstLower}`

    for (const token of tokens) {
      let best: number | undefined
      const consider = (text: string, base: number) => {
        const idx = text.indexOf(token)
        if (idx < 0) return
        const value = base + Math.min(idx, 200)
        if (best === undefined || value < best) best = value
      }

      consider(session.nameLower, -500)
      consider(session.cwdLower, -320)
      consider(session.firstLower, -180)
      consider(session.idLower, -150)
      consider(session.pathLower, -140)
      if (best === undefined || best > -40) {
        if (!options.skipContent?.(session, token)) {
          if (contentLower === undefined) contentLower = await getContent(session)
          consider(contentLower, -40)
        }
      }

      if (best === undefined) {
        const fuzzy = fuzzyMatch(token, metadata)
        if (fuzzy.matches) best = 100 + fuzzy.score
      }

      if (best === undefined) {
        allMatched = false
        break
      }
      total += best
    }

    if (allMatched) {
      const ageDays = Math.max(0, (now - session.modifiedMs) / 86_400_000)
      total += Math.min(120, ageDays * 1.5)
      scored.push({ session, score: total })
    }
    await maybeYield()
  }

  scored.sort((a, b) => a.score - b.score || b.session.modifiedMs - a.session.modifiedMs)
  return scored.map((entry) => entry.session)
}

/** Minimal fuzzy matcher (all query characters in order) used for metadata. */
export const fuzzyMatch = (query: string, text: string): { matches: boolean; score: number } => {
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  if (!q) return { matches: true, score: 0 }
  if (q.length > t.length) return { matches: false, score: 0 }

  const positions: number[] = []
  let last = -1
  for (const char of q) {
    const idx = t.indexOf(char, last + 1)
    if (idx < 0) return { matches: false, score: 0 }
    positions.push(idx)
    last = idx
  }

  let score = 0
  let consecutive = 0
  let previous = -1
  for (const idx of positions) {
    if (idx === previous + 1) {
      consecutive++
      score -= consecutive * 5
    } else if (previous >= 0) {
      score += (idx - previous - 1) * 2
      consecutive = 0
    }
    if (idx === 0 || /[\s\-_./:]/.test(t[idx - 1] ?? "")) score -= 10
    score += idx * 0.1
    previous = idx
  }
  return { matches: true, score }
}

export const buildMatchPreview = <T extends SessionLike>(
  candidate: PreparedSession<T>,
  query: string,
  contentLower?: string | null,
  rawText?: string,
): string | undefined => {
  const tokens = tokenize(query)
  const content = contentLower === undefined ? candidate.contentLower : contentLower
  if (content) {
    for (const token of tokens) {
      const idx = content.indexOf(token)
      if (idx < 0) continue
      const original = rawText ?? candidate.info.allMessagesText ?? ""
      const start = Math.max(0, idx - 40)
      const end = Math.min(original.length, idx + token.length + 100)
      let snippet = normalizeSingleLine(original.slice(start, end))
      if (start > 0) snippet = `…${snippet}`
      if (end < original.length) snippet = `${snippet}…`
      if (snippet) return snippet
    }
  }
  const first = normalizeSingleLine(candidate.info.firstMessage ?? "")
  if (first && first !== "(no messages)") return first
  return undefined
}

export const shortenCwd = (cwd: string, home: string = homedir()): string => {
  if (!cwd) return "(unknown project)"
  const homeClean = home.replace(/[\\/]+$/, "")
  if (homeClean && (cwd === homeClean || cwd.startsWith(`${homeClean}/`) || cwd.startsWith(`${homeClean}\\`))) {
    return `~${cwd.slice(homeClean.length)}`
  }
  return cwd
}

export const formatAge = (date: Date, now: number = Date.now()): string => {
  const diffMs = Math.max(0, now - date.getTime())
  const seconds = Math.floor(diffMs / 1000)
  if (seconds < 60) return "just now"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo ago`
  const years = Math.floor(days / 365)
  return `${years}y ago`
}

export const expandHome = (path: string, home: string = homedir()): string => {
  if (path === "~") return home
  if (path.startsWith("~/") || path.startsWith("~\\")) return `${home}${path.slice(1)}`
  return path
}

export const collectExtraSessionDirs = (settings: unknown, home: string = homedir()): string[] => {
  const raw = (settings as { sessionSearch?: { extraDirs?: unknown } } | undefined)?.sessionSearch?.extraDirs
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const dirs: string[] = []
  for (const value of raw) {
    if (typeof value !== "string") continue
    const trimmed = value.trim()
    if (!trimmed) continue
    const expanded = resolve(expandHome(trimmed, home))
    if (seen.has(expanded)) continue
    seen.add(expanded)
    dirs.push(expanded)
  }
  return dirs
}
