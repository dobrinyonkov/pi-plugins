// Only distinguishes opaque shell evaluation from literal script text.
// This never grants approval. The full command still goes through destructive
// checks and classifier review, including the contents of the script.
export function opaque(command: string) {
  if (/^(?:cd [\w./-]+ && )?(?:bun|node) -e '[^']*'\s*$/.test(command)) return false
  const doc = /^(?:cd [\w./-]+ && )?cat > ?[\w./-]+ <<'(\w+)'\n/.exec(command)
  if (doc) {
    const end = command.indexOf("\n" + doc[1], doc[0].length - 1)
    if (end >= 0) command = command.slice(end)
  }
  // Only simple listing assignments; no nested commands or redirects.
  const rest = command.replace(/^[a-zA-Z_]\w*=\$\(ls(?: [\w./~*+-]+)+(?: *\| *(?:sort|head|tail)(?: [\w+-]+)*)*\)(?=;|\n|$)/, "")
  return /`|\$\(/.test(rest.replace(/\\\r?\n/g, "").replace(/["'\\]/g, ""))
}
