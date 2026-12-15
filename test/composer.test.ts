import assert from "node:assert/strict";
import { test } from "node:test";
import { CURSOR_MARKER, Editor, visibleWidth } from "@earendil-works/pi-tui";
import { Composer, type ComposerHost, paintColumns } from "../src/composer.ts";
import type { Action, View } from "../src/rail.ts";
import { ansi, plain, strip } from "./helpers.ts";

const id = (s: string) => s;
/** `undo` is private in pi-tui's typings; Composer.revert uses it the same way. */
const undo = (ed: Editor) => (ed as unknown as { undo(): void }).undo();
const theme = { borderColor: id, selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id } };
const kb = {
	matches: (data: string, binding: string) =>
		(binding === "tui.input.submit" && data === "\r") || (binding === "app.interrupt" && data === "\x1b"),
};

function setup(text = "", view: View = { kind: "idle" }) {
	const tui = { requestRender() {}, terminal: { rows: 40, columns: 100 } };
	const ed = new Editor(tui as never, theme as never);
	const composer = new Composer();
	const acts: Action[] = [];
	const state = { view, ghost: undefined as string | undefined, active: false, holds: undefined as boolean | undefined, agentIdle: true, edits: 0 };
	const host: ComposerHost = {
		view: () => state.view,
		provisional: () => state.ghost,
		painter: () => ansi,
		act: (a) => void acts.push(a),
		holdsSubmit: () => state.holds ?? state.active,
		// Mirrors index.ts: Esc only while the agent is idle; cancels a take, discards an error.
		escape: () => {
			if (!state.agentIdle) return false;
			if (state.active) return void acts.push("cancel"), true;
			if (state.view.kind === "error") return void acts.push("undo"), true;
			return false;
		},
		edited: () => void state.edits++,
	};
	composer.host = host;
	composer.attach(ed, tui, kb as never);
	if (text) ed.setText(text);
	let submitted: string | undefined;
	ed.onSubmit = (t: string) => void (submitted = t);
	return { ed, composer, acts, state, submitted: () => submitted };
}

const views: Record<string, View> = {
	idle: { kind: "idle" },
	recording: { kind: "recording", levels: [3, 4, 2, 0, 1], elapsedMs: 12_000 },
	processing: { kind: "processing", frame: 2, elapsedMs: 1_200 },
	completed: { kind: "completed", audioMs: 12_000, processMs: 800, canUndo: true },
	error: { kind: "error", canRetry: true },
};

test("rail sits at the right end of the top border at every width; the row never overflows", () => {
	for (const width of [32, 40, 64, 80, 100]) {
		for (const [name, view] of Object.entries(views)) {
			const { ed } = setup("Quiero que revises el package.json.", view);
			const top = ed.render(width)[0]!;
			assert.equal(visibleWidth(top), width, `${name} @${width}`);
			assert.ok(strip(top).endsWith(" ─"), `${name} @${width}: keeps the right border segment`);
			assert.ok(strip(top).startsWith("─"), `${name} @${width}: left border shortens, stays`);
		}
	}
	const { ed } = setup("", views.recording);
	assert.match(strip(ed.render(40)[0]!), /^─+ ▮▮▮▯▮ 00:12 │ ■ ✖ ─$/);
	assert.match(strip(setup("", views.idle).ed.render(32)[0]!), /^─+ ○ ─$/);
});

test("provisional text: muted at the cursor, never in the buffer", () => {
	const { ed, state } = setup("Quiero que revises el package.json.", views.recording);
	(ed as unknown as { focused: boolean }).focused = true;
	state.active = true;
	state.ghost = "Y que corras solo el typecheck";
	const rows = ed.render(100);
	assert.ok(strip(rows[1]!).startsWith("Quiero que revises el package.json. Y que corras solo el typecheck"));
	assert.ok(rows[1]!.includes(`\x1b[90mY que corras solo el typecheck\x1b[39m`), "muted");
	assert.ok(rows[1]!.includes(CURSOR_MARKER), "hardware cursor marker survives repainting");
	assert.ok(rows[1]!.indexOf(CURSOR_MARKER) > rows[1]!.indexOf("typecheck"), "cursor after the provisional text");
	assert.equal(ed.getText(), "Quiero que revises el package.json.", "buffer untouched");
	assert.deepEqual(ed.getCursor(), { line: 0, col: 35 });
});

test("provisional text wraps with the composer at 32 columns", () => {
	const { ed, state } = setup("Antes.", views.recording);
	state.active = true;
	state.ghost = "Y que corras solo el typecheck y si algo falla me explicas";
	const rows = ed.render(32).map(strip);
	assert.ok(rows.length >= 4);
	assert.equal(rows.slice(1, -1).join(" ").replace(/\s+/g, " ").trim(), "Antes. Y que corras solo el typecheck y si algo falla me explicas");
	assert.equal(ed.getText(), "Antes.");
});

