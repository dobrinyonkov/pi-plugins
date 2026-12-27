/**
 * Quick directory switcher.
 *
 * `/cd` scans directories under a configurable root (default: home), up to a
 * configurable nesting depth, and opens a filterable picker. Selecting a
 * directory starts a new Pi session in that directory.
 *
 * Settings (~/.pi/agent/settings.json or project .pi/settings.json):
 *
 *   {
 *     "cd": {
 *       "root": "~",
 *       "levels": 2,
 *       "includeHidden": false,
 *       "exclude": ["node_modules", ".git", "dist", "build"]
 *     }
 *   }
 *
 * Usage:
 *   /cd              open picker
 *   /cd foo bar      open picker pre-filtered
 *   /cd config ...   show/set/unset/reset settings
 */

import { randomUUID } from "node:crypto"
import { mkdir, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, resolve } from "node:path"
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent"
import {
	type Component,
	type Focusable,
	Input,
	type KeybindingsManager,
	type Theme,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui"
import { rankDirectories, resolveCdConfig, scanDirectories, shortenHome } from "./dirs"
import {
	boolParam,
	handleSettingsCommand,
	intParam,
	listParam,
	PluginSettings,
	splitArgs,
	stringParam,
} from "../lib/config"

const MAX_VISIBLE = 10

class DirectoryPicker implements Component, Focusable {
	readonly capturesViewportInput = true

	private readonly input: Input
	private readonly tui: TUI
	private readonly theme: Theme
	private readonly keybindings: KeybindingsManager
	private readonly done: (result: string | undefined) => void
	private readonly controller = new AbortController()
	private readonly home: string
	private readonly root: string
	private readonly levels: number
	private readonly includeHidden: boolean
	private readonly exclude: string[]

	private directories: string[] = []
	private filtered: string[] = []
	private selectedIndex = 0
	private loading = true
	private error: string | undefined
	private finished = false
	private focusedValue = false
	private cachedWidth: number | undefined
	private cachedLines: string[] | undefined

	constructor(options: {
		tui: TUI
		theme: Theme
		keybindings: KeybindingsManager
		done: (result: string | undefined) => void
		initialQuery: string
		root: string
		levels: number
		includeHidden: boolean
		exclude: string[]
		home: string
	}) {
		this.tui = options.tui
		this.theme = options.theme
		this.keybindings = options.keybindings
		this.done = options.done
		this.home = options.home
		this.root = options.root
		this.levels = options.levels
		this.includeHidden = options.includeHidden
		this.exclude = options.exclude
		this.input = new Input({
			prompt: "Directory: ",
			placeholder: "type to filter directories…",
		})
		if (options.initialQuery.trim()) this.input.setValue(options.initialQuery.trim())
		void this.load()
	}

	get focused(): boolean {
		return this.focusedValue
	}

	set focused(value: boolean) {
		this.focusedValue = value
		this.input.focused = value
	}

	invalidate(): void {
		this.cachedWidth = undefined
		this.cachedLines = undefined
		this.input.invalidate()
	}

	private refresh(): void {
		this.invalidate()
		this.tui.requestRender()
	}

	private async load(): Promise<void> {
		try {
			const directories = await scanDirectories({
				root: this.root,
				levels: this.levels,
				includeHidden: this.includeHidden,
				exclude: this.exclude,
				signal: this.controller.signal,
				onProgress: () => {
					if (this.loading) this.refresh()
				},
			})
			if (this.finished) return
			this.directories = directories
			this.loading = false
			this.recompute()
			this.refresh()
		} catch (error) {
			if (this.finished || this.controller.signal.aborted) return
			this.loading = false
			this.error = error instanceof Error ? error.message : String(error)
			this.refresh()
		}
	}

	private recompute(): void {
		this.filtered = rankDirectories(this.directories, this.input.getValue(), this.root)
		if (this.selectedIndex >= this.filtered.length) {
			this.selectedIndex = Math.max(0, this.filtered.length - 1)
		}
	}

	private cancel(): void {
		if (this.finished) return
		this.finished = true
		this.controller.abort()
		this.done(undefined)
	}

	private confirm(): void {
		if (this.finished || this.loading) return
		const picked = this.filtered[this.selectedIndex]
		if (!picked) return
		this.finished = true
		this.controller.abort()
		this.done(picked)
	}

	private move(delta: number): void {
		if (this.filtered.length === 0) return
		this.selectedIndex = (this.selectedIndex + delta + this.filtered.length) % this.filtered.length
		this.refresh()
	}

	private page(delta: number): void {
		if (this.filtered.length === 0) return
		const next = Math.max(0, Math.min(this.filtered.length - 1, this.selectedIndex + delta * MAX_VISIBLE))
		if (next === this.selectedIndex) return
		this.selectedIndex = next
		this.refresh()
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.cancel()
			return
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			this.confirm()
			return
		}
		if (!this.loading) {
			if (this.keybindings.matches(data, "tui.select.up")) {
				this.move(-1)
				return
			}
			if (this.keybindings.matches(data, "tui.select.down")) {
				this.move(1)
				return
			}
			if (this.keybindings.matches(data, "tui.select.pageUp")) {
				this.page(-1)
				return
			}
			if (this.keybindings.matches(data, "tui.select.pageDown")) {
				this.page(1)
				return
			}
		}

		const before = this.input.getValue()
		this.input.handleInput(data)
		if (this.input.getValue() !== before) {
			this.selectedIndex = 0
			this.recompute()
		}
		this.refresh()
	}

	private renderList(width: number): string[] {
		const theme = this.theme
		if (this.filtered.length === 0) {
			return [theme.fg("warning", "  No matching directories")]
		}

		const lines: string[] = []
		const visibleCount = Math.min(MAX_VISIBLE, this.filtered.length)
		const start = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(visibleCount / 2), this.filtered.length - visibleCount),
		)
		const end = Math.min(start + visibleCount, this.filtered.length)

		for (let index = start; index < end; index++) {
			const path = this.filtered[index]!
			const isSelected = index === this.selectedIndex
			const prefix = isSelected ? theme.fg("accent", "→ ") : "  "
			const label = shortenHome(path, this.home)
			const clipped = truncateToWidth(label, Math.max(1, width - 2), "…")
			lines.push(`${prefix}${isSelected ? theme.fg("accent", theme.bold(clipped)) : clipped}`)
		}

		if (this.filtered.length > visibleCount) {
			lines.push(theme.fg("dim", `  (${this.selectedIndex + 1}/${this.filtered.length})`))
		}
		return lines
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines

		const theme = this.theme
		const lines: string[] = []
		lines.push(theme.fg("accent", theme.bold("Change directory")))
		lines.push(
			theme.fg(
				"dim",
				truncateToWidth(
					`Searching ${shortenHome(this.root, this.home)} · ${this.levels} level${this.levels === 1 ? "" : "s"}`,
					width,
					"…",
				),
			),
		)
		for (const line of this.input.render(width)) {
			lines.push(truncateToWidth(line, width))
		}
		lines.push(theme.fg("border", "─".repeat(Math.max(1, width))))

		if (this.loading) {
			const progress = this.directories.length > 0 ? ` ${this.directories.length} found` : "…"
			lines.push(theme.fg("dim", `Scanning directories${progress}`))
		} else if (this.error) {
			lines.push(theme.fg("error", truncateToWidth(`Failed to scan directories: ${this.error}`, width, "…")))
		} else {
			const query = this.input.getValue().trim()
			const summary = query
				? `${this.filtered.length} match${this.filtered.length === 1 ? "" : "es"} of ${this.directories.length} directories`
				: `${this.directories.length} director${this.directories.length === 1 ? "y" : "ies"}`
			lines.push(theme.fg("dim", summary))
			lines.push(...this.renderList(width).map((line) => truncateToWidth(line, width)))
		}

		lines.push(theme.fg("border", "─".repeat(Math.max(1, width))))
		lines.push(
			theme.fg(
				"dim",
				truncateToWidth("type to filter · ↑↓ move · enter open new session · esc cancel", width, "…"),
			),
		)

		this.cachedWidth = width
		this.cachedLines = lines
		return lines
	}

	dispose(): void {
		this.controller.abort()
	}
}

