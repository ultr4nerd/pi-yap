import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SETTINGS_KEY = "yap";

export type ProviderKind = "local" | "openai" | "groq" | "custom";
const KINDS: readonly ProviderKind[] = ["local", "openai", "groq", "custom"];

/** Which provider and model to use. Only exists once the user chose one. */
export interface ProviderChoice {
	provider: ProviderKind;
	/** Catalog id (local) or the remote model name. */
	model: string;
	/** custom: the server's OpenAI-compatible base URL, e.g. http://localhost:8080/v1. */
	baseUrl?: string;
	/** Environment variable with the API key (custom; optional override for openai/groq). */
	apiKeyEnv?: string;
}

export interface YapSettings {
	/** Undefined means "not configured": pi-yap never picks or downloads anything by itself. */
	choice: ProviderChoice | undefined;
	/** Spoken language hint ("auto" lets the model detect it). */
	language: string;
	/** "auto": live provisional text where it is real and free (streaming models, local re-transcription); "off": text when the take ends. */
	partials: "auto" | "off";
	/** "clean" drops fillers where the model supports it. */
	style: "clean" | "verbatim";
	/** Start / stop shortcut (pi key syntax); "" disables it. */
	shortcut: string;
	/** Languages for recommendations, and the fallback for models that cannot detect the language. */
	languages: string[];
	/** "auto": the rail shows only where a microphone can work; "always" / "never" force it. */
	rail: "auto" | "always" | "never";
}

export const DEFAULTS: Omit<YapSettings, "choice"> = {
	language: "auto",
	partials: "auto",
	style: "clean",
	shortcut: "ctrl+alt+r",
	languages: ["es", "en"],
	rail: "auto",
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function parseChoice(raw: unknown): ProviderChoice | undefined {
	const m = obj(raw);
	const model = str(m.model);
	if (!model) return undefined;
	const provider = KINDS.includes(m.provider as ProviderKind) ? (m.provider as ProviderKind) : "local";
	const baseUrl = str(m.baseUrl);
	if (provider === "custom" && !baseUrl) return undefined;
	return { provider, model, ...(baseUrl ? { baseUrl } : {}), ...(str(m.apiKeyEnv) ? { apiKeyEnv: str(m.apiKeyEnv) } : {}) };
}

/** settings.json `yap` block + the picker's saved choice. The picker's choice wins: settings.json only seeds it. */
export function resolveSettings(raw: unknown, saved: ProviderChoice | undefined): YapSettings {
	const m = obj(raw);
	const langs = Array.isArray(m.languages) ? m.languages.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
	return {
		choice: saved ?? parseChoice(m),
		language: str(m.language) ?? DEFAULTS.language,
		partials: m.partials === "off" ? "off" : "auto",
		style: m.style === "verbatim" ? "verbatim" : "clean",
		shortcut: typeof m.shortcut === "string" ? m.shortcut.trim() : DEFAULTS.shortcut,
		languages: langs.length ? langs : DEFAULTS.languages,
		rail: m.rail === "always" || m.rail === "never" ? m.rail : "auto",
	};
}

export function stateFile(agentDir: string): string {
	return join(agentDir, "pi-yap", "state.json");
}

export function readState(agentDir: string): ProviderChoice | undefined {
	try {
		const file = stateFile(agentDir);
		return existsSync(file) ? parseChoice(JSON.parse(readFileSync(file, "utf8"))) : undefined;
	} catch {
		return undefined;
	}
}

export function writeState(agentDir: string, choice: ProviderChoice): void {
	const file = stateFile(agentDir);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(choice, null, 2)}\n`);
}

/** settings.json read directly at load time: shortcuts must be registered before session_start. */
export function readGlobalSettings(agentDir: string): unknown {
	try {
		return obj(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8").replace(/^\uFEFF/, "")))[SETTINGS_KEY];
	} catch {
		return undefined;
	}
}
