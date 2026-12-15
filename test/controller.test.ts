import assert from "node:assert/strict";
import { test } from "node:test";
import { Controller, type ControllerDeps } from "../src/controller.ts";
import type { Partial } from "../src/providers.ts";
import type { Take } from "../src/take.ts";

/** A scriptable world: microphone, model and composer under test control. */
function world(opts: { finalText?: string; failFinal?: boolean; failCapture?: boolean; failMidTake?: boolean } = {}) {
	let now = 0;
	let composer = "";
	const commits: string[] = [];
	let partialCb: () => void = () => {};
	let onAudio: (s: Float32Array) => void = () => {};
	let onFailure: (e: { message: string; fatal: boolean }) => void = () => {};
	const pending: { resolve: (t: string) => void; reject: (e: unknown) => void; signal: AbortSignal }[] = [];
	let partial: Partial | undefined;
	let cancelled = 0;
	let captureStopped = 0;
	const take: Take = {
		push() {},
		get partial() {
			return partial;
		},
		finish(signal: AbortSignal) {
			return new Promise<string>((resolve, reject) => {
				pending.push({ resolve, reject, signal });
				signal.addEventListener("abort", () => reject(signal.reason));
			});
		},
		cancel() {
			cancelled++;
		},
	};
	const deps: ControllerDeps = {
		now: () => now,
		async openCapture(a, f) {
			if (opts.failCapture) throw Object.assign(new Error("microphone access denied"), { fatal: true });
			onAudio = a;
			onFailure = f;
			return { stop: async () => void captureStopped++ };
		},
		// A stand-in VAD: frames with real energy are speech, quiet ones are not.
		createFilter(onSpeech) {
			let kept = 0;
			return {
				push(frame: Float32Array) {
					let e = 0;
					for (const x of frame) e += x * x;
					if (Math.sqrt(e / frame.length) > 0.01) {
						kept += frame.length;
						onSpeech(frame, undefined);
					}
				},
				finish: async () => {},
				discard() {},
				get keptSamples() {
					return kept;
				},
				failed: false,
			};
		},
		async createTake(cb) {
			partialCb = cb;
			return take;
		},
		transcribe: (_audio, signal) =>
			new Promise<string>((resolve, reject) => {
				pending.push({ resolve, reject, signal });
				signal.addEventListener("abort", () => reject(signal.reason));
			}),
		commit(text) {
			commits.push(text);
			composer += (composer ? " " : "") + text;
			return composer;
		},
		revert(after) {
			if (composer !== after) return false;
			composer = composer.slice(0, composer.length - commits.at(-1)!.length).trimEnd();
			return true;
		},
		composerText: () => composer,
		changed() {},
	};
	const c = new Controller(deps);
	const speak = (ms = 600) => {
		for (let t = 0; t < ms; t += 30) {
			now += 30;
			onAudio(Float32Array.from({ length: 480 }, (_, i) => 0.3 * Math.sin(i / 3)));
		}
	};
	/** A quiet room: tiny noise, never exact zeros. */
	const silence = (ms = 600) => {
		for (let t = 0; t < ms; t += 30) {
			now += 30;
			onAudio(Float32Array.from({ length: 480 }, () => (Math.random() - 0.5) * 0.0004));
		}
	};
	/** A device that delivers nothing (muted input, laptop lid closed). */
	const zeros = (ms = 600) => {
		for (let t = 0; t < ms; t += 30) {
			now += 30;
			onAudio(new Float32Array(480));
		}
	};
	return {
		c,
		speak,
		silence,
		zeros,
		flush: () => new Promise((r) => setTimeout(r, 0)),
		setPartial(p: Partial) {
			partial = p;
			partialCb();
		},
		get pending() {
			return pending;
		},
		get commits() {
			return commits;
		},
		get composer() {
			return composer;
		},
		setComposer(v: string) {
			composer = v;
		},

		get cancelled() {
			return cancelled;
		},
		get captureStopped() {
			return captureStopped;
		},
		fail: (m: string) => onFailure({ message: m, fatal: false }),
		advance: (ms: number) => void (now += ms),
	};
}

test("record → stop → one commit → completed with real timings", async () => {
	const w = world();
	await w.c.start();
	w.silence(300);
	assert.deepEqual(w.c.view(), { kind: "recording", levels: [0, 0, 0, 0, 0], elapsedMs: 300 }); // listening
	w.speak(900);
	const v = w.c.view();
	assert.equal(v.kind, "recording");
	assert.ok(v.kind === "recording" && v.levels.some((l) => l > 0));
	assert.equal(v.kind === "recording" && v.elapsedMs, 1200, "counter keeps going through silence");
	w.setPartial({ committed: "Quiero que", tentative: "revises" });
	assert.equal(w.c.provisional(), "Quiero que revises");
	const stopping = w.c.stop();
	await w.flush();
	assert.equal(w.c.phase.kind, "processing");
	w.advance(800);
	w.pending[0]!.resolve("Quiero que revises el package.json.");
	await stopping;
	assert.deepEqual(w.commits, ["Quiero que revises el package.json."]);
	assert.deepEqual(w.c.view(), { kind: "completed", audioMs: 1200, processMs: 800, canUndo: true });
	assert.equal(w.c.provisional(), undefined);
	assert.equal(w.captureStopped, 1);
	w.c.dispose();
});

