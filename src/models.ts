/**
 * Model catalog and files on disk.
 *
 * The catalog is @handy-computer/models. Files live in the standard Hugging Face cache,
 * laid out exactly like huggingface_hub does, so a model that any other program using
 * that cache already fetched is never downloaded twice:
 *
 *   <hub>/models--<org>--<repo>/blobs/<sha256>                       the file, once
 *   <hub>/models--<org>--<repo>/blobs/<sha256>.incomplete            a resumable download
 *   <hub>/models--<org>--<repo>/snapshots/<revision>/<filename>      → ../../blobs/<sha256>
 *
 * <hub> is $HF_HUB_CACHE, else $HF_HOME/hub, else ~/.cache/huggingface/hub. For these LFS
 * files the blob key (the server's ETag) is the content's sha256, which the catalog pins.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { CURATED_MODELS, getModel, modelFile, recommend } from "@handy-computer/models";

export type CatalogModel = (typeof CURATED_MODELS)[number];

export interface ModelEntry {
	id: string;
	name: string;
	languages: readonly string[];
	size: number;
	streaming: boolean;
	repository: string;
	revision: string;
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
		repository: model.repository,
		revision: model.revision,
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

// ── Hugging Face cache layout ──────────────────────────────────────────────

/** Same resolution as huggingface_hub and @huggingface/hub. */
export function hubCacheDir(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.HF_HUB_CACHE || env.HUGGINGFACE_HUB_CACHE;
	if (explicit) return explicit;
	const home = env.HF_HOME || join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "huggingface");
	return join(home, "hub");
}

export function repoDir(entry: ModelEntry): string {
	return join(hubCacheDir(), `models--${entry.repository.replace(/\//g, "--")}`);
}

export function blobPath(entry: ModelEntry): string {
	return join(repoDir(entry), "blobs", entry.sha256);
}

export function snapshotPath(entry: ModelEntry): string {
	return join(repoDir(entry), "snapshots", entry.revision, entry.filename);
}

const partialPath = (entry: ModelEntry) => `${blobPath(entry)}.incomplete`;

/** Where previous versions of this extension kept models (read, then moved into the cache). */
function legacyPaths(agentDir: string, entry: ModelEntry): string[] {
	return [join(agentDir, "pi-yap", "models", entry.filename), join(agentDir, "pi-dictation", "models", entry.filename)];
}

const sizeIs = (path: string, size: number) => {
	try {
		return statSync(path).size === size;
	} catch {
		return false;
	}
};

/** The model file to load: the cache snapshot, or a not-yet-migrated legacy copy. */
export function modelPath(agentDir: string, entry: ModelEntry): string {
	if (sizeIs(snapshotPath(entry), entry.size)) return snapshotPath(entry);
	return legacyPaths(agentDir, entry).find((p) => sizeIs(p, entry.size)) ?? snapshotPath(entry);
}

export function isInstalled(agentDir: string, entry: ModelEntry): boolean {
	return sizeIs(modelPath(agentDir, entry), entry.size);
}

/** Bytes of a resumable partial download, if any. */
export function partialBytes(entry: ModelEntry): number {
	try {
		return statSync(partialPath(entry)).size;
	} catch {
		return 0;
	}
}

/** snapshots/<rev>/<file> → the blob, relative like huggingface_hub; a copy where symlinks are unavailable. */
function linkSnapshot(entry: ModelEntry): void {
	const pointer = snapshotPath(entry);
	mkdirSync(dirname(pointer), { recursive: true });
	rmSync(pointer, { force: true });
	try {
		symlinkSync(relative(dirname(pointer), blobPath(entry)), pointer);
	} catch {
		copyFileSync(blobPath(entry), pointer);
	}
}

export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) {
		signal?.throwIfAborted();
		hash.update(chunk as Buffer);
	}
	return hash.digest("hex");
}

/**
 * Downloads into the cache: `<blob>.incomplete` (resumed when a previous attempt left
 * one), then size and sha256 are checked and it becomes the blob, linked from the
 * snapshot. A blob another app already fetched is reused without any download.
 * `onVerify` marks the end of measurable progress.
 */
export async function downloadModel(
	_agentDir: string,
	entry: ModelEntry,
	onProgress: (received: number, total: number | undefined) => void,
	signal?: AbortSignal,
	onVerify?: () => void,
): Promise<string> {
	const blob = blobPath(entry);
	mkdirSync(dirname(blob), { recursive: true });
	if (sizeIs(blob, entry.size)) {
		onProgress(entry.size, entry.size);
		onVerify?.();
		if ((await sha256File(blob, signal)) === entry.sha256) {
			linkSnapshot(entry);
			return snapshotPath(entry);
		}
		rmSync(blob, { force: true }); // a broken write by some cache user: fetch again
	}

	const part = partialPath(entry);
	let offset = partialBytes(entry);
	if (offset > entry.size) {
		rmSync(part, { force: true });
		offset = 0;
	}
	if (offset < entry.size) {
		const token = process.env.HF_TOKEN?.trim();
		const headers: Record<string, string> = { ...(offset ? { range: `bytes=${offset}-` } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) };
		const res = await fetch(entry.url, { signal, redirect: "follow", headers });
		if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
		if (offset && res.status !== 206) offset = 0; // the server ignored the range: start over
		const out = createWriteStream(part, { flags: offset ? "a" : "w" });
		let received = offset;
		// Progress is only real when the size is known: the catalog pins it.
		const total = entry.size || undefined;
		try {
			for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
				received += chunk.length;
				if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
				onProgress(received, total);
			}
		} finally {
			// Keep what arrived: the next attempt resumes from here.
			await new Promise<void>((r) => out.end(() => r()));
		}
		if (received !== entry.size) throw new Error(`download incomplete: ${received} of ${entry.size} bytes`);
	}
	onVerify?.();
	const digest = await sha256File(part, signal);
	if (digest !== entry.sha256) {
		rmSync(part, { force: true });
		throw new Error("download corrupted: sha256 mismatch");
	}
	renameSync(part, blob);
	linkSnapshot(entry);
	return snapshotPath(entry);
}

