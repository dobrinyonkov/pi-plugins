/**
 * Shared helpers for plugin settings management.
 *
 * Every plugin keeps a live copy of its settings and exposes a slash-command
 * sub-interface:
 *
 *   /<cmd> config              show current settings
 *   /<cmd> config set k v      persist a setting (also applies immediately)
 *   /<cmd> config unset k      remove a persisted setting (back to default)
 *   /<cmd> config reset        remove all persisted settings for the plugin
 *   /<cmd> config on|off       toggle an `enabled` boolean when supported
 *
 * Settings are written to the user settings file at
 * `<PI_CODING_AGENT_DIR | ~/.pi/agent>/settings.json`.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type JsonObject = Record<string, unknown>;
export type NotifyLevel = "info" | "warning" | "error";

export interface CommandUi {
	notify(message: string, level?: NotifyLevel): void;
}

export type ConfigChange =
	| { action: "set"; key: string; value: unknown }
	| { action: "unset"; key: string }
	| { action: "reset" };

export interface ParamSpec {
	description: string;
	parse(tokens: string[]): { ok: true; value: unknown } | { ok: false; error: string };
}

const isObject = (value: unknown): value is JsonObject =>
	!!value && typeof value === "object" && !Array.isArray(value);

const clone = <T>(value: T): T => {
	if (value === undefined) return value;
	return JSON.parse(JSON.stringify(value)) as T;
};

export const agentDir = (): string =>
	process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");

export const settingsPath = (): string => join(agentDir(), "settings.json");

export function readUserSettings(): JsonObject {
	try {
		const parsed = JSON.parse(readFileSync(settingsPath(), "utf8"));
		return isObject(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function writeUserSettings(settings: JsonObject): void {
	const path = settingsPath();
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
	renameSync(tmp, path);
}

export function setTopLevelSetting(key: string, value: unknown): void {
	const settings = readUserSettings();
	if (value === undefined) delete settings[key];
	else settings[key] = clone(value);
	writeUserSettings(settings);
}

export function unsetTopLevelSetting(key: string): void {
	setTopLevelSetting(key, undefined);
}

function persistPluginObject(name: string, value: JsonObject): void {
	const settings = readUserSettings();
	if (Object.keys(value).length > 0) settings[name] = value;
	else delete settings[name];
	writeUserSettings(settings);
}

/**
 * Mutable view over one plugin's settings object. Starts from the effective
 * settings passed by the extension and persists edits to the user settings file.
 */
export class PluginSettings {
	private value: JsonObject = {};
	private hydrated = false;
	private readonly initializer?: () => unknown;

	constructor(
		readonly name: string,
		initial?: unknown | (() => unknown),
	) {
		if (typeof initial === "function") {
			this.initializer = initial as () => unknown;
		} else {
			this.value = isObject(initial) ? clone(initial) : {};
			this.hydrated = true;
		}
	}

	private ensureHydrated(): void {
		if (this.hydrated) return;
		this.hydrated = true;
		const initial = this.initializer?.();
		this.value = isObject(initial) ? clone(initial) : {};
	}

	toObject(): JsonObject {
		this.ensureHydrated();
		return clone(this.value);
	}

	get(key: string): unknown {
		this.ensureHydrated();
		return this.value[key];
	}

	set(key: string, value: unknown): string | undefined {
		this.ensureHydrated();
		const previous = this.value[key];
		this.value[key] = clone(value);
		try {
			persistPluginObject(this.name, clone(this.value));
			return undefined;
		} catch (error) {
			if (previous === undefined) delete this.value[key];
			else this.value[key] = previous;
			return error instanceof Error ? error.message : String(error);
		}
	}

	unset(key: string): string | undefined {
		this.ensureHydrated();
		const previous = this.value[key];
		delete this.value[key];
		try {
			persistPluginObject(this.name, clone(this.value));
			return undefined;
		} catch (error) {
			if (previous !== undefined) this.value[key] = previous;
			return error instanceof Error ? error.message : String(error);
		}
	}

	reset(): string | undefined {
		this.ensureHydrated();
		const previous = this.value;
		this.value = {};
		try {
			persistPluginObject(this.name, {});
			return undefined;
		} catch (error) {
			this.value = previous;
			return error instanceof Error ? error.message : String(error);
		}
	}
}