const pickDirectoryFallback = async (
	ctx: ExtensionCommandContext,
	config: ReturnType<typeof resolveCdConfig>,
	initialQuery: string,
): Promise<string | undefined> => {
	const directories = await scanDirectories({
		root: config.root,
		levels: config.levels,
		includeHidden: config.includeHidden,
		exclude: config.exclude,
	})
	const ranked = rankDirectories(directories, initialQuery, config.root).slice(0, 50)
	if (ranked.length === 0) {
		ctx.ui.notify("No matching directories", "info")
		return undefined
	}
	const home = homedir()
	const labels = ranked.map((path) => shortenHome(path, home))
	const selected = await ctx.ui.select("Directory:", labels)
	if (!selected) return undefined
	return ranked[labels.indexOf(selected)]
}

const openDirectory = async (
	ctx: ExtensionCommandContext,
	targetDir: string,
	home: string,
): Promise<void> => {
	const target = resolve(targetDir)
	if (target === resolve(ctx.cwd)) {
		ctx.ui.notify(`Already in ${shortenHome(target, home)}`, "info")
		return
	}

	let sessionFile: string | undefined
	let createdFile = false
	try {
		const manager = SessionManager.create(target)
		sessionFile = manager.getSessionFile() ?? undefined
		if (!sessionFile) throw new Error("could not create a session file")
		const now = new Date().toISOString()
		const header = { type: "session", version: 3, id: randomUUID(), timestamp: now, cwd: target }
		await mkdir(dirname(sessionFile), { recursive: true })
		await writeFile(sessionFile, `${JSON.stringify(header)}\n`, { flag: "wx" })
		createdFile = true

		const result = await ctx.switchSession(sessionFile, {
			withSession: async (nextCtx) => {
				nextCtx.ui.notify(`Now in ${shortenHome(target, home)}`, "info")
			},
		})
		if (result.cancelled) {
			ctx.ui.notify("Directory change cancelled", "info")
			if (createdFile) await unlink(sessionFile).catch(() => {})
		}
	} catch (error) {
		if (createdFile && sessionFile) await unlink(sessionFile).catch(() => {})
		ctx.ui.notify(
			`Failed to change directory: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		)
	}
}

export default function cdExtension(pi: ExtensionAPI) {
	const settings = new PluginSettings("cd", () => (pi.getSettings() as { cd?: unknown }).cd);
	const params = {
		root: stringParam("root directory to scan (supports ~; default ~)"),
		levels: intParam("nesting levels below root to scan (0-10; default 2)", { min: 0, max: 10 }),
		includeHidden: boolParam("include hidden directories (default off)"),
		exclude: listParam("comma-separated directory names to exclude (replaces defaults)"),
	};

	const describe = () => {
		const home = homedir();
		const config = resolveCdConfig(settings.toObject(), home);
		return [
			`root: ${shortenHome(config.root, home)}`,
			`levels: ${config.levels}`,
			`includeHidden: ${config.includeHidden ? "on" : "off"}`,
			`exclude: ${config.exclude.length ? config.exclude.join(", ") : "(none)"}`,
		];
	};

	pi.registerCommand("cd", {
		description: "Filter and switch to a directory under the configured root (or /cd config)",
		handler: async (args, ctx) => {
			const home = homedir()

			const tokens = splitArgs(args)
			if (tokens[0]?.toLowerCase() === "config") {
				await handleSettingsCommand({
					command: "cd",
					args: tokens.slice(1),
					settings,
					params,
					ui: ctx.ui,
					describe,
					allowToggle: false,
				})
				return
			}

			const config = resolveCdConfig(settings.toObject(), home)

			if (ctx.mode !== "tui") {
				if (!ctx.hasUI) return
				const picked = await pickDirectoryFallback(ctx, config, args)
				if (picked) await openDirectory(ctx, picked, home)
				return
			}

			const picked = await ctx.ui.custom<string | undefined>(
				(tui, theme, keybindings, done) =>
					new DirectoryPicker({
						tui,
						theme,
						keybindings,
						done,
						initialQuery: args,
						root: config.root,
						levels: config.levels,
						includeHidden: config.includeHidden,
						exclude: config.exclude,
						home,
					}),
				{ blocked: { kind: "question", message: "Change directory" } },
			)

			if (!picked) return
			await openDirectory(ctx, picked, home)
		},
	})
}
