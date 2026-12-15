import assert from "node:assert/strict";
import { test } from "node:test";
import { installComposer, wrapFactory } from "../src/index.ts";

test("the active editor is wrapped once; editors set later are wrapped too; /reload does not stack", () => {
	let current: ((...a: unknown[]) => unknown) | undefined;
	let sets = 0;
	const ui = {
		getEditorComponent: () => current,
		setEditorComponent: (f: typeof current) => {
			sets++;
			current = f;
		},
	} as never;
	const qol = () => ({ name: "qol" });
	(ui as { setEditorComponent(f: unknown): void }).setEditorComponent(qol);
	installComposer(ui);
	const once = current!;
	installComposer(ui); // a /reload
	assert.notEqual(current, qol);
	// Unwrapping goes back to the same inner factory: no wrapper around a wrapper.
	const inner = (f: unknown) => (f as Record<symbol, unknown>)[Symbol.for("pi-yap.inner-factory")];
	assert.equal(inner(current), qol);
	assert.equal(inner(once), qol);
	const later = () => ({ name: "later" });
	(ui as { setEditorComponent(f: unknown): void }).setEditorComponent(later);
	assert.equal(inner(current), later, "an editor installed afterwards is wrapped");
	assert.ok(sets >= 3);
	assert.equal(inner(wrapFactory(wrapFactory(qol as never))), qol);
});
