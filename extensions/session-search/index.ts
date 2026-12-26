/**
 * Session search & resume across all projects.
 *
 * `/sessions` opens a searchable picker over every session stored under the
 * Pi agent sessions directory (all project working directories), plus any
 * extra directories configured via settings:
 *
 *   {
 *     "sessionSearch": {
 *       "extraDirs": ["/path/to/other/sessions"]
 *     }
 *   }
 *
 * Search matches session names, working directories, session IDs/paths,
 * first messages, and the full user/assistant transcript (substring on
 * transcript, fuzzy fallback on metadata).
 *
 * Keys:
 *   type      filter sessions
 *   up/down   move selection
 *   pgup/pgdn page through results
 *   enter     resume selected session
 *   esc       cancel
 *
 * Usage:
 *   /sessions                open picker
 *   /sessions <query>        open picker pre-filtered
 */

import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type SessionInfo,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	type KeybindingsManager,
	type Theme,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import {
	buildMatchPreview,
	collectExtraSessionDirs,
	formatAge,
	prepareSession,
	rankSessions,
	type PreparedSession,
	sessionTitle,
	shortenCwd,
} from "./search";

const MAX_VISIBLE = 8;

const loadSessions = async (
	extraDirs: string[],
	signal: AbortSignal,
	onProgress: (loaded: number, total: number) => void,
): Promise<SessionInfo[]> => {
	const all: SessionInfo[] = [];
	const global = await SessionManager.listAll(onProgress, signal);
	all.push(...global);

	for (const dir of extraDirs) {
		signal.throwIfAborted();
		const extra = await SessionManager.listAll(dir, onProgress, signal);
		all.push(...extra);
	}

	const byPath = new Map<string, SessionInfo>();
	for (const session of all) {
		if (!byPath.has(session.path)) byPath.set(session.path, session);
	}
	return [...byPath.values()].sort((a, b) => b.modified.getTime() - a.modified.getTime());
};

class SessionPicker implements Component, Focusable {
	readonly capturesViewportInput = true;

	private readonly input: Input;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: (result: SessionInfo | undefined) => void;
	private readonly controller = new AbortController();
	private readonly currentPath: string | undefined;

	private sessions: PreparedSession<SessionInfo>[] = [];
	private filtered: PreparedSession<SessionInfo>[] = [];
	private selectedIndex = 0;
	private loading = true;
	private loaded = 0;
	private total = 0;
	private error: string | undefined;
	private finished = false;
	private focusedValue = false;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;

	constructor(options: {
		tui: TUI;
		theme: Theme;
		keybindings: KeybindingsManager;
		done: (result: SessionInfo | undefined) => void;
		initialQuery: string;
		extraDirs: string[];
		currentPath: string | undefined;
	}) {
		this.tui = options.tui;
		this.theme = options.theme;
		this.keybindings = options.keybindings;
		this.done = options.done;
		this.currentPath = options.currentPath;
		this.input = new Input({
			prompt: "Search: ",
			placeholder: "name, project, or anything in the conversation…",
		});
		if (options.initialQuery.trim()) this.input.setValue(options.initialQuery.trim());

		void this.load(options.extraDirs);
	}

	get focused(): boolean {
		return this.focusedValue;
	}

	set focused(value: boolean) {
		this.focusedValue = value;
		this.input.focused = value;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.input.invalidate();
	}

	private refresh(): void {
		this.invalidate();
		this.tui.requestRender();
	}

	private async load(extraDirs: string[]): Promise<void> {
		try {
			const sessions = await loadSessions(extraDirs, this.controller.signal, (loaded, total) => {
				this.loaded = loaded;
				this.total = total;
				if (this.loading) this.refresh();
			});
			if (this.finished) return;
			this.sessions = sessions.map((session) => prepareSession(session));
			this.loading = false;
			this.selectedIndex = 0;
			this.recompute();
			this.refresh();
		} catch (error) {
			if (this.finished || this.controller.signal.aborted) return;
			this.loading = false;
			this.error = error instanceof Error ? error.message : String(error);
			this.refresh();
		}
	}

