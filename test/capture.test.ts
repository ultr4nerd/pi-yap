import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseMicrophone } from "../src/capture.ts";

const builtIn = { id: "coreaudio:BuiltInMicrophoneDevice", name: "MacBook Pro Microphone", isDefault: true, isMonitor: false };
const iphone = { id: "coreaudio:11DE6B35-4C54", name: "iPhone de Mau Microphone", isDefault: false, isMonitor: false };
const monitor = { id: "pulse:alsa_output.monitor", name: "Monitor of Built-in Audio", isDefault: false, isMonitor: true };

test("a laptop with its lid open: the default microphone", () => {
	assert.deepEqual(chooseMicrophone([builtIn, iphone], false, "granted"), { ok: true });
});

test("lid closed with only the built-in microphone (anton): unavailable, with the reason", () => {
	const m = chooseMicrophone([builtIn], true, "granted");
	assert.equal(m.ok, false);
	assert.match(!m.ok ? m.reason : "", /lid is closed/);
});

test("lid closed but another microphone exists: that one is used", () => {
	assert.deepEqual(chooseMicrophone([builtIn, iphone], true, "granted"), { ok: true, device: iphone.id, name: iphone.name });
});

test("a server without input devices (happybox), or only monitors: unavailable", () => {
	assert.equal(chooseMicrophone([], false, "unknown").ok, false);
	assert.equal(chooseMicrophone([monitor], false, "unknown").ok, false);
});

test("access denied: unavailable, saying where to allow it", () => {
	const m = chooseMicrophone([builtIn], false, "denied");
	assert.equal(m.ok, false);
	assert.match(!m.ok ? m.reason : "", /denied/);
});