/** Split a command argument string into tokens, honoring single/double quotes. */
export function splitArgs(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: string | undefined;
	let started = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < input.length) {
				current += input[++i];
				started = true;
				continue;
			}
			if (ch === quote) {
				quote = undefined;
				continue;
			}
			current += ch;
			started = true;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			started = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (started) {
				tokens.push(current);
				current = "";
				started = false;
			}
			continue;
		}
		current += ch;
		started = true;
	}
	if (started || quote) tokens.push(current);
	return tokens;
}

export function formatValue(value: unknown): string {
	if (value === undefined) return "(unset)";
	if (Array.isArray(value)) return value.length ? value.join(", ") : "(empty)";
	if (typeof value === "boolean") return value ? "on" : "off";
	if (typeof value === "string") return value || '""';
	if (value && typeof value === "object") return JSON.stringify(value);
	return String(value);
}

export const boolParam = (description: string): ParamSpec => ({
	description,
	parse(tokens) {
		if (tokens.length !== 1) return { ok: false, error: "expected on or off" };
		const raw = tokens[0]!.trim().toLowerCase();
		if (["on", "true", "yes", "1", "enabled"].includes(raw)) return { ok: true, value: true };
		if (["off", "false", "no", "0", "disabled"].includes(raw)) return { ok: true, value: false };
		return { ok: false, error: `expected on or off, got "${tokens[0]}"` };
	},
});

export const stringParam = (
	description: string,
	options: { allowEmpty?: boolean } = {},
): ParamSpec => ({
	description,
	parse(tokens) {
		const value = tokens.join(" ").trim();
		if (!value && !options.allowEmpty) return { ok: false, error: "expected a value" };
		return { ok: true, value };
	},
});

export const intParam = (
	description: string,
	options: { min?: number; max?: number } = {},
): ParamSpec => ({
	description,
	parse(tokens) {
		if (tokens.length !== 1) return { ok: false, error: "expected an integer" };
		const raw = tokens[0]!.trim();
		const value = Number(raw);
		if (!raw || !Number.isFinite(value) || !Number.isInteger(value)) {
			return { ok: false, error: `expected an integer, got "${tokens[0]}"` };
		}
		if (options.min !== undefined && value < options.min) {
			return { ok: false, error: `must be at least ${options.min}` };
		}
		if (options.max !== undefined && value > options.max) {
			return { ok: false, error: `must be at most ${options.max}` };
		}
		return { ok: true, value };
	},
});

export const listParam = (description: string): ParamSpec => ({
	description,
	parse(tokens) {
		if (tokens.length === 1 && tokens[0] === "") return { ok: true, value: [] };
		const values = tokens
			.flatMap((token) => token.split(","))
			.map((item) => item.trim())
			.filter(Boolean);
		return { ok: true, value: values };
	},
});

export const enumParam = (description: string, allowed: readonly string[]): ParamSpec => ({
	description,
	parse(tokens) {
		if (tokens.length !== 1) return { ok: false, error: `expected one of: ${allowed.join(", ")}` };
		const value = tokens[0]!.trim().toLowerCase();
		if (!allowed.includes(value)) {
			return { ok: false, error: `expected one of: ${allowed.join(", ")}; got "${tokens[0]}"` };
		}
		return { ok: true, value };
	},
});

export interface SettingsCommandOptions {
	command: string;
	args: string[];
	settings: PluginSettings;
	params: Record<string, ParamSpec>;
	ui: CommandUi;
	describe: () => string[];
	onChange?: (change: ConfigChange) => void | Promise<void>;
	allowToggle?: boolean;
	allowKeyValue?: boolean;
	extraUsage?: string;
}

/**
 * True when the tokens look like a settings subcommand for this plugin. Use
 * this to avoid hijacking commands that also accept free-form queries.
 */
export function isSettingsInvocation(
	tokens: string[],
	params: Record<string, ParamSpec>,
	options: { allowToggle?: boolean; allowKeyValue?: boolean } = {},
): boolean {
	if (tokens.length === 0) return false;
	const first = tokens[0]!.toLowerCase();
	if (["config", "status", "set", "unset", "reset"].includes(first)) return true;
	if ((options.allowToggle ?? true) && (first === "on" || first === "off") && params.enabled) return true;
	if (options.allowKeyValue ?? true) {
		if (params[first] && tokens.length > 1) return true;
		const eq = first.indexOf("=");
		if (eq > 0 && params[first.slice(0, eq)]) return true;
	}
	return false;
}

