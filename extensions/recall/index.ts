/**
 * Recall: search & resume sessions across all projects.
 *
 * `/recall` opens a searchable picker over every session stored under the
 * Pi agent sessions directory (all project working directories), plus any
 * extra directories configured via settings:
 *
 *   {
 *     "recall": {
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
 *   /recall                  open picker
 *   /recall <query>          open picker pre-filtered
 *   /recall config ...       show/set/unset/reset settings
 */

import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type SessionInfo,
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
import { getSessionFingerprint, loadSessions, loadSessionText } from "./list";
import {
	openTranscriptStore,
	type TranscriptStore,
} from "./store";
import {
	buildMatchPreview,
	collectExtraSessionDirs,
	formatAge,
	prepareSession,
	rankSessions,
	rankSessionsAsync,
	type PreparedSession,
	sessionTitle,
	shortenCwd,
} from "./search";
import { handleSettingsCommand, listParam, PluginSettings, splitArgs } from "../lib/config";

const MAX_VISIBLE = 8;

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
	private searchVersion = 0;
	private searchController: AbortController | undefined;
	private store: TranscriptStore | null = null;
	private storePromise: Promise<TranscriptStore | null> | undefined;
	private storePruned = false;
	private readonly contentLowerCache = new Map<string, string>();
	private readonly contentRawCache = new Map<string, string>();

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
			let lastProgressRefresh = 0;
			const sessions = await loadSessions(extraDirs, this.controller.signal, (loaded, total) => {
				this.loaded = loaded;
				this.total = total;
				const now = Date.now();
				if (this.loading && (loaded === total || now - lastProgressRefresh >= 50)) {
					lastProgressRefresh = now;
					this.refresh();
				}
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
		const query = this.input.getValue();
		this.searchVersion++;
		this.searchController?.abort();
		this.searchController = undefined;
		this.filtered = rankSessions(this.sessions, query, Date.now(), false);
		if (this.selectedIndex >= this.filtered.length) {
			this.selectedIndex = Math.max(0, this.filtered.length - 1);
		}
		if (query.trim()) void this.searchContent(query, this.searchVersion);
	}

	private async getStore(): Promise<TranscriptStore | null> {
		if (!this.storePromise) {
			this.storePromise = openTranscriptStore().then((store) => {
				this.store = store;
				if (this.finished || this.controller.signal.aborted) {
					store?.close();
					this.store = null;
					return null;
				}
				return store;
			});
		}
		return this.storePromise;
	}

	private async searchContent(query: string, version: number): Promise<void> {
		const controller = new AbortController();
		this.searchController = controller;
		const { signal } = controller;
		try {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				}, 80);
				const onAbort = () => {
					clearTimeout(timer);
					signal.removeEventListener("abort", onAbort);
					reject(signal.reason ?? new Error("aborted"));
				};
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			});

			const store = await this.getStore();
			if (signal.aborted) return;
			const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
			const freshPaths = new Set<string>();
			const tokenCandidates = new Map<string, Set<string>>();

			if (store) {
				if (!this.storePruned) {
					this.storePruned = true;
					store.prune(new Set(this.sessions.map((session) => session.info.path)));
				}
				const storedMeta = store.listMeta();
				for (const session of this.sessions) {
					const path = session.info.path;
					const fingerprint = getSessionFingerprint(session.info);
					const stored = storedMeta.get(path);
					if (fingerprint && stored && stored.mtimeMs === fingerprint.mtimeMs && stored.size === fingerprint.size) {
						freshPaths.add(path);
					}
				}
				for (const token of tokens) {
					const candidates = store.search(token);
					if (candidates) tokenCandidates.set(token, candidates);
				}
			}

			const results = await rankSessionsAsync(this.sessions, query, {
				signal,
				skipContent: (session, token) => {
					const path = session.info.path;
					if (!freshPaths.has(path)) return false;
					const candidates = tokenCandidates.get(token);
					if (!candidates) return false;
					return !candidates.has(path);
				},
				getContent: async (session) => {
					const path = session.info.path;
					const cached = this.contentLowerCache.get(path);
					if (cached !== undefined) return cached;
					if (store && freshPaths.has(path)) {
						const row = store.get(path);
						if (row) {
							this.contentLowerCache.set(path, row.content);
							this.contentRawCache.set(path, row.content);
							return row.content;
						}
					}
					const text = await loadSessionText(path, signal);
					const lower = text.toLowerCase();
					if (!signal.aborted) {
						this.contentLowerCache.set(path, lower);
						this.contentRawCache.set(path, text);
						const fingerprint = getSessionFingerprint(session.info);
						if (store && fingerprint) {
							store.upsert(path, fingerprint.mtimeMs, fingerprint.size, lower);
						}
					}
					return lower;
				},
			});

			if (version !== this.searchVersion || this.finished || signal.aborted) return;
			this.filtered = results;
			if (this.selectedIndex >= this.filtered.length) {
				this.selectedIndex = Math.max(0, this.filtered.length - 1);
			}
			this.refresh();
		} catch {
			// Aborted/cancelled searches leave the fast metadata results in place.
		} finally {
			if (this.searchController === controller) this.searchController = undefined;
		}
	}

	private cancel(): void {
		if (this.finished) return;
		this.finished = true;
		this.searchVersion++;
		this.searchController?.abort();
		this.controller.abort();
		this.done(undefined);
	}

	private confirm(): void {
		if (this.finished || this.loading) return;
		const picked = this.filtered[this.selectedIndex];
		if (!picked) return;
		this.finished = true;
		this.searchController?.abort();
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
				const preview = buildMatchPreview(
					candidate,
					this.input.getValue(),
					this.contentLowerCache.get(candidate.info.path) ?? null,
					this.contentRawCache.get(candidate.info.path),
				);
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
		this.searchVersion++;
		this.searchController?.abort();
		this.controller.abort();
		this.store?.close();
		this.store = null;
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

export default function recallExtension(pi: ExtensionAPI) {
	const settings = new PluginSettings("recall", () => (pi.getSettings() as { recall?: unknown }).recall);
	const params = {
		extraDirs: listParam("comma-separated extra session directories to scan (~ supported)"),
	};
	const extraDirs = () => collectExtraSessionDirs({ recall: settings.toObject() });
	const describe = () => {
		const dirs = extraDirs();
		const lines = [`extraDirs: ${dirs.length ? dirs.join(", ") : "(none)"}`];
		return lines;
	};

	pi.registerCommand("recall", {
		description: "Recall: search and resume sessions across all projects (or /recall config)",
		handler: async (args, ctx) => {
			const tokens = splitArgs(args);
			if (tokens[0]?.toLowerCase() === "config") {
				await handleSettingsCommand({
					command: "recall",
					args: tokens.slice(1),
					settings,
					params,
					ui: ctx.ui,
					describe,
					allowToggle: false,
				});
				return;
			}

			const dirs = extraDirs();

			if (ctx.mode !== "tui") {
				if (!ctx.hasUI) return;
				const picked = await pickSessionFallback(ctx, dirs);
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
						extraDirs: dirs,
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
