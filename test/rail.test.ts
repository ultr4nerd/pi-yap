import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatAudio, formatClock, formatElapsed, renderRail, scannerCells, type View } from "../src/rail.ts";
import { ansi, plain, strip, tagged } from "./helpers.ts";

const views: Record<string, View> = {
	idle: { kind: "idle" },
	listening: { kind: "recording", levels: [0, 0, 0, 0, 0], elapsedMs: 2_000 },
	recording: { kind: "recording", levels: [3, 4, 2, 0, 1], elapsedMs: 12_400 },
	processing: { kind: "processing", frame: 3, elapsedMs: 1_200 },
	completed: { kind: "completed", audioMs: 12_000, processMs: 800, canUndo: true },
	error: { kind: "error", canRetry: true },
};

test("exact composition of every state (handoff §2)", () => {
	const r = (v: View) => renderRail(v, plain, 100)!.text;
	assert.equal(r(views.idle!), "○");
	assert.equal(r(views.listening!), "▯▯▯▯▯ 00:02 │ ■ ✖");
	assert.equal(r(views.recording!), "▮▮▮▯▮ 00:12 │ ■ ✖");
	assert.equal(r(views.processing!), "▯▯▮▮▯  1.2s │ ✖");
	assert.equal(r(views.completed!), "✓ 12s → 0.8s │ undo ○");
	assert.equal(r(views.error!), "▯▯▮▯▯ ! │ retry undo");
});

test("color roles (handoff palette)", () => {
	const r = (v: View) => renderRail(v, tagged, 1000)!.text; // tags inflate widths
	assert.equal(r(views.idle!), "<rose>○</rose>");
	assert.equal(
		r(views.recording!),
		"<l3>▮</l3><l4>▮</l4><l2>▮</l2><dim>▯</dim><l1>▮</l1> <fg>00:12</fg> <dim>│</dim> <rose>■</rose> <fg>✖</fg>",
	);
	assert.equal(r(views.processing!), "<dim>▯</dim><dim>▯</dim><l2>▮</l2><rose>▮</rose><dim>▯</dim> <fg> 1.2s</fg> <dim>│</dim> <fg>✖</fg>");
	assert.equal(r(views.completed!), "<mint>✓</mint> <muted>12s →</muted> <mint>0.8s</mint> <dim>│</dim> <fg>undo</fg> <rose>○</rose>");
	assert.equal(r(views.error!), "<dim>▯</dim><dim>▯</dim><rose>▮</rose><dim>▯</dim><dim>▯</dim> <rose>!</rose> <dim>│</dim> <fg>retry</fg> <fg>undo</fg>");
});

test("error without recoverable audio offers no retry", () => {
	assert.equal(renderRail({ kind: "error", canRetry: false }, plain, 100)!.text, "▯▯▮▯▯ ! │ undo");
});

test("completed without a safe undo keeps only ○", () => {
	assert.equal(renderRail({ ...views.completed!, canUndo: false } as View, plain, 100)!.text, "✓ 12s → 0.8s │ ○");
});

test("scanner C walks 0→4→0 with a trail", () => {
	const s = (f: number) => scannerCells(f).map((c) => (c === "head" ? "H" : c === "trail" ? "t" : ".")).join("");
	assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(s), ["Ht...", "tH...", ".tH..", "..tH.", "...tH", "...Ht", "..Ht.", ".Ht..", "Ht..."]);
});

test("widths use terminal cells, not String.length (ANSI excluded)", () => {
	for (const v of Object.values(views)) {
		const rail = renderRail(v, ansi, 100)!;
		assert.equal(rail.width, visibleWidth(rail.text));
		assert.equal(rail.width, visibleWidth(strip(rail.text)));
	}
});

test("timer slot is stable: controls do not move while counting", () => {
	const at = (ms: number) => renderRail({ kind: "processing", frame: 0, elapsedMs: ms }, plain, 100)!.hits[0]!.from;
	assert.equal(at(300), at(9_900));
	const rec = (ms: number) => renderRail({ kind: "recording", levels: [], elapsedMs: ms }, plain, 100)!.hits.map((h) => h.from);
	assert.deepEqual(rec(1_000), rec(599_000));
});

test("long durations grow instead of wrapping", () => {
	assert.equal(formatClock(59 * 60_000 + 59_000), "59:59");
	assert.equal(formatClock(100 * 60_000), "100:00");
	assert.equal(formatElapsed(1_234), "1.2s");
	assert.equal(formatElapsed(125_000), "2m 05s");
	assert.equal(formatAudio(65_000), "1m 05s");
	assert.equal(renderRail({ kind: "recording", levels: [], elapsedMs: 100 * 60_000 }, plain, 100)!.text, "▯▯▯▯▯ 100:00 │ ■ ✖");
});

test("narrow: completed drops metadata first, actions never truncated", () => {
	assert.equal(renderRail(views.completed!, plain, 21)!.text, "✓ 12s → 0.8s │ undo ○");
	assert.equal(renderRail(views.completed!, plain, 20)!.text, "✓ │ undo ○");
	assert.equal(renderRail(views.completed!, plain, 9)!.text, "undo ○");
	assert.equal(renderRail(views.error!, plain, 19)!.text, "! │ retry undo");
	assert.equal(renderRail(views.error!, plain, 10)!.text, "retry undo");
	assert.equal(renderRail(views.error!, plain, 9), undefined); // never "retry und"
	for (let w = 1; w <= 40; w++) {
		for (const v of Object.values(views)) {
			const rail = renderRail(v, plain, w);
			if (!rail) continue;
			assert.ok(rail.width <= w);
			const words = rail.text.split(" ");
			for (const action of ["undo", "retry"]) if (rail.text.includes(action[0]! + action[1]!)) assert.ok(words.includes(action), `${w}: ${rail.text}`);
		}
	}
});

