/**
 * Auto-title: names the current session from its conversation.
 *
 * After the first exchange settles (and whenever an unnamed session is resumed),
 * a short model call produces a title and stores it via pi.setSessionName(), so
 * the session selector shows a meaningful name instead of the first message.
 *
 * Commands:
 *   /auto-title                 regenerate the title now
 *   /auto-title on|off          enable/disable and save to settings
 *   /auto-title config ...      show/set/unset/reset saved parameters
 *
 * Settings (optional, in ~/.pi/agent/settings.json or project .pi/settings.json):
 *   "autoTitle": {
 *     "enabled": true,                 // default true
 *     "model": "provider/model-id",    // default: the active session model
 *     "maxWords": 6,                   // default 6
 *     "timeoutMs": 20000               // default 20000
 *   }
 *
 * Titles are never generated over an existing name: if a session already has a
 * name, or you name it yourself while generation is in flight, nothing happens.
 */

import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	boolParam,
	handleSettingsCommand,
	intParam,
	isSettingsInvocation,
	PluginSettings,
	splitArgs,
	stringParam,
} from "./lib/config";

type AutoTitleSettings = {
	enabled?: boolean;
	model?: string;
	maxWords?: number;
	timeoutMs?: number;
};

type ContentBlock = { type?: string; text?: string };
type SessionEntry = {
	type: string;
	message?: { role?: string; content?: unknown };
};

const DEFAULT_MAX_WORDS = 6;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_PROMPT_CHARS = 4_000;
const MAX_TITLE_CHARS = 60;

const readSettings = (
	rawSettings: AutoTitleSettings | undefined,
): Required<Omit<AutoTitleSettings, "model">> & { model?: string } => {
	const raw = rawSettings ?? {};
	return {
		enabled: raw.enabled ?? true,
		model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined,
		maxWords: Number.isFinite(raw.maxWords) && (raw.maxWords as number) > 0 ? (raw.maxWords as number) : DEFAULT_MAX_WORDS,
		timeoutMs:
			Number.isFinite(raw.timeoutMs) && (raw.timeoutMs as number) > 0 ? (raw.timeoutMs as number) : DEFAULT_TIMEOUT_MS,
	};
};

const textParts = (content: unknown): string[] => {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return content
		.filter((part): part is ContentBlock => !!part && typeof part === "object")
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string);
};

/** First user message plus the most recent exchange, trimmed to a small prompt. */
const buildConversationExcerpt = (entries: SessionEntry[]): string => {
	const lines: string[] = [];
	let firstUser: string | undefined;

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = textParts(entry.message?.content).join("\n").trim();
		if (!text) continue;
		if (role === "user" && !firstUser) firstUser = text;
		lines.push(`${role === "user" ? "User" : "Assistant"}: ${text}`);
	}

	if (!firstUser) return "";

	// Keep the opening request (the best signal) and the latest tail.
	const opening = `User: ${firstUser}`;
	let tail = "";
	for (let i = lines.length - 1; i >= 0 && tail.length < MAX_PROMPT_CHARS / 2; i--) {
		tail = lines[i] + (tail ? "\n" + tail : "");
	}

	const combined = lines.length <= 2 ? lines.join("\n") : `${opening}\n...\n${tail}`;
	return combined.slice(0, MAX_PROMPT_CHARS);
};

