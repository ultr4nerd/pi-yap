import assert from "node:assert/strict";
import { test } from "node:test";
import { SignalMeter } from "../src/meter.ts";

const RATE = 16000;
const tone = (ms: number, amp: number) => Float32Array.from({ length: (RATE * ms) / 1000 }, (_, i) => amp * Math.sin((2 * Math.PI * 220 * i) / RATE));
const noise = (ms: number, amp: number) => Float32Array.from({ length: (RATE * ms) / 1000 }, () => amp * (Math.random() * 2 - 1));

test("silence and room noise stay empty", () => {
	const m = new SignalMeter({ sampleRate: RATE });
	m.push(new Float32Array(RATE));
	assert.deepEqual(m.history, [0, 0, 0, 0, 0]);
	m.push(noise(2000, 0.002));
	assert.deepEqual(m.history, [0, 0, 0, 0, 0]);
	assert.equal(m.peak, 0);
});

test("speech lights blocks by amplitude, one sample per ~100 ms", () => {
	const m = new SignalMeter({ sampleRate: RATE });
	m.push(noise(1000, 0.002)); // learn the floor
	m.push(tone(100, 0.02));
	m.push(tone(100, 0.3));
	assert.ok(m.history[3]! >= 1 && m.history[4]! >= 3, String(m.history));
	assert.ok(m.history[4]! > m.history[3]!);
});

test("silence drains the history gradually from the left", () => {
	const m = new SignalMeter({ sampleRate: RATE });
	m.push(noise(1000, 0.002));
	m.push(tone(500, 0.3));
	assert.ok(m.history.every((l) => l > 0));
	m.push(noise(200, 0.002));
	assert.ok(m.history[0]! > 0 && m.history[4]! < 4);
	m.push(noise(1000, 0.002));
	assert.deepEqual(m.history, [0, 0, 0, 0, 0]);
});

test("no fake activity: a meter that got no audio shows nothing", () => {
	assert.deepEqual(new SignalMeter({ sampleRate: RATE }).history, [0, 0, 0, 0, 0]);
});
