/**
 * Compact tool rows.
 *
 * Collapses each tool call and its result into a single line:
 *
 *   read src/index.ts → ✓ 42 lines · 12ms
 *   bash npm test     → ✗ 3 lines · 1.2s
 *
 * Ctrl+O still expands a row to show the full call/result details.
 *
 * Modes:
 *   compact (default) - one line per tool call while collapsed
 *   hidden            - completed/running tool rows are completely hidden while collapsed
 *   off               - use Pi's built-in tool renderers
 *
 * Configure the initial mode in ~/.pi/agent/settings.json:
 *   "compactTools": "compact" | "hidden" | "off"
 *
 * Commands (changes are saved to settings):
 *   /compact-tools [compact|hidden|off]
 *   /compact-tools config [status|set mode <mode>|unset mode|reset]
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { setTopLevelSetting, splitArgs, unsetTopLevelSetting } from "./lib/config";

type Mode = "compact" | "hidden" | "off";

const STATE_KEY = "__compactToolsRowState";

function configuredMode(pi: ExtensionAPI): Mode {
	const raw = (pi.getSettings() as Record<string, unknown>).compactTools;
	if (raw === false || raw === "off") return "off";
	if (raw === "hidden") return "hidden";
	return "compact";
}

/** Strip ANSI escapes and collapse all whitespace/control chars into one line. */
function oneLine(value: unknown): string {
	if (value === undefined || value === null) return "";
	let text = typeof value === "string" ? value : JSON.stringify(value);
	if (!text) return "";
	text = text
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		// eslint-disable-next-line no-control-regex
		.replace(/[\x00-\x1f\x7f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return text;
}

function clip(value: unknown, max = 120): string {
	const text = oneLine(value);
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function getTextOutput(result: any): string {
	if (!result || !Array.isArray(result.content)) return "";
	return result.content
		.filter((part: any) => part?.type === "text" && typeof part.text === "string")
		.map((part: any) => part.text)
		.join("\n");
}

function firstNonEmptyLine(text: string): string {
	let index = 0;
	while (index < text.length) {
		const newline = text.indexOf("\n", index);
		const line = newline < 0 ? text.slice(index) : text.slice(index, newline);
		const trimmed = oneLine(line);
		if (trimmed) return trimmed;
		if (newline < 0) break;
		index = newline + 1;
	}
	return "";
}

function countLines(text: string): number {
	const start = text.search(/\S/);
	if (start < 0) return 0;
	let end = text.length;
	while (end > start && /\s/.test(text[end - 1]!)) end--;
	let lines = 1;
	for (let i = text.indexOf("\n", start); i >= 0 && i < end; i = text.indexOf("\n", i + 1)) {
		lines++;
	}
	return lines;
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const totalSeconds = Math.round(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}m ${seconds}s`;
}

function argsSummary(toolName: string, args: any): string {
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	const a = args as Record<string, unknown>;

	switch (toolName) {
		case "bash":
		case "powershell":
			return oneLine(a.command);
		case "read": {
			const path = oneLine(a.file_path ?? a.path);
			const extra: string[] = [];
			if (a.offset !== undefined) extra.push(`offset=${a.offset}`);
			if (a.limit !== undefined) extra.push(`limit=${a.limit}`);
			return extra.length ? `${path} (${extra.join(", ")})` : path;
		}
		case "edit": {
			const path = oneLine(a.file_path ?? a.path);
			const edits = Array.isArray(a.edits) ? a.edits.length : undefined;
			if (edits && edits > 1) return `${path} (${edits} edits)`;
			return path;
		}
		case "write": {
			const path = oneLine(a.file_path ?? a.path);
			const content = typeof a.content === "string" ? a.content : "";
			const lines = countLines(content);
			return lines ? `${path} (${lines} lines)` : path;
		}
		case "grep":
		case "find": {
			const pattern = oneLine(a.pattern);
			const path = oneLine(a.path);
			if (pattern && path) return `${pattern} in ${path}`;
			return pattern || path;
		}
		case "ls":
			return oneLine(a.path || ".");
		default: {
			const parts: string[] = [];
			for (const [key, value] of Object.entries(a)) {
				if (value === undefined || value === null || value === "") continue;
				let display: string;
				if (typeof value === "string") display = clip(value, 80);
				else if (typeof value === "number" || typeof value === "boolean") display = String(value);
				else display = clip(JSON.stringify(value), 80);
				if (display) parts.push(`${key}=${display}`);
				if (parts.length >= 3) break;
			}
			return parts.join(" ");
		}
	}
}

function summarizeResult(
	toolName: string,
	result: any,
	options: { isPartial: boolean },
	context: any,
): { text: string; kind: "success" | "error" | "partial" } {
	const output = getTextOutput(result);

	if (options.isPartial) {
		const hint = firstNonEmptyLine(output);
		return { text: hint || "running…", kind: "partial" };
	}

	if (context.isError) {
		return { text: firstNonEmptyLine(output) || "error", kind: "error" };
	}

	const duration = formatDuration(context.durationMs);
	const withDuration = (summary: string) => (duration ? `${summary} · ${duration}` : summary);
	const lines = countLines(output);

	switch (toolName) {
		case "bash":
		case "powershell": {
			const prefix = lines > 0 ? `${lines} ${lines === 1 ? "line" : "lines"}` : "done";
			const tail = lines > 0 ? firstNonEmptyLine(output) : "";
			const preview = tail && lines === 1 ? ` · ${clip(tail, 80)}` : "";
			return { text: withDuration(prefix + preview), kind: "success" };
		}
		case "read":
			if (result?.content?.some?.((part: any) => part?.type === "image")) {
				return { text: withDuration("image loaded"), kind: "success" };
			}
			return { text: withDuration(`${lines} ${lines === 1 ? "line" : "lines"}`), kind: "success" };
		case "edit": {
			const diff = typeof result?.details?.diff === "string" ? result.details.diff : "";
			if (diff) {
				let additions = 0;
				let removals = 0;
				for (const line of diff.split("\n")) {
					if (line.startsWith("+") && !line.startsWith("+++")) additions++;
					else if (line.startsWith("-") && !line.startsWith("---")) removals++;
				}
				return { text: withDuration(`+${additions} -${removals}`), kind: "success" };
			}
			return { text: withDuration("edited"), kind: "success" };
		}
		case "write":
			return { text: withDuration("written"), kind: "success" };
		case "grep":
		case "find":
		case "ls": {
			const noun = toolName === "grep" ? "matches" : toolName === "find" ? "files" : "entries";
			return { text: withDuration(`${lines} ${noun}`), kind: "success" };
		}
		default: {
			if (!output.trim()) return { text: withDuration("done"), kind: "success" };
			const first = firstNonEmptyLine(output);
			const suffix = lines > 1 ? ` (+${lines - 1})` : "";
			return { text: withDuration(`${clip(first, 90)}${suffix}`), kind: "success" };
		}
	}
}

class CompactRow {
	private left = "";
	private right = "";
	private padX = 0;
	private cacheKey = "";
	private cachedLines: string[] = [];

	setContent(left: string, right: string, padX: number): void {
		const key = `${left}\u0000${right}\u0000${padX}`;
		if (key === this.cacheKey) return;
		this.left = left;
		this.right = right;
		this.padX = padX;
		this.cacheKey = key;
		this.cachedLines = [];
	}

	invalidate(): void {
		this.cachedLines = [];
		// Force a rebuild even when the text strings are unchanged (for example on resize).
		this.cacheKey = "";
	}

	render(width: number): string[] {
		if (this.cachedLines.length > 0) return this.cachedLines;

		const padX = Math.min(this.padX, Math.max(0, Math.floor((width - 1) / 2)));
		const innerWidth = Math.max(1, width - padX * 2);
		const separator = " → ";

		let left = this.left;
		let right = this.right;

		const separatorWidth = visibleWidth(separator);
		const rightWidth = visibleWidth(right);

		let maxLeft = innerWidth - separatorWidth - rightWidth;
		if (maxLeft < 12) {
			const leftBudget = Math.max(12, Math.floor(innerWidth * 0.55));
			left = truncateToWidth(left, Math.min(leftBudget, innerWidth), "…");
			const remaining = Math.max(0, innerWidth - visibleWidth(left) - separatorWidth);
			if (remaining > 1) right = truncateToWidth(right, remaining, "…");
			else right = "";
		} else if (maxLeft < innerWidth) {
			left = truncateToWidth(left, maxLeft, "…");
		}

		let line = right ? `${left}${separator}${right}` : left;
		line = truncateToWidth(line, innerWidth, "…");
		const pad = " ".repeat(padX);
		const padded = pad + line + pad;
		const padding = " ".repeat(Math.max(0, width - visibleWidth(padded)));
		const result = [padded + padding];
		this.cachedLines = result;
		return result;
	}
}

const MODES = ["compact", "hidden", "off"] as const;

export default function (pi: ExtensionAPI) {
	let mode: Mode = "compact";

	pi.on("session_start", () => {
		mode = configuredMode(pi);
	});

	const getState = (context: any): Record<string, any> => {
		const state = context.state as Record<string, any>;
		if (!state[STATE_KEY]) state[STATE_KEY] = {};
		return state[STATE_KEY];
	};

	const emptyComponent = (): Container => new Container();

	pi.registerToolRenderer((toolName, next) => {
		if (mode === "off") return next();
		const capturedMode: Mode = mode;

		return {
			renderShell: "self",

			renderCall(args, theme, context) {
				const st = getState(context);
				const padX = context.outputPad ?? 1;
				const title = theme.fg("toolTitle", theme.bold(toolName));
				const argsText = argsSummary(toolName, args);
				const left = argsText ? `${title} ${theme.fg("accent", argsText)}` : title;

				if (context.expanded) {
					const component = (st.expandedCall ??= new Text("", padX, 0)) as Text;
					component.setPaddingX(padX);
					const expandedArgs =
						args && typeof args === "object" && Object.keys(args as Record<string, unknown>).length > 0
							? oneLine(args)
							: "";
					component.setText(expandedArgs ? `${title} ${theme.fg("accent", expandedArgs)}` : title);
					return component;
				}

				if (capturedMode === "hidden") {
					st.hiddenEmpty ??= emptyComponent();
					return st.hiddenEmpty;
				}

				st.compactRow ??= new CompactRow();
				const row = st.compactRow as CompactRow;
				const right =
					st.resultStyled ??
					st.resultPlaceholder ??
					(st.resultPlaceholder = theme.fg("warning", "…"));
				row.setContent(left, right, padX);
				return row as any;
			},

			renderResult(result, options, theme, context) {
				const st = getState(context);
				const padX = context.outputPad ?? 1;

				if (options.expanded) {
					const output = getTextOutput(result);
					const diff =
						toolName === "edit" && typeof result?.details?.diff === "string" ? result.details.diff : "";
					let body = output;
					if (diff && !body.includes(diff)) {
						body = body ? `${body}\n${diff}` : diff;
					}
					const component = (st.expandedResult ??= new Text("", padX, 0)) as Text;
					component.setPaddingX(padX);
					if (!body.trim()) {
						component.setText("");
					} else if (context.isError) {
						component.setText(theme.fg("error", body));
					} else {
						component.setText(theme.fg("toolOutput", body));
					}
					return component;
				}

				if (capturedMode === "hidden") {
					st.hiddenEmpty ??= emptyComponent();
					return st.hiddenEmpty;
				}

				const summary = summarizeResult(toolName, result, options, context);
				const styled =
					summary.kind === "error"
						? theme.fg("error", `✗ ${summary.text}`)
						: summary.kind === "partial"
							? theme.fg("warning", `… ${summary.text}`)
							: `${theme.fg("success", "✓")} ${theme.fg("dim", summary.text)}`;
				st.resultStyled = styled;

				if (st.compactRow) {
					const title = theme.fg("toolTitle", theme.bold(toolName));
					const argsText = argsSummary(toolName, context.args);
					const left = argsText ? `${title} ${theme.fg("accent", argsText)}` : title;
					(st.compactRow as CompactRow).setContent(left, styled, padX);
				}

				st.resultEmpty ??= emptyComponent();
				return st.resultEmpty;
			},
		};
	});

	const isMode = (value: string): value is Mode => MODES.includes(value as Mode);

	const persistMode = (next: Mode): string | undefined => {
		try {
			if (next === "compact") unsetTopLevelSetting("compactTools");
			else setTopLevelSetting("compactTools", next);
			return undefined;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	};

	const usage = "Usage: /compact-tools [compact|hidden|off|status|mode <mode>|set mode <mode>|unset mode|reset]";

	const applyMode = (
		next: Mode,
		ctx: { ui: { notify: (message: string, level?: "info" | "warning" | "error") => void } },
		silent = false,
	) => {
		mode = next;
		const error = persistMode(next);
		if (error) {
			ctx.ui.notify(`compact-tools: could not save mode: ${error}`, "error");
			return;
		}
		if (!silent) {
			ctx.ui.notify(
				`Compact tool rows mode: ${mode}. Applies to new tool rows; run /reload to re-render existing rows.`,
				"info",
			);
		}
	};

	pi.registerCommand("compact-tools", {
		description: "Compact tool calls/results into one row: compact | hidden | off (or config)",
		handler: async (args, ctx) => {
			const tokens = splitArgs(args);
			if (tokens[0]?.toLowerCase() === "config") tokens.shift();
			const first = tokens[0]?.toLowerCase();

			if (tokens.length === 0 || first === "status") {
				ctx.ui.notify(`Compact tool rows mode: ${mode}\n${usage}`, "info");
				return;
			}

			if (tokens.length === 1 && isMode(first!)) {
				applyMode(first!, ctx);
				return;
			}

			if (first === "mode" && tokens.length === 2) {
				const value = tokens[1]!.toLowerCase();
				if (!isMode(value)) {
					ctx.ui.notify(`compact-tools: expected mode compact, hidden, or off; got "${tokens[1]}"`, "error");
					return;
				}
				applyMode(value, ctx);
				return;
			}

			if (first === "set" && tokens.length === 3 && tokens[1]!.toLowerCase() === "mode") {
				const value = tokens[2]!.toLowerCase();
				if (!isMode(value)) {
					ctx.ui.notify(`compact-tools: expected mode compact, hidden, or off; got "${tokens[2]}"`, "error");
					return;
				}
				applyMode(value, ctx);
				return;
			}

			if (first === "unset" && tokens.length === 2 && tokens[1]!.toLowerCase() === "mode") {
				applyMode("compact", ctx);
				return;
			}

			if (first === "reset" && tokens.length === 1) {
				applyMode("compact", ctx);
				return;
			}

			ctx.ui.notify(usage, "error");
		},
	});

}