test("Enter is held while a take is open; it submits again afterwards", () => {
	const { ed, state, submitted } = setup("Hola", views.recording);
	state.active = true;
	ed.handleInput("\r");
	assert.equal(submitted(), undefined);
	assert.equal(ed.getText(), "Hola");
	state.active = false;
	ed.handleInput("\r");
	assert.equal(submitted(), "Hola");
});

test("Esc cancels the take only while the agent is idle", () => {
	const { ed, state, acts } = setup("", views.recording);
	state.active = true;
	state.agentIdle = false;
	ed.handleInput("\x1b");
	assert.deepEqual(acts, [], "a running agent keeps Esc for interrupting");
	state.agentIdle = true;
	ed.handleInput("\x1b");
	assert.deepEqual(acts, ["cancel"]);
});

test("commit is one undo step and lands at the cursor, not at the end", () => {
	const { ed, composer } = setup("Primero. Último.");
	for (let i = 0; i < 7; i++) ed.handleInput("\x1b[D"); // cursor before "Último."
	assert.deepEqual(ed.getCursor(), { line: 0, col: 9 });
	const after = composer.commit("Segundo.");
	assert.equal(after, "Primero. Segundo. Último.");
	undo(ed);
	assert.equal(ed.getText(), "Primero. Último.", "a single undo removes the whole dictation");
});

test("revert only when nothing changed since the commit", () => {
	const { ed, composer, state } = setup("Antes.");
	const after = composer.commit("Dictado.")!;
	assert.equal(composer.revert(after), true);
	assert.equal(ed.getText(), "Antes.");
	const again = composer.commit("Otra vez.")!;
	ed.handleInput("!");
	assert.ok(state.edits > 0, "manual edits are reported");
	assert.equal(composer.revert(again), false);
	assert.equal(ed.getText(), "Antes. Otra vez.!");
	undo(ed); // the editor's own undo still works afterwards
	undo(ed);
	assert.equal(ed.getText(), "Antes.");
});

test("clicks hit the right control; the gap between ■ and ✖ does nothing", () => {
	const { ed, composer, acts } = setup("", views.recording);
	const top = strip(ed.render(64)[0]!);
	const click = (x: number) => ed.handleMouse!({ type: "click", button: "left", x, y: 0, screenX: x, screenY: 0, width: 64, height: 3, shift: false, alt: false, ctrl: false });
	click(top.indexOf("■"));
	click(top.indexOf("✖"));
	click(top.indexOf("■") + 1);
	click(top.length - 1); // the trailing "─" belongs to the last control
	click(top.indexOf("│"));
	assert.deepEqual(acts, ["stop", "cancel", "cancel"]);
	assert.ok(composer.controlHits.length === 2);
	const idle = setup("", views.idle);
	const t2 = strip(idle.ed.render(40)[0]!);
	idle.ed.handleMouse!({ type: "click", button: "left", x: t2.indexOf("○") - 1, y: 0, screenX: 0, screenY: 0, width: 40, height: 3, shift: false, alt: false, ctrl: false });
	assert.deepEqual(idle.acts, ["start"], "the space before ○ widens its target");
});

test("paintColumns restyles a range, keeps other escapes in place", () => {
	const row = `ab\x1b[1mcd\x1b[22mef${CURSOR_MARKER}g`;
	const out = paintColumns(row, 1, 5, "\x1b[90m", "\x1b[39m");
	assert.equal(strip(out), "abcdefg");
	assert.equal(out, `a\x1b[90mbcde\x1b[39m\x1b[1m\x1b[22mf${CURSOR_MARKER}g`);
});

test("idle draws only ○: no hints, no labels", () => {
	const { ed } = setup();
	const top = strip(ed.render(100)[0]!);
	assert.equal(top.replace(/─/g, "").trim(), "○");
	void plain;
});

test("a failed take keeps its provisional text and still holds Enter", () => {
	const { ed, state, submitted } = setup("Quiero que revises el package.json.", { kind: "error", canRetry: true });
	state.ghost = "Y que corras solo el typecheck";
	state.holds = true;
	assert.ok(strip(ed.render(80)[1]!).includes("package.json. Y que corras solo el typecheck"));
	ed.handleInput("\r");
	assert.equal(submitted(), undefined);
});

test("Esc in an error discards it (a keyboard way out), only while the agent is idle", () => {
	const { ed, state, acts } = setup("", { kind: "error", canRetry: true });
	state.agentIdle = false;
	ed.handleInput("\x1b");
	assert.deepEqual(acts, []);
	state.agentIdle = true;
	ed.handleInput("\x1b");
	assert.deepEqual(acts, ["undo"]);
});

test("no rail when dictation cannot work here: the plain border, nothing clickable", () => {
	const { ed, composer } = setup("Hola");
	composer.host = { ...composer.host!, view: () => undefined };
	const top = ed.render(40)[0]!;
	assert.equal(strip(top), "─".repeat(40));
	assert.equal(composer.controlHits.length, 0);
});