	private recompute(): void {
		this.filtered = rankSessions(this.sessions, this.input.getValue());
		if (this.selectedIndex >= this.filtered.length) {
			this.selectedIndex = Math.max(0, this.filtered.length - 1);
		}
	}

	private cancel(): void {
		if (this.finished) return;
		this.finished = true;
		this.controller.abort();
		this.done(undefined);
	}

	private confirm(): void {
		if (this.finished || this.loading) return;
		const picked = this.filtered[this.selectedIndex];
		if (!picked) return;
		this.finished = true;
		this.done(picked.info);
	}

	private move(delta: number): void {
		if (this.filtered.length === 0) return;
		this.selectedIndex = (this.selectedIndex + delta + this.filtered.length) % this.filtered.length;
		this.refresh();
	}

	private page(delta: number): void {
		if (this.filtered.length === 0) return;
		const next = Math.max(0, Math.min(this.filtered.length - 1, this.selectedIndex + delta * MAX_VISIBLE));
		if (next === this.selectedIndex) return;
		this.selectedIndex = next;
		this.refresh();
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.cancel();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			this.confirm();
			return;
		}

		if (!this.loading) {
			if (this.keybindings.matches(data, "tui.select.up")) {
				this.move(-1);
				return;
			}
			if (this.keybindings.matches(data, "tui.select.down")) {
				this.move(1);
				return;
			}
			if (this.keybindings.matches(data, "tui.select.pageUp")) {
				this.page(-1);
				return;
			}
			if (this.keybindings.matches(data, "tui.select.pageDown")) {
				this.page(1);
				return;
			}
		}

		const before = this.input.getValue();
		this.input.handleInput(data);
		if (this.input.getValue() !== before) {
			this.selectedIndex = 0;
			this.recompute();
		}
		this.refresh();
	}

	private renderList(width: number): string[] {
		const theme = this.theme;
		if (this.filtered.length === 0) {
			return [theme.fg("warning", "  No matching sessions")];
		}

		const lines: string[] = [];
		const visibleCount = Math.min(MAX_VISIBLE, this.filtered.length);
		const start = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(visibleCount / 2), this.filtered.length - visibleCount),
		);
		const end = Math.min(start + visibleCount, this.filtered.length);

		for (let index = start; index < end; index++) {
			const candidate = this.filtered[index]!;
			const isSelected = index === this.selectedIndex;
			const isCurrent = !!this.currentPath && candidate.info.path === this.currentPath;
			const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
			const suffix = isCurrent ? "  (current)" : "";
			const titleRaw = `${candidate.title}${suffix}`;
			const title = truncateToWidth(titleRaw, Math.max(1, width - 2), "…");
			lines.push(`${prefix}${isSelected ? theme.fg("accent", theme.bold(title)) : title}`);

			const metaParts = [
				shortenCwd(candidate.info.cwd),
				formatAge(candidate.info.modified),
				`${candidate.info.messageCount} msg${candidate.info.messageCount === 1 ? "" : "s"}`,
			];
			const meta = truncateToWidth(metaParts.join(" · "), Math.max(1, width - 4), "…");
			lines.push(`  ${theme.fg("muted", meta)}`);

			if (isSelected) {
				const preview = buildMatchPreview(candidate, this.input.getValue());
				if (preview && preview !== candidate.title) {
					const snippet = truncateToWidth(`"${preview}"`, Math.max(1, width - 4), "…");
					lines.push(`  ${theme.fg("dim", snippet)}`);
				}
			}
		}

		if (this.filtered.length > visibleCount) {
			lines.push(theme.fg("dim", `  (${this.selectedIndex + 1}/${this.filtered.length})`));
		}
		return lines;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

		const theme = this.theme;
		const lines: string[] = [];
		lines.push(theme.fg("accent", theme.bold("Sessions across projects")));
		for (const line of this.input.render(width)) {
			lines.push(truncateToWidth(line, width));
		}
		lines.push(theme.fg("border", "─".repeat(Math.max(1, width))));

		if (this.loading) {
			const progress = this.total > 0 ? ` ${this.loaded}/${this.total}` : "…";
			lines.push(theme.fg("dim", `Indexing sessions${progress}`));
		} else if (this.error) {
			lines.push(theme.fg("error", truncateToWidth(`Failed to load sessions: ${this.error}`, width, "…")));
		} else {
			const query = this.input.getValue().trim();
			const summary = query
				? `${this.filtered.length} match${this.filtered.length === 1 ? "" : "es"} of ${this.sessions.length} sessions`
				: `${this.sessions.length} session${this.sessions.length === 1 ? "" : "s"}`;
			lines.push(theme.fg("dim", summary));
			lines.push(...this.renderList(width).map((line) => truncateToWidth(line, width)));
		}

		lines.push(theme.fg("border", "─".repeat(Math.max(1, width))));
		lines.push(
			theme.fg("dim", truncateToWidth("type to search · ↑↓ move · enter resume · esc cancel", width, "…")),
		);

		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}

	dispose(): void {
		this.controller.abort();
	}
}

