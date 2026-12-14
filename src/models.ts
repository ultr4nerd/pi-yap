/**
 * Model catalog and local files. The catalog is @handy-computer/models (the same
 * curated list and recommendation method Pi Voice and Handy use); files live in
 * `<agentDir>/pi-yap/models/<filename>` and are verified against the catalog's sha256.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { CURATED_MODELS, getModel, modelFile, recommend } from "@handy-computer/models";

export type CatalogModel = (typeof CURATED_MODELS)[number];

export interface ModelEntry {
	id: string;
	name: string;
	languages: readonly string[];
	size: number;
	streaming: boolean;
	url: string;
	filename: string;
	sha256: string;
}

export const DEFAULT_MODEL_ID = "cohere-transcribe-2.0-nano";

export function entryFor(model: CatalogModel): ModelEntry {
	const file = modelFile(model);
	return {
		id: model.id,
		name: (model as { name?: string }).name ?? model.id,
		languages: model.languages,
		size: file.size,
		streaming: Boolean((model as { capabilities?: { streaming?: boolean } }).capabilities?.streaming ?? (model as { streaming?: unknown }).streaming),
		url: `https://huggingface.co/${model.repository}/resolve/${model.revision}/${file.filename}`,
		filename: file.filename,
		sha256: file.sha256,
	};
}

export function findModel(id: string): ModelEntry | undefined {
	const model = getModel(id) as CatalogModel | undefined;
	return model ? entryFor(model) : undefined;
}

/** Curated models that speak every given language, best picks first. */
export function modelsFor(languages: readonly string[], engineVersion: string): { entry: ModelEntry; roles: string[] }[] {
	const picks = recommend([...languages], { engineVersion });
	const byId = new Map<string, string[]>();
	for (const p of picks) byId.set(p.model.id, [...p.roles]);
	const speaks = (m: CatalogModel) => languages.every((l) => m.languages.some((x) => x === l || x.startsWith(`${l}-`)));
	const list = CURATED_MODELS.filter(speaks).map((m) => ({ entry: entryFor(m), roles: byId.get(m.id) ?? [] }));
	const rank = (roles: string[]) => (roles.includes("best") ? 0 : roles.includes("fast") ? 1 : roles.includes("accurate") ? 2 : 3);
	return list.sort((a, b) => rank(a.roles) - rank(b.roles));
}

export function modelsDir(agentDir: string): string {
	return join(agentDir, "pi-yap", "models");
}

/**
 * Models downloaded under the extension's previous name (pi-dictation) move to the
 * new folder instead of being downloaded again. Same volume: a rename, not a copy.
 */
export function migrateModels(agentDir: string): void {
	const old = join(agentDir, "pi-dictation", "models");
	if (!existsSync(old)) return;
	const dir = modelsDir(agentDir);
	mkdirSync(dir, { recursive: true });
	for (const file of readdirSync(old)) {
		if (file.endsWith(".part")) continue;
		const target = join(dir, file);
		if (!existsSync(target)) renameSync(join(old, file), target);
	}
}

export function modelPath(agentDir: string, entry: ModelEntry): string {
	return join(modelsDir(agentDir), entry.filename);
}

export function isInstalled(agentDir: string, entry: ModelEntry): boolean {
	const path = modelPath(agentDir, entry);
	return existsSync(path) && statSync(path).size === entry.size;
}

export async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/**
 * Downloads to `<file>.part`, verifies size and sha256, then renames into place,
 * so a loaded model file is never rewritten in place. `onVerify` marks the end of the
 * transfer: what follows has no measurable progress.
 */
export async function downloadModel(
	agentDir: string,
	entry: ModelEntry,
	onProgress: (received: number, total: number | undefined) => void,
	signal?: AbortSignal,
	onVerify?: () => void,
): Promise<string> {
	const dir = modelsDir(agentDir);
	mkdirSync(dir, { recursive: true });
	const target = modelPath(agentDir, entry);
	const part = `${target}.part`;
	rmSync(part, { force: true });
	const res = await fetch(entry.url, { signal, redirect: "follow" });
	if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
	// Progress is only real when the size is known: from the server, or from the catalog.
	const total = Number(res.headers.get("content-length")) || entry.size || undefined;
	const out = createWriteStream(part);
	let received = 0;
	try {
		for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
			received += chunk.length;
			if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
			onProgress(received, total);
		}
		await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
		if (received !== entry.size) throw new Error(`download incomplete: ${received} of ${entry.size} bytes`);
		onVerify?.();
		const digest = await sha256File(part);
		signal?.throwIfAborted();
		if (digest !== entry.sha256) throw new Error("download corrupted: sha256 mismatch");
		renameSync(part, target);
		return target;
	} catch (error) {
		out.destroy();
		rmSync(part, { force: true });
		throw error;
	}
}

export function formatSize(bytes: number): string {
	return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}
