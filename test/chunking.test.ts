import assert from "node:assert/strict";
import { test } from "node:test";
import { ChunkedTranscriber, cutCandidates, joinTranscripts, MAX_CHUNK_SAMPLES, planCuts, speechSegments } from "../src/chunking.ts";
import { FRAME, SAMPLE_RATE } from "../src/vad.ts";

/** Probabilities: speech everywhere except short pauses at the given seconds. */
const probsWithPauses = (seconds: number, pauses: number[]) => {
	const frames = Math.ceil((seconds * SAMPLE_RATE) / FRAME);
	return Array.from({ length: frames }, (_, i) => (pauses.some((p) => Math.abs((i * FRAME) / SAMPLE_RATE - p) < 0.4) ? 0.01 : 0.9));
};

test("40 s or less is never cut; longer audio is cut at pauses near 30 s", () => {
	const short = 40 * SAMPLE_RATE;
	assert.deepEqual(planCuts(cutCandidates(speechSegments(probsWithPauses(40, [20]), short), short), short), []);
	const long = 95 * SAMPLE_RATE;
	const cuts = planCuts(cutCandidates(speechSegments(probsWithPauses(95, [12, 29, 47, 61, 88]), long), long), long);
	assert.ok(cuts.length >= 2);
	assert.ok(cuts.every((c, i) => c - (cuts[i - 1] ?? 0) <= MAX_CHUNK_SAMPLES));
	assert.ok(Math.abs(cuts[0]! / SAMPLE_RATE - 29) < 1, `first cut at ${cuts[0]! / SAMPLE_RATE}s`);
});

test("chunk texts join with one space, none for unspaced scripts", () => {
	assert.equal(joinTranscripts(["Hola.", "", " Mundo "]), "Hola. Mundo");
	assert.equal(joinTranscripts(["你好", "世界"]), "你好世界");
});

test("a long take is decoded chunk by chunk while it is pushed, in order", async () => {
	const decoded: number[] = [];
	const t = new ChunkedTranscriber(async (chunk) => {
		decoded.push(chunk.length);
		return `[${decoded.length}]`;
	}, { chunked: true });
	const seconds = 100;
	const probs = probsWithPauses(seconds, [28, 55, 83]);
	const total = Math.floor((seconds * SAMPLE_RATE) / FRAME) * FRAME;
	let pushed = 0;
	for (let at = 0; at < total; at += FRAME * 10) {
		const n = Math.min(FRAME * 10, total - at);
		t.push(new Float32Array(n), probs.slice(at / FRAME, (at + n) / FRAME));
		pushed += n;
	}
	assert.equal(pushed, total);
	await t.idle();
	assert.ok(decoded.length >= 1, "chunks decode before the take ends");
	assert.ok(t.decodedText.startsWith("[1]"));
	const text = await t.finish();
	assert.equal(decoded.reduce((n, x) => n + x, 0), total, "every sample decoded exactly once");
	assert.equal(text, decoded.map((_, i) => `[${i + 1}]`).join(" "));
});

test("without scores (or for models that window long audio) it is one piece", async () => {
	const pieces: number[] = [];
	const t = new ChunkedTranscriber(async (c) => (pieces.push(c.length), "x"), { chunked: false });
	t.push(new Float32Array(SAMPLE_RATE * 90));
	await t.finish();
	assert.deepEqual(pieces, [SAMPLE_RATE * 90]);
});
