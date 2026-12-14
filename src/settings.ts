import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** settings.json key; the previous name's key is still read when this one is absent. */
export const SETTINGS_KEY = "yap";
const LEGACY_KEY = "dictation";

export interface YapSettings {
	/**
	 * Catalog model id, only when the user chose one (`/yap-settings` or settings.json).
	 * Undefined means "not configured": pi-yap never picks or downloads a model by itself.
	 */
	model: string | undefined;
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
	/** Languages for the recommendations in `/yap-settings`. */
	languages: string[];
}

export const DEFAULTS: Omit<YapSettings, "model"> = {
	language: "auto",
	partials: "auto",
	style: "clean",
	shortcut: "ctrl+alt+r",
	languages: ["es", "en"],
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" ? v.trim() : undefined);

/** `all`: pi's merged settings object (or the parsed settings.json). */
export function settingsBlock(all: unknown): unknown {
	const a = obj(all);
	return a[SETTINGS_KEY] ?? a[LEGACY_KEY];
}

export function resolveSettings(raw: unknown, saved: { model?: string } = {}): YapSettings {
	const m = obj(raw);
	const langs = Array.isArray(m.languages) ? m.languages.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
	return {
		model: str(m.model) || saved.model || undefined,
		language: str(m.language) || DEFAULTS.language,
		partials: m.partials === "off" ? "off" : "auto",
		style: m.style === "verbatim" ? "verbatim" : "clean",
		shortcut: typeof m.shortcut === "string" ? m.shortcut.trim() : DEFAULTS.shortcut,
		languages: langs.length ? langs : DEFAULTS.languages,
	};
}

export function stateFile(agentDir: string): string {
	return join(agentDir, "pi-yap", "state.json");
}

/** The model choice, also from where the previous name (pi-dictation) kept it. */
export function readState(agentDir: string): { model?: string } {
	for (const file of [stateFile(agentDir), join(agentDir, "pi-dictation", "state.json")]) {
		try {
			if (!existsSync(file)) continue;
			const model = str(obj(JSON.parse(readFileSync(file, "utf8"))).model);
			if (model) return { model };
		} catch {
			// unreadable: try the next one
		}
	}
	return {};
}

export function writeState(agentDir: string, state: { model: string }): void {
	const file = stateFile(agentDir);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

/** settings.json read directly at load time: shortcuts must be registered before session_start. */
export function readGlobalSettings(agentDir: string): unknown {
	try {
		return settingsBlock(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8").replace(/^\uFEFF/, "")));
	} catch {
		return undefined;
	}
}
