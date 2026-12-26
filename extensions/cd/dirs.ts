import { readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join, relative, resolve } from "node:path"

export interface CdConfig {
	root: string
	levels: number
	includeHidden: boolean
	exclude: string[]
}

export const DEFAULT_EXCLUDE = [
	"node_modules",
	".git",
	"dist",
	"build",
	"target",
	".next",
	".cache",
	".venv",
	"venv",
	"__pycache__",
]

export const expandHome = (path: string, home: string = homedir()): string => {
	if (path === "~") return home
	if (path.startsWith("~/") || path.startsWith("~\\")) return `${home}${path.slice(1)}`
	return path
}

export const resolveRoot = (root: string, home: string = homedir()): string => {
	const expanded = expandHome(root, home)
	return resolve(expanded.startsWith("/") ? expanded : join(home, expanded))
}

export const resolveCdConfig = (raw: unknown, home: string = homedir()): CdConfig => {
	const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
	const rootValue = typeof value.root === "string" && value.root.trim() ? value.root.trim() : "~"
	const rawLevels = typeof value.levels === "number" ? value.levels : typeof value.depth === "number" ? value.depth : 2
	const levels = Number.isFinite(rawLevels) ? Math.max(0, Math.min(10, Math.floor(rawLevels))) : 2
	const includeHidden = value.includeHidden === true
	const exclude = Array.isArray(value.exclude)
		? value.exclude.filter((item): item is string => typeof item === "string" && item.length > 0)
		: DEFAULT_EXCLUDE

	return {
		root: resolveRoot(rootValue, home),
		levels,
		includeHidden,
		exclude,
	}
}

export interface ScanOptions {
	root: string
	levels: number
	includeHidden: boolean
	exclude: string[]
	signal?: AbortSignal
	onProgress?: (count: number) => void
}

/**
 * Collect root and its subdirectories up to `levels` nesting levels below it.
 * Symlinks are skipped to avoid loops and escaping the configured root.
 */
export const scanDirectories = async (options: ScanOptions): Promise<string[]> => {
	const exclude = new Set(options.exclude)
	const results: string[] = [options.root]
	let frontier: Array<{ dir: string; depth: number }> = [{ dir: options.root, depth: 0 }]

	while (frontier.length > 0) {
		if (options.signal?.aborted) return results
		frontier = frontier.filter(({ depth }) => depth < options.levels)
		if (frontier.length === 0) break
		const nextFrontier: Array<{ dir: string; depth: number }> = []

		const listings = await Promise.all(
			frontier.map(async ({ dir, depth }) => {
				try {
					const entries = await readdir(dir, { withFileTypes: true })
					return { dir, depth, entries }
				} catch {
					return { dir, depth, entries: [] }
				}
			}),
		)

		for (const { dir, depth, entries } of listings) {
			const children = entries.filter(
				(entry) =>
					!entry.isSymbolicLink() &&
					entry.isDirectory() &&
					(options.includeHidden || !entry.name.startsWith(".")) &&
					!exclude.has(entry.name),
			)
			children.sort((a, b) => a.name.localeCompare(b.name))
			for (const entry of children) {
				if (options.signal?.aborted) return results
				const fullPath = join(dir, entry.name)
				results.push(fullPath)
				if (depth + 1 < options.levels) {
					nextFrontier.push({ dir: fullPath, depth: depth + 1 })
				}
			}
		}

		frontier = nextFrontier
		options.onProgress?.(results.length)
	}

	options.onProgress?.(results.length)
	return results
}

export const shortenHome = (path: string, home: string = homedir()): string => {
	const cleanHome = home.replace(/[\\/]+$/, "")
	if (cleanHome && (path === cleanHome || path.startsWith(`${cleanHome}/`) || path.startsWith(`${cleanHome}\\`))) {
		return `~${path.slice(cleanHome.length)}`
	}
	return path
}

export const relativeToRoot = (root: string, path: string): string => {
	const rel = relative(root, path)
	return rel === "" ? "" : rel
}

const fuzzyMatch = (query: string, text: string): { matches: boolean; score: number } => {
	if (!query) return { matches: true, score: 0 }
	if (query.length > text.length) return { matches: false, score: 0 }

	let last = -1
	let score = 0
	let consecutive = 0
	let previous = -1
	for (const char of query) {
		const idx = text.indexOf(char, last + 1)
		if (idx < 0) return { matches: false, score: 0 }
		if (idx === previous + 1) {
			consecutive++
			score -= consecutive * 5
		} else if (previous >= 0) {
			score += (idx - previous - 1) * 2
			consecutive = 0
		}
		if (idx === 0 || /[\s\-_./:]/.test(text[idx - 1] ?? "")) score -= 10
		score += idx * 0.1
		previous = idx
		last = idx
	}
	return { matches: true, score }
}

const tokenize = (query: string): string[] =>
	query
		.toLowerCase()
		.trim()
		.split(/\s+/)
		.filter(Boolean)

const scoreToken = (token: string, relPath: string, base: string): number | undefined => {
	if (base === token) return -1000
	if (base.startsWith(token)) return -800 + base.length * 0.01
	const baseIndex = base.indexOf(token)
	if (baseIndex >= 0) return -600 + baseIndex
	const pathIndex = relPath.indexOf(token)
	if (pathIndex >= 0) return -250 + Math.min(pathIndex, 200)
	const fuzzy = fuzzyMatch(token, relPath)
	if (fuzzy.matches) return 100 + fuzzy.score
	return undefined
}

/** Filter and rank directories. Every query token must match; no query lists shallower paths first. */
export const rankDirectories = (directories: string[], query: string, root: string): string[] => {
	const tokens = tokenize(query)
	if (tokens.length === 0) {
		const prepared = directories.map((path) => ({
			path,
			depth: relativeToRoot(root, path).split("/").filter(Boolean).length,
		}))
		prepared.sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path))
		return prepared.map((item) => item.path)
	}

	const scored: Array<{ path: string; score: number }> = []
	for (const dir of directories) {
		const relPath = relativeToRoot(root, dir).toLowerCase()
		const base = relPath.includes("/") ? relPath.slice(relPath.lastIndexOf("/") + 1) : relPath
		let total = 0
		let matched = true
		for (const token of tokens) {
			const score = scoreToken(token, relPath, base)
			if (score === undefined) {
				matched = false
				break
			}
			total += score
		}
		if (!matched) continue
		const depth = relPath.split("/").filter(Boolean).length
		total += depth * 4 + relPath.length * 0.05
		scored.push({ path: dir, score: total })
	}

	scored.sort((a, b) => a.score - b.score || a.path.localeCompare(b.path))
	return scored.map((item) => item.path)
}
