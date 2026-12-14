import assert from "node:assert/strict";
import { test } from "node:test";
import { fitInsertion } from "../src/join.ts";

test("respects the text around the cursor", () => {
	assert.equal(fitInsertion("", "", "Hola."), "Hola.");
	assert.equal(fitInsertion("Quiero que revises el package.json.", "", "Y que corras el typecheck."), " Y que corras el typecheck.");
	assert.equal(fitInsertion("revisa (", ")", "el index"), "el index");
	assert.equal(fitInsertion("primero ", "", "luego"), "luego");
	assert.equal(fitInsertion("A", "B", "medio"), " medio ");
	assert.equal(fitInsertion("antes", ", después", "medio"), " medio");
	assert.equal(fitInsertion("hola", "", "  \n "), "");
	assert.equal(fitInsertion("hola", "", "uno\ndos"), " uno dos");
});