const naiveTitle = (excerpt: string, maxWords: number): string | undefined => {
	const firstUser = excerpt.split("\n").find((line) => line.startsWith("User: "));
	if (!firstUser) return undefined;
	const words = firstUser
		.slice("User: ".length)
		.replace(/[`*_#>]/g, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, maxWords);
	if (words.length === 0) return undefined;
	return normalizeTitle(words.join(" "), maxWords);
};

const normalizeTitle = (raw: string, maxWords: number): string | undefined => {
	let title = raw
		.split("\n")
		.map((line) => line.trim())
		.find(Boolean) ?? "";
	title = title
		.replace(/^(?:title|session)\s*[:=-]\s*/i, "")
		.replace(/^[`"'“‘(\[]+/, "")
		.replace(/[`"'”’)\]]+$/, "")
		.replace(/[.!。]+$/, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!title) return undefined;
	const words = title.split(" ").slice(0, maxWords);
	title = words.join(" ");
	if (title.length > MAX_TITLE_CHARS) title = title.slice(0, MAX_TITLE_CHARS).trimEnd();
	return title || undefined;
};

const assistantText = (message: { content?: unknown }): string =>
	Array.isArray(message.content)
		? message.content
				.filter((part): part is ContentBlock => !!part && typeof part === "object")
				.filter((block) => block.type === "text" && typeof block.text === "string")
				.map((block) => block.text as string)
				.join("\n")
		: "";

const buildPrompt = (excerpt: string, maxWords: number): string =>
	[
		"You name chat sessions. Read the conversation excerpt and reply with ONLY a title.",
		`Rules: ${maxWords} words or fewer, no quotes, no trailing period, no numbering,`,
		"same language as the conversation, describe the task or topic (not the assistant).",
		"",
		"<conversation>",
		excerpt,
		"</conversation>",
	].join("\n");

export default function autoTitle(pi: ExtensionAPI) {
	/** Per-session state, reset on session_start. */
	let disabled = false;
	let attempted = false;
	let inFlight = false;
	const settingsStore = new PluginSettings(
		"autoTitle",
		() => (pi.getSettings() as { autoTitle?: AutoTitleSettings } | undefined)?.autoTitle,
	);

	const reset = () => {
		disabled = false;
		attempted = false;
		inFlight = false;
	};

	const generate = async (ctx: ExtensionContext, opts: { force?: boolean } = {}): Promise<void> => {
		const settings = readSettings(settingsStore.toObject() as AutoTitleSettings);
		if (!opts.force && (!settings.enabled || disabled)) return;
		if (ctx.mode === "print" || ctx.mode === "json") return;
		if (inFlight) return;
		if (!opts.force && pi.getSessionName()) return;

		const excerpt = buildConversationExcerpt(ctx.sessionManager.getBranch() as SessionEntry[]);
		if (!excerpt) return;

		inFlight = true;
		const nameBefore = pi.getSessionName();
		const sessionId = ctx.sessionManager.getSessionId();

		try {
			let title: string | undefined;
			try {
				const model = settings.model
					? (() => {
							const slash = settings.model.indexOf("/");
							if (slash <= 0) return undefined;
							return ctx.modelRegistry.find(settings.model.slice(0, slash), settings.model.slice(slash + 1));
						})()
					: ctx.model;

				if (model && ctx.modelRegistry.hasConfiguredAuth(model)) {
					const response = await ctx.modelRegistry
						.streamSimple(
							model,
							{
								messages: [
									{
										role: "user" as const,
										content: [{ type: "text" as const, text: buildPrompt(excerpt, settings.maxWords) }],
										timestamp: Date.now(),
									},
								],
							},
							{
								maxTokens: 1024,
								reasoning: "off",
								cacheRetention: "none",
								sessionId: uuidv7(),
								signal: AbortSignal.timeout(settings.timeoutMs),
							},
						)
						.result();
					title = normalizeTitle(assistantText(response), settings.maxWords);
				}
			} catch {
				// Ignore provider errors and fall back locally.
			}

			// The session switched/reloaded, or someone named it while we were thinking: back off.
			try {
				if (ctx.sessionManager.getSessionId() !== sessionId) return;
				if (pi.getSessionName() !== nameBefore) return;

				title ??= naiveTitle(excerpt, settings.maxWords);
				if (!title) return;
				pi.setSessionName(title);
			} catch {
				// Context became stale after a session replacement or reload.
				return;
			}
		} finally {
			inFlight = false;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		reset();
		// Resumed sessions with history but no name get a title right away.
		if (pi.getSessionName()) return;
		void generate(ctx);
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted) return;
		if (attempted) return;
		attempted = true;
		// Do not block idle dispatch on the title request.
		void generate(ctx);
	});

	pi.on("session_shutdown", async () => {
		reset();
	});

	const params = {
		enabled: boolParam("generate titles automatically"),
		model: stringParam("model to use (provider/modelId); default: active session model"),
		maxWords: intParam("maximum words in a title", { min: 1, max: 50 }),
		timeoutMs: intParam("model request timeout in milliseconds", { min: 1000, max: 300000 }),
	};

	const describe = () => {
		const raw = settingsStore.toObject() as AutoTitleSettings;
		const settings = readSettings(raw);
		return [
			`Auto-title: ${settings.enabled ? "on" : "off"}${disabled ? " (disabled this session)" : ""}`,
			`model: ${settings.model ?? "(active session model)"}`,
			`maxWords: ${settings.maxWords}`,
			`timeoutMs: ${settings.timeoutMs}`,
		];
	};

	pi.registerCommand("auto-title", {
		description: "Regenerate the session title or manage settings (usage: /auto-title [config|on|off|status])",
		handler: async (args, ctx) => {
			const tokens = splitArgs(args);
			if (tokens[0]?.toLowerCase() === "config") tokens.shift();
			if (isSettingsInvocation(tokens, params, { allowToggle: true, allowKeyValue: true })) {
				await handleSettingsCommand({
					command: "auto-title",
					args: tokens,
					settings: settingsStore,
					params,
					ui: ctx.ui,
					describe,
					onChange: (change) => {
						if (change.action === "reset") {
							disabled = false;
							attempted = false;
							return;
						}
						if (change.key === "enabled") {
							const enabled = change.action === "set" ? change.value === true : true;
							disabled = !enabled;
							if (enabled) attempted = false;
						}
					},
				});
				return;
			}
			if (inFlight) {
				ctx.ui.notify("Title generation already running", "info");
				return;
			}
			await generate(ctx, { force: true });
			const name = pi.getSessionName();
			ctx.ui.notify(name ? `Session named: ${name}` : "Could not generate a title", name ? "info" : "warning");
		},
	});
}
