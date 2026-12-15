import assert from "node:assert/strict";
import { test } from "node:test";
import { FRAME, Framer, SpeechFilter, SpeechGate } from "../src/vad.ts";

test("gate: onset needs consecutive voiced frames, keeps the prefill, ends after the hangover", () => {
	const g = new SpeechGate<number>({ prefillFrames: 2, onsetFrames: 2, hangoverFrames: 1 });
	const out: number[] = [];
	const push = (n: number, voiced: boolean) => out.push(...g.push(n, voiced));
	push(1, false);
	push(2, false);
	push(3, true); // onset 1 of 2
	assert.deepEqual(out, []);
	push(4, true); // speech: prefill (2) + 3 + 4
	assert.deepEqual(out, [2, 3, 4]);
	push(5, false); // hangover
	push(6, false); // end
	push(7, false);
	assert.deepEqual(out, [2, 3, 4, 5]);
});

test("framer re-cuts 480-sample chunks into 512-sample frames, nothing lost", () => {
	const f = new Framer();
	const frames: Float32Array[] = [];
	for (let i = 0; i < 10; i++) f.push(new Float32Array(480).fill(i), (x) => frames.push(x));
	f.flush((x) => frames.push(x));
	assert.equal(frames.reduce((n, x) => n + x.length, 0), 4800);
	assert.ok(frames.slice(0, -1).every((x) => x.length === FRAME));
});

test("filter keeps speech with its probabilities, drops silence", async () => {
	const kept: { n: number; probs?: number[] }[] = [];
	const filter = new SpeechFilter({
		openScorer: async () => ({ score: async (frame) => (frame[0]! > 0 ? 0.9 : 0.01), dispose() {} }),
		onSpeech: (pcm, probs) => kept.push({ n: pcm.length, probs }),
		hangoverMs: 0,
	});
	for (let i = 0; i < 40; i++) filter.push(new Float32Array(FRAME).fill(0)); // silence
	for (let i = 0; i < 20; i++) filter.push(new Float32Array(FRAME).fill(0.5)); // speech
	for (let i = 0; i < 40; i++) filter.push(new Float32Array(FRAME).fill(0)); // silence
	await filter.finish();
	assert.ok(filter.keptSamples > 20 * FRAME && filter.keptSamples < 40 * FRAME, String(filter.keptSamples / FRAME));
	assert.ok(kept.every((k) => k.probs && k.probs.length === k.n / FRAME));
});

test("a detector that cannot load keeps the whole take (nothing lost)", async () => {
	let kept = 0;
	const filter = new SpeechFilter({ openScorer: async () => Promise.reject(new Error("no model")), onSpeech: (pcm) => void (kept += pcm.length), hangoverMs: 0 });
	for (let i = 0; i < 10; i++) filter.push(new Float32Array(FRAME));
	await filter.finish();
	assert.equal(filter.failed, true);
	assert.equal(kept, 10 * FRAME);
});
