import { mkdirSync } from "node:fs"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { getAgentDir } from "@earendil-works/pi-coding-agent"

export interface StoredTranscript {
  mtimeMs: number
  size: number
  content: string
}

export interface TranscriptStore {
  listMeta(): Map<string, { mtimeMs: number; size: number }>
  get(path: string): StoredTranscript | undefined
  upsert(path: string, mtimeMs: number, size: number, content: string): void
  search(token: string): Set<string> | null
  prune(paths: Set<string>): void
  close(): void
}

const openDatabase = async (filePath: string): Promise<any | null> => {
  try {
    const mod: any = await import("bun:sqlite")
    if (mod?.Database) return new mod.Database(filePath)
  } catch {
    // Not running under Bun.
  }
  try {
    const mod: any = await import("node:sqlite")
    if (mod?.DatabaseSync) return new mod.DatabaseSync(filePath)
  } catch {
    // SQLite is unavailable in this runtime.
  }
  return null
}

const prepare = (db: any, sql: string): any =>
  typeof db.prepare === "function" ? db.prepare(sql) : db.query(sql)

const createStore = (db: any): TranscriptStore => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcripts (
      path TEXT PRIMARY KEY,
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL,
      content TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS transcripts_fts USING fts5(
      path UNINDEXED,
      content,
      tokenize='trigram'
    );
  `)

  const deleteMeta = prepare(db, "DELETE FROM transcripts WHERE path = ?")
  const deleteFts = prepare(db, "DELETE FROM transcripts_fts WHERE path = ?")
  const insertMeta = prepare(db, "INSERT INTO transcripts(path, mtime_ms, size, content) VALUES (?, ?, ?, ?)")
  const insertFts = prepare(db, "INSERT INTO transcripts_fts(path, content) VALUES (?, ?)")
  const selectMetaAll = prepare(db, "SELECT path, mtime_ms, size FROM transcripts")
  const selectMeta = prepare(db, "SELECT path, mtime_ms, size, content FROM transcripts WHERE path = ?")
  const searchSql = prepare(db, "SELECT path FROM transcripts_fts WHERE transcripts_fts MATCH ?")

  return {
    listMeta() {
      const result = new Map<string, { mtimeMs: number; size: number }>()
      for (const row of selectMetaAll.all() as any[]) {
        result.set(String(row.path), { mtimeMs: Number(row.mtime_ms), size: Number(row.size) })
      }
      return result
    },
    get(path) {
      const row = selectMeta.get(path) as any
      if (!row) return undefined
      return {
        mtimeMs: Number(row.mtime_ms),
        size: Number(row.size),
        content: String(row.content ?? ""),
      }
    },
    upsert(path, mtimeMs, size, content) {
      deleteFts.run(path)
      deleteMeta.run(path)
      insertMeta.run(path, mtimeMs, size, content)
      insertFts.run(path, content)
    },
    search(token) {
      if (token.length < 3) return null
      try {
        const query = `"${token.replace(/"/g, '""')}"`
        const rows = searchSql.all(query) as any[]
        return new Set(rows.map((row) => String(row.path)))
      } catch {
        return null
      }
    },
    prune(paths) {
      for (const row of selectMetaAll.all() as any[]) {
        const path = String(row.path)
        if (!paths.has(path)) {
          deleteFts.run(path)
          deleteMeta.run(path)
        }
      }
    },
    close() {
      try {
        db.close()
      } catch {
        // Ignore close errors.
      }
    },
  }
}

export const openTranscriptStore = async (): Promise<TranscriptStore | null> => {
  try {
    const dir = getAgentDir()
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, "session-search.sqlite")
    const db = await openDatabase(filePath)
    if (!db) return null
    return createStore(db)
  } catch {
    return null
  }
}

const metadataCachePath = () => join(getAgentDir(), "session-search-metadata.json")

export interface CachedSessionMeta {
  mtimeMs: number
  size: number
  id: string
  cwd: string
  name?: string
  parentSessionPath?: string
  created: number
  modified: number
  messageCount: number
  firstMessage: string
}

export const loadMetadataCache = async (): Promise<Map<string, CachedSessionMeta>> => {
  const result = new Map<string, CachedSessionMeta>()
  try {
    const { readFile } = await import("node:fs/promises")
    const raw = await readFile(metadataCachePath(), "utf8")
    const parsed = JSON.parse(raw)
    if (parsed?.version !== 1 || !parsed.sessions || typeof parsed.sessions !== "object") return result
    for (const [path, value] of Object.entries(parsed.sessions as Record<string, any>)) {
      if (!value || typeof value !== "object") continue
      result.set(path, {
        mtimeMs: Number(value.mtimeMs),
        size: Number(value.size),
        id: String(value.id ?? ""),
        cwd: String(value.cwd ?? ""),
        name: typeof value.name === "string" ? value.name : undefined,
        parentSessionPath: typeof value.parentSessionPath === "string" ? value.parentSessionPath : undefined,
        created: Number(value.created),
        modified: Number(value.modified),
        messageCount: Number(value.messageCount ?? 0),
        firstMessage: String(value.firstMessage ?? "(no messages)"),
      })
    }
  } catch {
    // Missing/corrupt cache is fine.
  }
  return result
}

export const saveMetadataCache = async (sessions: Map<string, CachedSessionMeta>): Promise<void> => {
  try {
    const filePath = metadataCachePath()
    const dir = dirname(filePath)
    await mkdir(dir, { recursive: true })
    const payload = JSON.stringify({
      version: 1,
      sessions: Object.fromEntries(sessions),
    })
    const temp = `${filePath}.${process.pid}.tmp`
    await writeFile(temp, payload)
    await rename(temp, filePath)
  } catch {
    // Best-effort cache.
  }
}