export function settingsUsage(
	command: string,
	params: Record<string, ParamSpec>,
	options: { allowToggle?: boolean; extraUsage?: string } = {},
): string {
	const parts = ["status"];
	if ((options.allowToggle ?? true) && params.enabled) parts.push("on | off");
	parts.push("set <key> <value>", "unset <key>", "reset");
	if (options.extraUsage) parts.push(options.extraUsage);
	const keys = Object.keys(params);
	const lines = [`Usage: /${command} ${parts.join(" | ")}`];
	if (keys.length > 0) {
		lines.push("Parameters:");
		for (const key of keys) lines.push(`  ${key} — ${params[key]!.description}`);
	}
	return lines.join("\n");
}

export async function handleSettingsCommand(options: SettingsCommandOptions): Promise<void> {
	const { command, settings, params, ui } = options;
	const allowToggle = options.allowToggle ?? true;
	const allowKeyValue = options.allowKeyValue ?? true;
	const tokens = [...options.args];

	const fail = (message: string) => {
		ui.notify(message, "error");
	};

	const usage = () => settingsUsage(command, params, { allowToggle, extraUsage: options.extraUsage });

	const showStatus = () => {
		const lines = [...options.describe(), "", usage()];
		ui.notify(lines.join("\n"), "info");
	};

	const applySet = async (key: string, valueTokens: string[]) => {
		const spec = params[key];
		if (!spec) {
			fail(`${command}: unknown parameter "${key}". Available: ${Object.keys(params).join(", ") || "(none)"}`);
			return;
		}
		const parsed = spec.parse(valueTokens);
		if (!parsed.ok) {
			fail(`${command}: invalid ${key}: ${parsed.error}`);
			return;
		}
		const error = settings.set(key, parsed.value);
		if (error) {
			fail(`${command}: could not save ${key}: ${error}`);
			return;
		}
		await options.onChange?.({ action: "set", key, value: parsed.value });
		ui.notify(`${command}: ${key} = ${formatValue(parsed.value)}`, "info");
	};

	if (tokens.length === 0) {
		showStatus();
		return;
	}

	const first = tokens[0]!.toLowerCase();
	if (first === "status" && tokens.length === 1) {
		showStatus();
		return;
	}

	if ((first === "on" || first === "off") && allowToggle && params.enabled) {
		if (tokens.length !== 1) {
			fail(usage());
			return;
		}
		await applySet("enabled", [first]);
		return;
	}

	if (first === "set") {
		if (tokens.length < 3) {
			fail(usage());
			return;
		}
		await applySet(tokens[1]!, tokens.slice(2));
		return;
	}

	if (first === "unset") {
		if (tokens.length !== 2) {
			fail(usage());
			return;
		}
		const key = tokens[1]!;
		if (!params[key]) {
			fail(`${command}: unknown parameter "${key}". Available: ${Object.keys(params).join(", ") || "(none)"}`);
			return;
		}
		const error = settings.unset(key);
		if (error) {
			fail(`${command}: could not save ${key}: ${error}`);
			return;
		}
		await options.onChange?.({ action: "unset", key });
		ui.notify(`${command}: ${key} unset (using default)`, "info");
		return;
	}

	if (first === "reset") {
		if (tokens.length !== 1) {
			fail(usage());
			return;
		}
		const error = settings.reset();
		if (error) {
			fail(`${command}: could not reset settings: ${error}`);
			return;
		}
		await options.onChange?.({ action: "reset" });
		ui.notify(`${command}: settings reset to defaults`, "info");
		return;
	}

	if (allowKeyValue) {
		const eq = first.indexOf("=");
		if (eq > 0 && params[first.slice(0, eq)]) {
			const key = first.slice(0, eq);
			const inlineValue = first.slice(eq + 1);
			await applySet(key, inlineValue ? [inlineValue, ...tokens.slice(1)] : tokens.slice(1));
			return;
		}
		if (params[first] && tokens.length > 1) {
			await applySet(first, tokens.slice(1));
			return;
		}
	}

	fail(usage());
}
