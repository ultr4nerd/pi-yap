import assert from "node:assert/strict";
import { test } from "node:test";
import { type Missing, Setup, type SetupDeps, type SetupTarget } from "../src/setup.ts";

const target: SetupTarget = { id: "m", name: "Model", needsDownload: true };

function world(start: Missing | "ready" = "unconfigured") {
	let missing: Missing | undefined = start === "ready" ? undefined : start;
	let progress: (r: number, t: number | undefined) => void = () => {};
	let verify: () => void = () => {};
	const downloads: { resolve: () => void; reject: (e: unknown) => void; signal: AbortSignal }[] = [];
	const prepares: { resolve: () => void; reject: (e: unknown) => void; signal: AbortSignal }[] = [];
	const deps: SetupDeps = {
		now: () => 0,
		missing: () => missing,
		download(_t, onProgress, onVerify, signal) {
			progress = onProgress;
			verify = onVerify;
			return new Promise<void>((resolve, reject) => {
				downloads.push({ resolve, reject, signal });
				signal.addEventListener("abort", () => reject(signal.reason));
			});
		},
		prepare(_t, signal) {
			return new Promise<void>((resolve, reject) => {
				prepares.push({ resolve, reject, signal });
				signal.addEventListener("abort", () => reject(signal.reason));
			});
		},
		changed() {},
	};
	const s = new Setup(deps);
	return {
		s,
		downloads,
		prepares,
		progress: (r: number, t?: number) => progress(r, t),
		verify: () => verify(),
		setMissing: (m: Missing | undefined) => void (missing = m),
		flush: () => new Promise((r) => setTimeout(r, 0)),
	};
}

test("no provider yet is setup, not an error; a working provider starts in idle", () => {
	assert.deepEqual(world("unconfigured").s.view(), { kind: "setup" });
	assert.deepEqual(world("not-downloaded").s.view(), { kind: "setup" });
	const ready = world("ready").s;
	assert.equal(ready.view(), undefined);
	assert.equal(ready.ready, true);
});

test("download → verify (preparing) → load → completed → idle", async () => {
	const w = world("not-downloaded");
	w.s.install(target, false);
	assert.deepEqual(w.s.view(), { kind: "downloading", progress: undefined, frame: 0 }, "no size yet: scanner, no fake %");
	w.progress(380, 1000);
	assert.deepEqual(w.s.view(), { kind: "downloading", progress: 0.38, frame: 0 });
	w.verify();
	assert.equal(w.s.view()!.kind, "preparing");
	w.setMissing(undefined);
	w.downloads[0]!.resolve();
	await w.flush();
	assert.equal(w.s.view()!.kind, "preparing", "then loading");
	w.prepares[0]!.resolve();
	await w.flush();
	assert.deepEqual(w.s.view(), { kind: "setup-done", downloaded: true });
	w.s.finish(); // the user's ○, or the timer
	assert.equal(w.s.view(), undefined);
	w.s.dispose();
});

test("an already downloaded model skips the download", async () => {
	const w = world("not-initialized");
	w.s.install(target, true);
	assert.equal(w.downloads.length, 0);
	assert.equal(w.s.view()!.kind, "preparing");
	w.setMissing(undefined);
	w.prepares[0]!.resolve();
	await w.flush();
	assert.deepEqual(w.s.view(), { kind: "setup-done", downloaded: false });
	w.s.dispose();
});

test("cancel a download: back to setup, the late result is ignored", async () => {
	const w = world("not-downloaded");
	w.s.install(target, false);
	w.progress(500, 1000);
	w.s.cancel();
	assert.ok(w.downloads[0]!.signal.aborted);
	assert.deepEqual(w.s.view(), { kind: "setup" });
	w.verify();
	w.progress(900, 1000);
	await w.flush();
	assert.deepEqual(w.s.view(), { kind: "setup" });
	assert.equal(w.prepares.length, 0);
});

test("cancel while preparing: back to setup", async () => {
	const w = world("not-initialized");
	w.s.install(target, true);
	w.s.cancel();
	assert.ok(w.prepares[0]!.signal.aborted);
	w.prepares[0]!.resolve();
	await w.flush();
	assert.deepEqual(w.s.view(), { kind: "setup" });
});

test("download failure → setup error → retry downloads again", async () => {
	const w = world("not-downloaded");
	w.s.install(target, false);
	w.downloads[0]!.reject(new Error("HTTP 503"));
	await w.flush();
	assert.deepEqual(w.s.view(), { kind: "setup-error", canRetry: true });
	assert.equal(w.s.lastError, "HTTP 503");
	w.s.retry();
	assert.equal(w.downloads.length, 2);
	assert.equal(w.s.view()!.kind, "downloading");
	w.s.dispose();
});

test("a corrupt download (verification) or a failed load retries as a load when the file is there", async () => {
	const w = world("not-downloaded");
	w.s.install(target, false);
	w.verify();
	w.downloads[0]!.resolve();
	await w.flush();
	w.prepares[0]!.reject(new Error("model load failed"));
	await w.flush();
	assert.equal(w.s.view()!.kind, "setup-error");
	w.s.retry();
	assert.equal(w.downloads.length, 1, "no second download");
	assert.equal(w.prepares.length, 2);
	w.s.dispose();
});

test("a choice is kept only when setup succeeds; cancel or Esc on its error brings back the previous one", async () => {
	const events: string[] = [];
	const make = () => {
		const w = world("not-downloaded");
		(w.s as unknown as { deps: { ready: () => void; abandoned: () => void } }).deps.ready = () => void events.push("ready");
		(w.s as unknown as { deps: { ready: () => void; abandoned: () => void } }).deps.abandoned = () => void events.push("abandoned");
		return w;
	};
	const ok = make();
	ok.s.install(target, true);
	ok.prepares[0]!.resolve();
	await ok.flush();
	assert.deepEqual(events, ["ready"]);
	ok.s.dispose();

	events.length = 0;
	const cancelled = make();
	cancelled.s.install(target, false);
	cancelled.s.cancel();
	assert.deepEqual(events, ["abandoned"]);

	events.length = 0;
	const failed = make();
	failed.s.install(target, true);
	failed.prepares[0]!.reject(new Error("no API key"));
	await failed.flush();
	assert.equal(failed.s.view()!.kind, "setup-error");
	failed.s.dismiss(); // Esc
	assert.deepEqual(events, ["abandoned"]);
	assert.equal(failed.s.lastError, undefined);
});
