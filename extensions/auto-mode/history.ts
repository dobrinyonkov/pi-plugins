import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { check } from "./rules"

// Evidence for review only. Never authorize a delete based on a filename.
function stamp(path: string) {
  const s = lstatSync(path, { throwIfNoEntry: false, bigint: true })
  return s?.isFile() && s.nlink === 1n ? [s.dev, s.ino, s.ctimeNs, s.size].join(":") : undefined
}

// Use Linux process identity, not just the number printed by a shell. Never
// forward argv, environment or output; a reported PID is not proof of ownership.
function identity(pid: string, cwd: string) {
  const dir = `/proc/${pid}`
  try {
    if (Number(pid) <= 1 || statSync(dir).uid !== process.getuid?.() || readlinkSync(`${dir}/cwd`) !== cwd) return
    const stat = readFileSync(`${dir}/stat`, "utf8")
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
    if (start) return start + ":" + readlinkSync(`${dir}/exe`)
  } catch { /* exited, inaccessible or not Linux */ }
}

export class History {
  private launches = new Map<string, string>()
  private processes = new Map<string, string>()

  shell(id: string, cwd: string, command: string) {
    if (id && /(?<!&)&\s*echo\s+\$!\s*$/.test(command)) this.launches.set(id, cwd)
  }
  private files = new Map<string, string>()
  private pending = new Map<string, string>()

  before(id: string, cwd: string, path: string) {
    if (!id || check("edit", [path], cwd) !== "allow") return
    const full = resolve(cwd, path)
    if (!lstatSync(full, { throwIfNoEntry: false }) || this.files.get(full) && this.files.get(full) === stamp(full)) {
      this.pending.set(id, full)
    }
  }

  finish(id: string, ok: boolean, output?: unknown) {
    const cwd = this.launches.get(id)
    this.launches.delete(id)
    if (cwd && ok && Array.isArray(output) && output.length === 1 && output[0]?.type === "text") {
      const pid = String(output[0].text).trim()
      if (/^[1-9]\d{0,7}$/.test(pid)) {
        const tag = identity(pid, cwd)
        if (tag) this.processes.set(pid, tag)
      }
    }
    const path = this.pending.get(id)
    this.pending.delete(id)
    if (!path || !ok) return
    const current = stamp(path)
    if (current) this.files.set(path, current)
  }

  relevant(command: string, cwd = "") {
    const notes: string[] = []
    const pid = /\bkill\s+(?:-(?:TERM|INT|15|2)\s+)?([1-9]\d{0,7})\b/.exec(command)?.[1]
    if (pid) {
      const tag = identity(pid, cwd)
      if (tag && this.processes.get(pid) === tag) {
        notes.push(`PID ${pid} was reported by a successful background launch this session; same user, project cwd, executable and start time. Not proof of ownership.`)
      }
    }
    for (const [file, version] of this.files) {
      if (!command.includes(file.split("/").at(-1)!) || file.length > 300) continue
      if (stamp(file) === version) notes.push("Created this session, unchanged since agent write: " + file)
      if (notes.length === 4) break
    }
    return notes
  }
}