/**
 * Models downloaded by earlier versions (~/.pi/agent/pi-yap/models, pi-dictation/models)
 * move into the cache once their sha256 checks out, so other apps can share them.
 */
export async function migrateModels(agentDir: string, entries: readonly ModelEntry[]): Promise<string[]> {
	const moved: string[] = [];
	for (const entry of entries) {
		for (const legacy of legacyPaths(agentDir, entry)) {
			if (!sizeIs(legacy, entry.size)) continue;
			try {
				if (!sizeIs(blobPath(entry), entry.size)) {
					if ((await sha256File(legacy)) !== entry.sha256) continue;
					mkdirSync(dirname(blobPath(entry)), { recursive: true });
					renameSync(legacy, blobPath(entry));
				} else {
					rmSync(legacy, { force: true }); // already in the cache
				}
				linkSnapshot(entry);
				moved.push(entry.id);
			} catch {
				// Leave it in place; it still loads from there.
			}
		}
	}
	for (const dir of [join(agentDir, "pi-yap", "models"), join(agentDir, "pi-dictation", "models")]) removeIfEmpty(dir);
	return moved;
}

/** Bytes the model's files take on disk (blob, or a legacy copy). */
export function diskSize(agentDir: string, entry: ModelEntry): number {
	return isInstalled(agentDir, entry) ? entry.size : 0;
}

/**
 * Deletes this model revision from the cache (and any legacy copy or partial download).
 * The blob goes only when no other snapshot in the repository still points to it.
 */
export function deleteModel(agentDir: string, entry: ModelEntry): void {
	const repo = repoDir(entry);
	const blob = blobPath(entry);
	rmSync(snapshotPath(entry), { force: true });
	rmSync(partialPath(entry), { force: true });
	for (const legacy of legacyPaths(agentDir, entry)) rmSync(legacy, { force: true });
	if (!snapshotsReferencing(repo, blob)) rmSync(blob, { force: true });
	removeIfEmpty(join(repo, "snapshots", entry.revision));
	removeIfEmpty(join(repo, "snapshots"));
	removeIfEmpty(join(repo, "blobs"));
	removeIfEmpty(repo);
}

const run = promisify(execFile);

/**
 * Names of other processes that have the model file open right now (any program, found
 * through the OS, not a list of known apps). Empty when none, or where `lsof` is missing.
 */
export async function processesUsing(agentDir: string, entry: ModelEntry): Promise<string[]> {
	if (process.platform === "win32") return [];
	const files = [blobPath(entry), ...legacyPaths(agentDir, entry)].filter((p) => existsSync(p));
	if (!files.length) return [];
	try {
		// lsof exits 1 when nothing has the files open.
		const { stdout } = await run("lsof", ["-t", ...files], { timeout: 2000 }).catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? "" }));
		const pids = [...new Set(stdout.split(/\s+/).filter(Boolean))].filter((p) => Number(p) !== process.pid);
		if (!pids.length) return [];
		const { stdout: names } = await run("ps", ["-o", "comm=", "-p", pids.join(",")], { timeout: 2000 });
		return [...new Set(names.split("\n").map((n) => basename(n.trim())).filter(Boolean))];
	} catch {
		return [];
	}
}

function snapshotsReferencing(repo: string, blob: string): boolean {
	const snapshots = join(repo, "snapshots");
	if (!existsSync(snapshots)) return false;
	const walk = (dir: string): boolean =>
		readdirSync(dir, { withFileTypes: true }).some((d) => {
			const p = join(dir, d.name);
			if (d.isDirectory()) return walk(p);
			try {
				return lstatSync(p).isSymbolicLink() && resolve(dirname(p), readlinkSync(p)) === resolve(blob);
			} catch {
				return false;
			}
		});
	return walk(snapshots);
}

function removeIfEmpty(dir: string): void {
	try {
		if (readdirSync(dir).length === 0) rmdirSync(dir);
	} catch {
		// missing or not empty
	}
}

export function formatSize(bytes: number): string {
	return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

/** The cache path shown to people: ~ instead of the home directory. */
export function displayPath(path: string): string {
	const home = homedir();
	return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}