test("cancel while recording: nothing inserted, previous text kept, late results ignored", async () => {
	const w = world();
	w.setComposer("Texto escrito a mano.");
	await w.c.start();
	w.speak();
	w.setPartial({ committed: "algo", tentative: "más" });
	w.c.cancel();
	assert.equal(w.c.phase.kind, "idle");
	assert.equal(w.c.provisional(), undefined);
	assert.ok(w.cancelled >= 1);
	w.setPartial({ committed: "tarde", tentative: "" }); // late partial
	assert.equal(w.c.provisional(), undefined);
	await w.c.stop(); // late stop is a no-op
	assert.deepEqual(w.commits, []);
	assert.equal(w.composer, "Texto escrito a mano.");
});

test("cancel while processing: the late final result never lands", async () => {
	const w = world();
	await w.c.start();
	w.speak();
	const stopping = w.c.stop();
	await w.flush();
	assert.equal(w.c.phase.kind, "processing");
	const job = w.pending[0]!;
	w.c.cancel();
	assert.ok(job.signal.aborted, "model work is aborted");
	job.resolve("demasiado tarde"); // a backend that ignores the abort
	await stopping;
	assert.deepEqual(w.commits, []);
	assert.equal(w.c.phase.kind, "idle");
});

test("stop twice, or stop racing cancel, commits at most once", async () => {
	const w = world();
	await w.c.start();
	w.speak();
	const a = w.c.stop();
	const b = w.c.stop();
	await w.flush();
	assert.equal(w.pending.length, 1);
	w.pending[0]!.resolve("una vez");
	await Promise.all([a, b]);
	assert.deepEqual(w.commits, ["una vez"]);
});

test("silence only: back to idle, nothing inserted, no error", async () => {
	const w = world();
	await w.c.start();
	w.silence(1500);
	await w.c.stop();
	assert.equal(w.c.phase.kind, "idle");
	assert.deepEqual(w.commits, []);
	assert.equal(w.pending.length, 0, "the model is not even asked");
});

test("transcription failure → error keeps audio → retry reuses it", async () => {
	const w = world();
	await w.c.start();
	w.speak(1000);
	const stopping = w.c.stop();
	await w.flush();
	w.pending[0]!.reject(new Error("out of memory"));
	await stopping;
	assert.deepEqual(w.c.view(), { kind: "error", canRetry: true });
	assert.equal(w.c.lastError, "out of memory");
	const p = w.c.phase;
	assert.ok(p.kind === "error" && p.audio && p.audio.length >= 15_000, "the recorded second is kept");
	const retrying = w.c.retry();
	await w.flush();
	assert.equal(w.c.phase.kind, "processing");
	w.pending[1]!.resolve("segunda vez");
	await retrying;
	assert.deepEqual(w.commits, ["segunda vez"]);
	assert.equal(w.c.phase.kind, "completed");
});

test("error undo discards only the failed take, not an earlier dictation", async () => {
	const w = world();
	await w.c.start();
	w.speak();
	let s = w.c.stop();
	await w.flush();
	w.pending[0]!.resolve("primero");
	await s;
	await w.c.start(); // a new take from completed
	w.speak();
	s = w.c.stop();
	await w.flush();
	w.pending[1]!.reject(new Error("backend"));
	await s;
	w.c.undo();
	assert.equal(w.c.phase.kind, "idle");
	assert.equal(w.composer, "primero");
});

test("capture that never opened: error without retry", async () => {
	const w = world({ failCapture: true });
	await w.c.start();
	assert.deepEqual(w.c.view(), { kind: "error", canRetry: false });
	await w.c.retry();
	assert.equal(w.c.phase.kind, "error");
	w.c.undo();
	assert.equal(w.c.phase.kind, "idle");
});

test("microphone lost mid-take: what was recorded is still transcribed", async () => {
	const w = world();
	await w.c.start();
	w.speak();
	w.fail("the microphone was disconnected");
	await w.flush();
	assert.equal(w.c.phase.kind, "processing");
	w.pending[0]!.resolve("lo grabado");
	await w.flush();
	await w.flush();
	assert.deepEqual(w.commits, ["lo grabado"]);
});