test("hit areas: widened into spaces, never overlapping (■ never cancels)", () => {
	for (const v of Object.values(views)) {
		const rail = renderRail(v, plain, 100)!;
		const cells = new Map<number, string>();
		for (const h of rail.hits) {
			for (let x = h.from; x < h.to; x++) {
				assert.ok(!cells.has(x), `${v.kind}: column ${x} claimed by ${cells.get(x)} and ${h.action}`);
				cells.set(x, h.action);
			}
		}
	}
	const rec = renderRail(views.recording!, plain, 100)!;
	const glyphAt = (a: string) => rec.text.indexOf(a === "stop" ? "■" : "✖");
	for (const h of rec.hits) assert.ok(glyphAt(h.action) >= h.from && glyphAt(h.action) < h.to);
	const stop = rec.hits.find((h) => h.action === "stop")!;
	const cancel = rec.hits.find((h) => h.action === "cancel")!;
	assert.equal(stop.to, glyphAt("stop") + 1, "space between ■ and ✖ belongs to neither");
	assert.equal(cancel.from, glyphAt("cancel"));
	assert.equal(cancel.to, rec.width + 2, "last control takes the trailing ' ─'");
	const idle = renderRail(views.idle!, plain, 100)!;
	assert.deepEqual(idle.hits, [{ action: "start", from: -1, to: 3 }]);
});

const setupViews: Record<string, View> = {
	setup: { kind: "setup" },
	downloading: { kind: "downloading", progress: 0.76, frame: 0 },
	unsized: { kind: "downloading", progress: undefined, frame: 2 },
	preparing: { kind: "preparing", frame: 2, cancellable: true },
	done: { kind: "setup-done", downloaded: true },
	doneNoDownload: { kind: "setup-done", downloaded: false },
	setupError: { kind: "setup-error", canRetry: true },
};

test("setup states: exact composition (addendum §2)", () => {
	const r = (v: View) => renderRail(v, plain, 100)!.text;
	assert.equal(r(setupViews.setup!), "○ setup");
	assert.equal(r(setupViews.downloading!), "↓ ▮▮▮▯▯  76% │ ✖");
	assert.equal(r(setupViews.unsized!), "↓ ▯▮▮▯▯ │ ✖");
	assert.equal(r(setupViews.preparing!), "↓ ▯▮▮▯▯ │ ✖");
	assert.equal(r(setupViews.done!), "✓ ▮▮▮▮▮ 100% │ ○");
	assert.equal(r(setupViews.doneNoDownload!), "✓ │ ○");
	assert.equal(r(setupViews.setupError!), "▯▯▮▯▯ ! │ retry setup");
});

test("setup colors: amber for preparation, mint for done, rose ○ to dictate", () => {
	const r = (v: View) => renderRail(v, tagged, 1000)!.text;
	assert.equal(r(setupViews.setup!), "<amber>○</amber> <fg>setup</fg>");
	assert.equal(r(setupViews.downloading!), "<amber>↓</amber> <amber>▮▮▮</amber><dim>▯▯</dim> <fg> 76%</fg> <dim>│</dim> <fg>✖</fg>");
	assert.equal(r(setupViews.preparing!), "<amber>↓</amber> <dim>▯</dim><trail>▮</trail><amber>▮</amber><dim>▯</dim><dim>▯</dim> <dim>│</dim> <fg>✖</fg>");
	assert.equal(r(setupViews.done!), "<mint>✓</mint> <mint>▮▮▮▮▮</mint><dim></dim> <mint>100%</mint> <dim>│</dim> <rose>○</rose>");
	assert.equal(r(setupViews.setupError!), "<dim>▯</dim><dim>▯</dim><amber>▮</amber><dim>▯</dim><dim>▯</dim> <amber>!</amber> <dim>│</dim> <fg>retry</fg> <fg>setup</fg>");
	for (const v of Object.values(setupViews)) assert.ok(!renderRail(v, tagged, 1000)!.text.includes("undo"), "no undo in setup");
});

test("progress is real: never 100% before completion, stable slot", () => {
	const pct = (p: number) => renderRail({ kind: "downloading", progress: p, frame: 0 }, plain, 100)!.text;
	assert.equal(pct(0), "↓ ▯▯▯▯▯   0% │ ✖");
	assert.equal(pct(0.999), "↓ ▮▮▮▮▯  99% │ ✖");
	const at = (p: number) => renderRail({ kind: "downloading", progress: p, frame: 0 }, plain, 100)!.hits[0]!.from;
	assert.equal(at(0.05), at(0.95));
});

test("setup: one control spans ○ and its label", () => {
	const rail = renderRail(setupViews.setup!, plain, 100)!;
	assert.deepEqual(rail.hits, [{ action: "setup", from: -1, to: rail.width + 2 }]);
});

test("setup states fit 32/40-column phones without cutting a control", () => {
	for (const v of Object.values(setupViews)) {
		for (const cols of [32, 40]) {
			const rail = renderRail(v, plain, cols - 4)!; // composer keeps "─ " … " ─"
			assert.ok(rail, `${v.kind} @${cols}`);
			assert.equal(rail.text, renderRail(v, plain, 100)!.text, `${v.kind} @${cols}: full composition`);
		}
	}
});
