import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { Painter } from "../src/rail.ts";

/** Tags each role so tests can check colors, e.g. "<rose>○</rose>". */
export const tagged: Painter = {
	rose: (s) => `<rose>${s}</rose>`,
	level: (n, s) => `<l${n}>${s}</l${n}>`,
	mint: (s) => `<mint>${s}</mint>`,
	amber: (s) => `<amber>${s}</amber>`,
	amberTrail: (s) => `<trail>${s}</trail>`,
	fg: (s) => `<fg>${s}</fg>`,
	muted: (s) => `<muted>${s}</muted>`,
	dim: (s) => `<dim>${s}</dim>`,
};
/** Plain text, zero-width styling (widths stay exact). */
export const plain: Painter = { rose: (s) => s, level: (_n, s) => s, mint: (s) => s, amber: (s) => s, amberTrail: (s) => s, fg: (s) => s, muted: (s) => s, dim: (s) => s };
/** ANSI styling, like a real theme. */
export const ansi: Painter = {
	rose: (s) => `\x1b[31m${s}\x1b[39m`,
	level: (n, s) => `\x1b[3${n}m${s}\x1b[39m`,
	mint: (s) => `\x1b[32m${s}\x1b[39m`,
	amber: (s) => `\x1b[33m${s}\x1b[39m`,
	amberTrail: (s) => `\x1b[93m${s}\x1b[39m`,
	fg: (s) => `\x1b[37m${s}\x1b[39m`,
	muted: (s) => `\x1b[90m${s}\x1b[39m`,
	dim: (s) => `\x1b[2m${s}\x1b[22m`,
};
export const strip = (s: string) => stripTerminalSequences(s);
