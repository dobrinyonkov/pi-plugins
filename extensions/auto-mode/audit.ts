import { closeSync, constants, fstatSync, mkdirSync, openSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"

export function audit(session: string, call: string, action: string, rule: string, decision: string, ms: number, override?: boolean) {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const fd = openSync(join(dir, "auto-mode.jsonl"), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error("unsafe log")
    const id = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16)
    writeSync(fd, JSON.stringify({ time: new Date(), session: id(session), call: id(call), action, rule, decision, ms, override }) + "\n")
  } finally { closeSync(fd) }
}