test("completed undo reverts exactly that insertion; after a manual edit it retires", async () => {
	const w = world();
	w.setComposer("Antes.");
	await w.c.start();
	w.speak();
	let s = w.c.stop();
	await w.flush();
	w.pending[0]!.resolve("Dictado.");
	await s;
	assert.equal(w.composer, "Antes. Dictado.");
	w.c.undo();
	assert.equal(w.composer, "Antes.");
	assert.equal(w.c.phase.kind, "idle");

	await w.c.start();
	w.speak();
	s = w.c.stop();
	await w.flush();
	w.pending[1]!.resolve("Otro.");
	await s;
	w.setComposer(`${w.composer} editado`);
	w.c.edited();
	assert.equal(w.c.phase.kind, "idle", "undo is no longer offered");
	w.c.undo();
	assert.equal(w.composer, "Antes. Otro. editado", "nothing foreign is removed");
});

test("consecutive dictations append in order", async () => {
	const w = world();
	for (const t of ["uno.", "dos.", "tres."]) {
		await w.c.start();
		w.speak();
		const s = w.c.stop();
		await w.flush();
		w.pending.at(-1)!.resolve(t);
		await s;
	}
	assert.equal(w.composer, "uno. dos. tres.");
});

test("digital silence (muted input, lid closed): error without retry, with a cause", async () => {
	const w = world();
	await w.c.start();
	w.zeros(1500);
	await w.c.stop();
	assert.deepEqual(w.c.view(), { kind: "error", canRetry: false });
	assert.match(w.c.lastError!, /digital silence/);
	assert.equal(w.pending.length, 0);
	w.c.undo();
	assert.equal(w.c.phase.kind, "idle");
});

test("error keeps the last provisional text until retry or undo", async () => {
	const w = world();
	await w.c.start();
	w.speak();
	w.setPartial({ committed: "Y que corras", tentative: "solo el typecheck" });
	const s = w.c.stop();
	await w.flush();
	w.pending[0]!.reject(new Error("backend"));
	await s;
	assert.equal(w.c.provisional(), "Y que corras solo el typecheck");
	assert.equal(w.c.holdsSubmit, true);
	w.c.undo();
	assert.equal(w.c.provisional(), undefined);
	assert.equal(w.c.holdsSubmit, false);
	assert.deepEqual(w.commits, []);
});

test("a take stops itself at the 15-minute limit and keeps what was said", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const w = world();
	await w.c.start();
	w.speak();
	t.mock.timers.tick(15 * 60_000);
	await new Promise((r) => setImmediate(r));
	assert.equal(w.c.phase.kind, "processing");
	w.pending[0]!.resolve("lo dicho");
	await new Promise((r) => setImmediate(r));
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(w.commits, ["lo dicho"]);
	w.c.dispose();
});

test("stopping before the microphone opened releases it (no microphone left open)", async () => {
	let opened = 0;
	let stopped = 0;
	let release: () => void = () => {};
	const c = new Controller({
		now: () => 0,
		openCapture: () =>
			new Promise((resolve) => {
				release = () => {
					opened++;
					resolve({ stop: async () => void stopped++ });
				};
			}),
		createFilter: () => ({ push() {}, finish: async () => {}, discard() {}, keptSamples: 0, failed: false }),
		createTake: async () => ({ push() {}, partial: undefined, finish: async () => "", cancel() {} }),
		transcribe: async () => "",
		commit: () => "",
		revert: () => true,
		composerText: () => "",
		changed() {},
	});
	const starting = c.start();
	await c.stop(); // the device is still opening
	release();
	await starting;
	await new Promise((r) => setImmediate(r));
	assert.equal(c.phase.kind, "idle");
	assert.equal(opened, 1);
	assert.equal(stopped, 1, "the late microphone is closed right away");
});

test("audio the microphone delivers while it is closing still belongs to the take", async () => {
	let onAudio: (s: Float32Array) => void = () => {};
	const kept: number[] = [];
	const speech = () => Float32Array.from({ length: 480 }, (_, i) => 0.3 * Math.sin(i / 3));
	const c = new Controller({
		now: () => 0,
		async openCapture(a) {
			onAudio = a;
			// Like @handy-computer/recorder: stop() delivers the last chunks before resolving.
			return { stop: async () => { for (let i = 0; i < 10; i++) onAudio(speech()); } };
		},
		createFilter: (onSpeech) => ({ push: (f: Float32Array) => { kept.push(f.length); onSpeech(f, undefined); }, finish: async () => {}, discard() {}, get keptSamples() { return kept.reduce((n, x) => n + x, 0); }, failed: false }),
		createTake: async () => ({ push() {}, partial: undefined, finish: async () => "fin", cancel() {} }),
		transcribe: async () => "",
		commit: () => "x",
		revert: () => true,
		composerText: () => "x",
		changed() {},
	});
	await c.start();
	for (let i = 0; i < 10; i++) onAudio(speech());
	await c.stop();
	assert.equal(kept.reduce((n, x) => n + x, 0), 20 * 480, "the 10 chunks delivered during stop() are not dropped");
	assert.equal(c.phase.kind === "completed" && Math.round(c.phase.audioMs), 600);
});
