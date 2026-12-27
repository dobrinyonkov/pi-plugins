import { forEachChild, parse, type CommandNode, type SyntaxNode } from "unbash"

// Only route narrowly understood expansions to review. Never execute source.
const probes = [
  /^mktemp -d$/, /^go env GOROOT$/, /^seq \d+ \d+$/,
  /^ls(?: [\w./~*+-]+)+(?: *\| *(?:sort|head|tail)(?: [\w+-]+)*)*$/,
  /^readlink \/proc\/(?:\d+|\$pid)\/cwd$/,
  /^ps -p (?:\d+|"?\$pid"?) -o (?:args|comm)=$/,
]

// A literal grep pattern can contain pipes (alternation), but cannot add
// commands, read pattern files or name additional inputs.
function grepFilter(node: CommandNode) {
  if (node.type !== "Command" || node.name?.text !== "grep" || node.prefix.length || node.redirects.length) return false
  const pattern = node.args.at(-1)
  if (pattern?.type !== "Word" || pattern.value.startsWith("-")) return false
  if (!/^(?:[\w.:-]+|'[^']*'|"[^"$`\\]*")$/.test(pattern.text)) return false
  return node.args.slice(0, -1).every(arg => arg.type === "Word" && /^-[EiFnwo]+$/.test(arg.text))
}

// Return the source for the remaining conservative regex checks, masking
// only recognized subcommand names and preview pipes.
// A parse failure or opaque expansion is a local denial, not an approval.
export function screenShell(source: string): string | undefined {
  const masks: [number, number][] = []
  let blocked = false
  function visit(node: SyntaxNode) {
    if (blocked) return
    switch (node.type) {
      case "Script":
        if (node.errors?.length) blocked = true
        break
      case "ArithmeticCommandExpansion":
      case "ProcessSubstitution":
        blocked = true
        break
      case "CommandExpansion": {
        const raw = source.slice(node.pos, node.end)
        if (!raw.startsWith("$(") || !raw.endsWith(")") || !probes.some(p => p.test(raw.slice(2, -1)))) blocked = true
        break
      }
      case "Command": {
        const name = node.name?.text
        if (!name) break
        const first = node.args[0]
        if (name === "agent-browser" && first?.type === "Word" && first.text === "eval") {
          masks.push([first.pos, first.end])
        }
        if (name === "docker") {
          const sub = first?.type === "Word" && first.text === "compose" ? node.args[1] : first
          if (sub?.type === "Word" && sub.text === "exec") masks.push([sub.pos, sub.end])
        }
        break
      }
      case "Pipeline": {
        const [request, ...stages] = node.commands
        if (request.type !== "Command" || request.name?.text !== "curl" || node.operators.some(op => op !== "|")) break
        const last = stages.at(-1)
        if (last && /^head(?: +-[cn] +\d+| +-\d+)?$/.test(source.slice(last.pos, last.end))) stages.pop()
        if (stages.length && (stages.length !== 1 || !grepFilter(stages[0]))) break
        // Mask only pipes after curl (including literal regex alternation).
        // Leave TLS flags, other pipelines and the full classifier input intact.
        for (let i = request.end; i < node.end; i++) {
          if (source[i] === "|") masks.push([i, i + 1])
        }
        break
      }
    }
    forEachChild(node, visit)
  }
  try { visit(parse(source)) } catch { return }
  if (blocked) return
  if (!masks.length) return source
  const chars = source.split("")
  for (const [start, end] of masks) chars.fill(" ", start, end)
  return chars.join("")
}
