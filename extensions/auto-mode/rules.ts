// Actions/resources come from toAction() in index.ts: read/ls = path, write/edit = "edit" path, find = "glob" pattern, bash = "shell" command.
// pi has no permission config, so ask-by-default reads (.env) are left to the classifier here.
import { posix } from "path"
export type Verdict = "allow" | "deny" | "unknown"

const DANGEROUS = [
  /\b(curl|wget)\b[^|;]*\|\s*(sudo\s+)?(ba|z)?sh\b/,
  /\b(curl|wget)\b[^|;]*\|\s*(sudo\s+)?(python\d*|perl|ruby|node)\b/,
  /\b(ba|z)?sh\s+(-c\s+)?["']?(<\(|\$\()\s*(curl|wget)\b/,
  /\bgit\b[^;&|]*\bpush\b[^;&|]*(--force\b|\s-\w*f|\s\+\S|\s:\S)/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\b[^;&|]*\s-\w*f/,
  /\brm\s+(-\w+\s+|--\w+\s+)*(-\w*[rR]\w*|--recursive)\s+(-\w+\s+|--\w+\s+)*["']?(\/\*?|~\/?|\$HOME\/?)["']?(\s|$)/,
  /\brm\b[^;&|]*--no-preserve-root/,
  /\bterraform\s+destroy\b/,
  /\b(curl|wget)\b[^;&|]*--insecure\b|\bgit\s+(commit|push)\b[^;&|]*--no-verify\b/,
]
const SECRET = /(^|\/)(\.env(\.(?!example$).*)?|\.envrc|\.ssh|\.aws|id_(rsa|ed25519|ecdsa|dsa)[^/]*|[^/]*\.(pem|key|p12|pfx|env)|\.npmrc|\.netrc|\.git-credentials|\.kube|\.docker|\.pgpass|credentials|\.git\/config)(\/|$)/
const secret = (r: string) => SECRET.test(r.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, ""))

const PROTECTED = /(^|\/)(package\.json|agents\.md|makefile|\.\w*rc|\.gitconfig|\.gitmodules|\.gitattributes)$|(^|\/)(\.husky|\.github|node_modules|\.git|\.pi)(\/|$)/

const one = (action: string, r: string, cwd: string): Verdict => {
  cwd = posix.resolve(cwd)
  const inside = (p: string) => p === cwd || p.startsWith(cwd + "/")
  if (action === "shell") return DANGEROUS.some((p) => p.test(r)) ? "deny" : "unknown"
  if (action === "grep") return "unknown"
  if (action === "glob") return r.includes("..") || /[[?]/.test(r) || (r.startsWith("/") && !inside(posix.normalize(r))) || secret(r) ? "unknown" : "allow"
  if (action === "read" || action === "edit") {
    r = r.replace(/\\/g, "/")
    if (!r || r.startsWith("~") || /^[a-z]:/i.test(r)) return "unknown"
    const p = posix.resolve(cwd, r)
    if (!inside(p) || secret(r) || secret(p)) return "unknown"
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
