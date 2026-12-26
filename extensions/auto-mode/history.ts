import { lstatSync } from "node:fs"
import { resolve } from "node:path"
import { check } from "./rules"

// Evidence for review only. Never authorize a delete based on a filename.
function stamp(path: string) {
  const s = lstatSync(path, { throwIfNoEntry: false, bigint: true })
  return s?.isFile() && s.nlink === 1n ? [s.dev, s.ino, s.ctimeNs, s.size].join(":") : undefined
}

export class History {
  private files = new Map<string, string>()
  private pending = new Map<string, string>()

  before(id: string, cwd: string, path: string) {
    if (!id || check("edit", [path], cwd) !== "allow") return
    const full = resolve(cwd, path)
    if (!lstatSync(full, { throwIfNoEntry: false }) || this.files.get(full) && this.files.get(full) === stamp(full)) {
      this.pending.set(id, full)
    }
  }

  finish(id: string, ok: boolean) {
    const path = this.pending.get(id)
    this.pending.delete(id)
    if (!path || !ok) return
    const current = stamp(path)
    if (current) this.files.set(path, current)
  }

  relevant(command: string) {
    const notes: string[] = []
    for (const [file, version] of this.files) {
      if (!command.includes(file.split("/").at(-1)!) || file.length > 300) continue
      if (stamp(file) === version) notes.push("Created this session, unchanged since agent write: " + file)
      if (notes.length === 4) break
    }
    return notes
  }
}
