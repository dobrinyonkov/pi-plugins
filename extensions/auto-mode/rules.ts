// Actions/resources come from toAction() in index.ts: read/ls = path, write/edit = "edit" path, find = "glob" pattern, bash = "shell" command.
// pi has no permission config, so ask-by-default reads (.env) are left to the classifier here.
import { screenShell } from "./substitution"
import { lstatSync } from "node:fs"
import { posix } from "node:path"
export type Verdict = "allow" | "deny" | "unknown"

// Reject opaque shell evaluation and common destructive operations locally.
// A non-match never grants permission; the classifier must still approve.
const DANGEROUS = [
  /\b(?:eval|exec)\s|\b(?:ba|da|z|k)?sh\s+-\w*c\b/,
  /\b(?:curl|wget)\b[^;\n]*\|/,
  /\bgit\b[^;&|]*\b(?:reset\b[^;&|]*--hard|clean\b[^;&|]*--force|push\b[^;&|]*--delete)\b/,
  /\b(?:curl|wget)\b[^;&|]*\s-\w*k\b/,
  /\b(ba|z)?sh\s+(-c\s+)?["']?(<\(|\$\()\s*(curl|wget)\b/,
  /\bgit\b[^;&|]*\bpush\b[^;&|]*(--force\b|\s-\w*f|\s\+\S|\s:\S)/,
  /\bgit\b[^;&|]*\bclean\b[^;&|]*\s-\w*f/,
  /\brm\b[^;&|]*--no-preserve-root/,
  /\bterraform\s+destroy\b/,
  /\b(curl|wget)\b[^;&|]*--insecure\b|\bgit\s+(commit|push)\b[^;&|]*--no-verify\b/,
]

// Check recursive deletion independently of flag order. This conservative token
// scan is not a shell interpreter; no command is ever auto-allowed by it.
function dangerousShell(source: string) {
  const command = screenShell(source)
  if (command === undefined) return true
  const normalized = command.replace(/\\\r?\n/g, "").replace(/["'\\]/g, "")
  if (DANGEROUS.some((p) => p.test(command) || p.test(normalized))) return true
  for (const part of normalized.split(/[;&|]/)) {
    const words = part.split(/\s+/)
    const rm = words.findIndex((w) => posix.basename(w) === "rm")
    if (rm < 0) continue
    const args = words.slice(rm + 1)
    if (args.some((w) => w === "--recursive" || /^-\w*[rR]/.test(w)) &&
        args.some((w) => /^(?:\/+\**|(?:~|\$HOME|\$\{HOME\}|\.{1,2})(?:\/+\**)?)$/.test(w))) return true
  }
  return false
}

const SECRET = /(^|\/)(\.env(\.(?!example$).*)?|\.envrc|\.ssh|\.aws|id_(rsa|ed25519|ecdsa|dsa)[^/]*|[^/]*\.(pem|key|p12|pfx|env)|\.npmrc|\.netrc|\.git-credentials|\.kube|\.docker|\.pgpass|credentials|\.git\/config)(\/|$)/
const secret = (r: string) => SECRET.test(r.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, ""))

const PROTECTED = /(^|\/)(package\.json|agents\.md|makefile|\.\w*rc|\.gitconfig|\.gitmodules|\.gitattributes)$|(^|\/)(\.husky|\.github|node_modules|\.git|\.pi)(\/|$)/

// Check every existing component, including dangling links and parents of new files.
// Never ask the model to approve a misleading path that hides its actual target.
export function linkedPath(cwd: string, path: string): boolean {
  let current = posix.isAbsolute(path) ? "/" : cwd
  for (const part of path.split("/")) {
    if (!part || part === ".") continue
    current = posix.resolve(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) return true
  }
  return false
}

const one = (action: string, r: string, cwd: string): Verdict => {
  cwd = posix.resolve(cwd)
  const inside = (p: string) => p === cwd || p.startsWith(cwd + "/")
  if (action === "shell") {
    if (r.length > 32000) return "deny"
    if (r === "true") return "allow"
    return dangerousShell(r) ? "deny" : "unknown"
  }
  if (action === "grep") return "unknown"
  if (action === "glob") {
    if (!r || r.startsWith("~") || r.includes("..") || /[[?{}\\]/.test(r) || !inside(posix.resolve(cwd, r)) || secret(r)) return "unknown"
    return linkedPath(cwd, r.split("*")[0]) ? "deny" : "allow"
  }
  if (action === "read" || action === "edit") {
    if (r.includes("\\")) return "unknown"
    if (!r || r.startsWith("~") || /^[a-z]:/i.test(r)) return "unknown"
    const p = posix.resolve(cwd, r)
    if (!inside(p) || secret(r) || secret(p)) return "unknown"
    if (linkedPath(cwd, r)) return "deny"
    if (action === "edit" && PROTECTED.test(p.toLowerCase())) return "unknown"
    return "allow"
  }
  return "unknown"
}

export function check(action: string, resources: string[], cwd: string): Verdict {
  const v = resources.map((r) => one(action, r, cwd))
  if (v.includes("deny")) return "deny"
  return v.length && v.every((x) => x === "allow") ? "allow" : "unknown"
}