const pickSessionFallback = async (
	ctx: ExtensionCommandContext,
	extraDirs: string[],
): Promise<SessionInfo | undefined> => {
	const sessions = await loadSessions(extraDirs, new AbortController().signal, () => {});
	if (sessions.length === 0) {
		ctx.ui.notify("No sessions found", "info");
		return undefined;
	}
	const choices = sessions.slice(0, 50).map((session) => {
		const label = truncateToWidth(
			`${sessionTitle(session)} · ${shortenCwd(session.cwd)} · ${formatAge(session.modified)}`,
			100,
			"…",
		);
		return { label, path: session.path };
	});
	const selectedLabel = await ctx.ui.select(
		"Resume session:",
		choices.map((choice) => choice.label),
	);
	if (!selectedLabel) return undefined;
	const choice = choices.find((candidate) => candidate.label === selectedLabel);
	return sessions.find((session) => session.path === choice?.path);
};

export default function sessionSearchExtension(pi: ExtensionAPI) {
	pi.registerCommand("sessions", {
		description: "Search and resume sessions across all projects",
		handler: async (args, ctx) => {
			const extraDirs = collectExtraSessionDirs(pi.getSettings());

			if (ctx.mode !== "tui") {
				if (!ctx.hasUI) return;
				const picked = await pickSessionFallback(ctx, extraDirs);
				if (picked) {
					await ctx.switchSession(picked.path, {
						withSession: async (nextCtx) => {
							nextCtx.ui.notify(`Resumed: ${sessionTitle(picked)}`, "info");
						},
					});
				}
				return;
			}

			const currentPath = ctx.sessionManager.getSessionFile() ?? undefined;
			const picked = await ctx.ui.custom<SessionInfo | undefined>(
				(tui, theme, keybindings, done) =>
					new SessionPicker({
						tui,
						theme,
						keybindings,
						done,
						initialQuery: args,
						extraDirs,
						currentPath,
					}),
				{ blocked: { kind: "question", message: "Search sessions" } },
			);

			if (!picked) return;
			if (currentPath && picked.path === currentPath) {
				ctx.ui.notify("Already in this session", "info");
				return;
			}

			const title = sessionTitle(picked);
			try {
				const result = await ctx.switchSession(picked.path, {
					withSession: async (nextCtx) => {
						nextCtx.ui.notify(`Resumed: ${title}`, "info");
					},
				});
				if (result.cancelled) {
					ctx.ui.notify("Resume cancelled", "info");
				}
			} catch (error) {
				ctx.ui.notify(
					`Failed to resume session: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		},
	});
}
