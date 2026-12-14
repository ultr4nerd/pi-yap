import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_MODEL_ID } from "./models.ts";

export const SETTINGS_KEY = "dictation";

export interface DictationSettings {
	/** Catalog model id; `/dictate model` stores the choice outside settings.json. */
	model: string;
	/** Spoken language hint ("auto" lets the model detect it). */
	language: string;
	/**
	 * Live provisional text: "auto" uses the model's own streaming results, and for
	 * batch models re-transcribes the take so far (real model output, never invented);
	 * "off" shows text only when the take is finished.
	 */
	partials: "auto" | "off";
	/** "clean" drops fillers where the model supports it. */
	style: "clean" | "verbatim";
	/** Start/stop shortcut (pi key syntax); "" disables it. */
	shortcut: string;
	/** Languages for `/dictate model` recommendations. */
	languages: string[];
}

export const DEFAULTS: DictationSettings = {
	model: DEFAULT_MODEL_ID,
	language: "auto",
	partials: "auto",
	style: "clean",
	shortcut: "ctrl+alt+r",
	languages: ["es", "en"],
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" ? v.trim() : undefined);

export function resolveSettings(raw: unknown, saved: { model?: string } = {}): DictationSettings {
	const m = obj(raw);
	const langs = Array.isArray(m.languages) ? m.languages.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
	return {
		model: str(m.model) || saved.model || DEFAULTS.model,
		language: str(m.language) || DEFAULTS.language,
		partials: m.partials === "off" ? "off" : "auto",
		style: m.style === "verbatim" ? "verbatim" : "clean",
		shortcut: typeof m.shortcut === "string" ? m.shortcut.trim() : DEFAULTS.shortcut,
		languages: langs.length ? langs : DEFAULTS.languages,
	};
}

export function stateFile(agentDir: string): string {
	return join(agentDir, "pi-dictation", "state.json");
}

export function readState(agentDir: string): { model?: string } {
	try {
		const file = stateFile(agentDir);
		if (!existsSync(file)) return {};
		const model = str(obj(JSON.parse(readFileSync(file, "utf8"))).model);
		return model ? { model } : {};
	} catch {
		return {};
	}
}

export function writeState(agentDir: string, state: { model: string }): void {
	const file = stateFile(agentDir);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

/** settings.json is read directly at load time: shortcuts must be registered before session_start. */
export function readGlobalSettings(agentDir: string): unknown {
	try {
		return JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8").replace(/^\uFEFF/, ""))?.[SETTINGS_KEY];
	} catch {
		return undefined;
	}
}
