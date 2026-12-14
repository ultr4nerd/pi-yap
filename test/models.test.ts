import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { blobPath, deleteModel, downloadModel, hubCacheDir, isInstalled, migrateModels, type ModelEntry, modelPath, partialBytes, repoDir, snapshotPath } from "../src/models.ts";

const root = mkdtempSync(join(tmpdir(), "pi-yap-models-"));
const agentDir = join(root, "agent");
const body = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));
const sha = createHash("sha256").update(body).digest("hex");
let server: Server;
let url = "";
let requests: string[] = [];
let cutAfter: number | undefined; // drop the connection after this many bytes

before(async () => {
	process.env.HF_HUB_CACHE = join(root, "hub");
	server = createServer((req, res) => {
		requests.push(req.headers.range ?? "full");
		const m = /bytes=(\d+)-/.exec(req.headers.range ?? "");
		const start = m ? Number(m[1]) : 0;
		res.writeHead(m ? 206 : 200, { "content-length": String(body.length - start), connection: "close" });
		if (cutAfter === undefined) return void res.end(body.subarray(start));
		// A dropped connection: part of the file arrives, then the socket closes.
		res.write(body.subarray(start, start + cutAfter), () => setTimeout(() => res.socket?.destroy(), 20));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	url = `http://127.0.0.1:${(server.address() as { port: number }).port}/model.gguf`;
});
after(() => {
	server.close();
	rmSync(root, { recursive: true, force: true });
});

const entry = (rev = "abc123", file = "model-Q8_0.gguf"): ModelEntry => ({
	id: "m",
	name: "Model",
	languages: ["es"],
	size: body.length,
	streaming: false,
	repository: "handy-computer/model-gguf",
	revision: rev,
	url,
	filename: file,
	sha256: sha,
});

test("cache location follows huggingface_hub", () => {
	assert.equal(hubCacheDir({ HF_HUB_CACHE: "/a" }), "/a");
	assert.equal(hubCacheDir({ HF_HOME: "/h" }), "/h/hub");
	assert.equal(hubCacheDir({ XDG_CACHE_HOME: "/x" }), "/x/huggingface/hub");
	assert.match(hubCacheDir({}), /\.cache\/huggingface\/hub$/);
	assert.equal(repoDir(entry()), join(root, "hub", "models--handy-computer--model-gguf"));
});

test("download lands in the HF layout: blob by sha256, snapshot symlinked", async () => {
	requests = [];
	const e = entry();
	const progress: number[] = [];
	await downloadModel(agentDir, e, (r) => progress.push(r));
	assert.equal(statSync(blobPath(e)).size, body.length);
	assert.ok(lstatSync(snapshotPath(e)).isSymbolicLink());
	assert.equal(readlinkSync(snapshotPath(e)), join("..", "..", "blobs", sha));
	assert.equal(modelPath(agentDir, e), snapshotPath(e));
	assert.ok(isInstalled(agentDir, e));
	assert.equal(progress.at(-1), body.length);
	deleteModel(agentDir, e);
});

test("a model another app already cached is not downloaded again", async () => {
	const e = entry();
	mkdirSync(join(repoDir(e), "blobs"), { recursive: true });
	writeFileSync(blobPath(e), body); // e.g. Pi Voice fetched it
	requests = [];
	await downloadModel(agentDir, e, () => {});
	assert.deepEqual(requests, []);
	assert.ok(isInstalled(agentDir, e));
	deleteModel(agentDir, e);
});

test("a cancelled download resumes where it stopped", async () => {
	const e = entry();
	cutAfter = 80_000;
	await assert.rejects(downloadModel(agentDir, e, () => {}));
	assert.equal(partialBytes(e), 80_000);
	assert.ok(!isInstalled(agentDir, e));
	cutAfter = undefined;
	requests = [];
	await downloadModel(agentDir, e, () => {});
	assert.deepEqual(requests, ["bytes=80000-"]);
	assert.ok(isInstalled(agentDir, e));
	assert.equal(partialBytes(e), 0);
	deleteModel(agentDir, e);
});

test("a corrupt download is rejected and not left behind", async () => {
	const e = { ...entry(), sha256: "0".repeat(64) };
	await assert.rejects(downloadModel(agentDir, e, () => {}), /sha256/);
	assert.ok(!existsSync(blobPath(e)));
	assert.equal(partialBytes(e), 0);
});

test("delete removes only this revision; a blob still used by another snapshot stays", async () => {
	const a = entry("rev-a");
	const b = entry("rev-b"); // same content, two revisions
	await downloadModel(agentDir, a, () => {});
	await downloadModel(agentDir, b, () => {});
	deleteModel(agentDir, a);
	assert.ok(!existsSync(snapshotPath(a)));
	assert.ok(existsSync(blobPath(b)), "still referenced by rev-b");
	assert.ok(isInstalled(agentDir, b));
	deleteModel(agentDir, b);
	assert.ok(!existsSync(blobPath(b)));
	assert.ok(!existsSync(repoDir(b)), "empty folders cleaned up");
});

test("models from earlier versions move into the cache after a sha256 check", async () => {
	const e = entry();
	const legacy = join(agentDir, "pi-yap", "models", e.filename);
	mkdirSync(join(agentDir, "pi-yap", "models"), { recursive: true });
	writeFileSync(legacy, body);
	assert.equal(modelPath(agentDir, e), legacy, "usable before migrating");
	assert.deepEqual(await migrateModels(agentDir, [e]), ["m"]);
	assert.ok(!existsSync(legacy));
	assert.ok(!existsSync(join(agentDir, "pi-yap", "models")), "old folder removed when empty");
	assert.equal(modelPath(agentDir, e), snapshotPath(e));
	deleteModel(agentDir, e);
	const bad = join(agentDir, "pi-dictation", "models", "other.gguf");
	mkdirSync(join(agentDir, "pi-dictation", "models"), { recursive: true });
	writeFileSync(bad, Buffer.alloc(body.length));
	assert.deepEqual(await migrateModels(agentDir, [{ ...e, filename: "other.gguf", revision: "x" }]), [], "wrong content stays put");
	assert.ok(existsSync(bad));
	assert.ok(!existsSync(blobPath(e)), "and never enters the shared cache");
});

test("whoever has the model open is found through the OS, whatever program it is", { skip: process.platform === "win32" }, async () => {
	const { spawn } = await import("node:child_process");
	const { processesUsing } = await import("../src/models.ts");
	const e = entry("rev-open");
	await downloadModel(agentDir, e, () => {});
	assert.deepEqual(await processesUsing(agentDir, e), [], "nobody, and never ourselves");
	const reader = spawn("tail", ["-f", blobPath(e)], { stdio: "ignore" });
	await new Promise((r) => setTimeout(r, 300));
	try {
		assert.deepEqual(await processesUsing(agentDir, e), ["tail"]);
	} finally {
		reader.kill();
		deleteModel(agentDir, e);
	}
});
