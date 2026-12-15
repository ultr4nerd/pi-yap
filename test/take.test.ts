import assert from "node:assert/strict";
import { test } from "node:test";
import type { Provider } from "../src/providers.ts";
import { Agreement, createTake } from "../src/take.ts";

test("agreement: committed words never go back, punctuation changes do not unsettle them", () => {
	const a = new Agreement();
	assert.deepEqual(a.update("Quiero que revises el paquete.zone."), { committed: "", tentative: "Quiero que revises el paquete.zone." });
	assert.deepEqual(a.update("Quiero que revises el paquete.zone y que"), { committed: "Quiero que revises el paquete.zone", tentative: "y que" });
	const p = a.update("Quiero que revises el paquete.zone. Y que corras");
	assert.equal(p.committed, "Quiero que revises el paquete.zone. Y que");
	assert.equal(p.tentative, "corras");
	const q = a.update("Prefiero que revises"); // a bad pass: committed stays
	assert.equal(q.committed, "Quiero que revises el paquete.zone. Y que");
});

const fakeProvider = (decode: Provider["decode"], local = true): Provider => ({
	key: "fake",
	kind: local ? "local" : "custom",
	name: "fake",
	remote: !local,
	needsDownload: false,
	streaming: false,
	wholeAudio: false,
	livePreviews: local,
	missing: () => undefined,
	refresh: async () => {},
	prepare: async () => {},
	decode,
	dispose() {},
});

test("batch take: final text is one decode of everything; partials never duplicate it", async () => {
	const calls: number[] = [];
	let partials = 0;
	const take = await createTake(
		fakeProvider(async (pcm) => {
			calls.push(pcm.length);
			return "hola mundo";
		}),
		{ language: "auto", languages: ["es"], style: "clean", partials: true, onPartial: () => void partials++ },
	);
	take.push(new Float32Array(16000 * 3));
	await new Promise((r) => setTimeout(r, 900)); // a preview pass runs
	assert.ok(partials >= 1);
	assert.equal(take.partial?.tentative || take.partial?.committed, "hola mundo");
	const text = await take.finish(new AbortController().signal);
	assert.equal(text, "hola mundo");
	assert.equal(take.partial?.committed, "hola mundo", "after the final pass: once, not twice");
	assert.equal(take.partial?.tentative, "");
});

test("remote providers get no preview passes (each one would be a paid request)", async () => {
	let calls = 0;
	const take = await createTake(fakeProvider(async () => (calls++, "x"), false), { language: "auto", languages: [], style: "clean", partials: true, onPartial() {} });
	take.push(new Float32Array(16000 * 3));
	await new Promise((r) => setTimeout(r, 900));
	assert.equal(calls, 0);
	await take.finish(new AbortController().signal);
	assert.equal(calls, 1);
});

test("cancelling a take aborts its provider work", async () => {
	let aborted = false;
	const take = await createTake(
		fakeProvider((_pcm, _o, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => ((aborted = true), reject(signal.reason))))),
		{ language: "auto", languages: [], style: "clean", partials: false, onPartial() {} },
	);
	take.push(new Float32Array(16000));
	const ac = new AbortController();
	const finishing = take.finish(ac.signal);
	await new Promise((r) => setTimeout(r, 20)); // the decode is in flight
	ac.abort(new Error("cancelled"));
	await assert.rejects(finishing);
	assert.ok(aborted);
});

test("cutting a chunk does not blank the live text while that chunk decodes", async () => {
	const { FRAME } = await import("../src/vad.ts");
	let release: (t: string) => void = () => {};
	let calls = 0;
	const take = await createTake(
		{
			...fakeProvider(async (pcm) => {
				calls++;
				if (calls === 2) return new Promise<string>((r) => (release = r)); // the cut chunk decodes slowly
				void pcm;
				return "uno dos tres";
			}),
		},
		{ language: "auto", languages: [], style: "clean", partials: true, onPartial() {} },
	);
	// 46 s of speech with a pause at 30 s: the first 30 s become a chunk once cut.
	const seconds = 46;
	const frames = Math.floor((seconds * 16000) / FRAME);
	for (let i = 0; i < frames; i += 50) {
		const n = Math.min(50, frames - i);
		const probs = Array.from({ length: n }, (_, k) => (Math.abs(((i + k) * FRAME) / 16000 - 30) < 0.4 ? 0.01 : 0.9));
		take.push(new Float32Array(n * FRAME), probs);
		if (i === 0) await new Promise((r) => setTimeout(r, 900)); // a preview of the open chunk lands
	}
	await new Promise((r) => setTimeout(r, 0)); // the cut chunk's decode starts on the next tick
	assert.equal(calls, 2, "one preview, then the cut chunk started decoding");
	const during = take.partial;
	assert.equal(`${during?.committed} ${during?.tentative}`.trim(), "uno dos tres", "the cut chunk's last preview stays while it decodes");
	release("texto del primer trozo");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(take.partial?.committed, "texto del primer trozo", "then its decoded text replaces it");
	await take.finish(new AbortController().signal).catch(() => {});
});
