/**
 * The dictation rail: the status drawn at the right end of the composer's top border.
 *
 *   Idle        ○
 *   Recording   ▮▮▮▯▮ 00:12 │ ■ ✖        (listening = the same, all blocks empty)
 *   Processing  ▯▮▮▯▯  1.2s │ ✖
 *   Completed   ✓ 12s → 0.8s │ undo ○
 *   Error       ▯▯▮▯▯ ! │ retry undo
 *
 * Setup (amber; preparation, not an error):
 *   Setup required   ○ setup
 *   Downloading      ↓ ▮▮▮▯▯ 76% │ ✖      (no known size: amber scanner, no %)
 *   Preparing        ↓ ▯▮▮▯▯ │ ✖          (verify / load: amber scanner)
 *   Setup completed  ✓ ▮▮▮▮▮ 100% │ ○     (✓ │ ○ when nothing was downloaded)
 *   Setup error      ▯▯▮▯▯ ! │ retry setup
 *
 * Pure: takes a view and a painter, returns the styled text, its width in terminal
 * cells and the clickable ranges. Widths come from the renderer's `visibleWidth`
 * (ANSI excluded), never from String.length.
 */
import { visibleWidth } from "@earendil-works/pi-tui";

export type Action = "start" | "stop" | "cancel" | "undo" | "retry" | "setup";

export type View =
	| { kind: "idle" }
	/** `levels`: the last N amplitude samples, 0 = silence … 4 = loud; oldest first. */
	| { kind: "recording"; levels: readonly number[]; elapsedMs: number }
	| { kind: "processing"; frame: number; elapsedMs: number }
	| { kind: "completed"; audioMs: number; processMs: number; canUndo: boolean }
	| { kind: "error"; canRetry: boolean }
	| { kind: "setup" }
	/** `progress` 0..1 when the size is known; undefined shows the scanner instead of a fake %. */
	| { kind: "downloading"; progress: number | undefined; frame: number }
	| { kind: "preparing"; frame: number; cancellable: boolean }
	| { kind: "setup-done"; downloaded: boolean }
	| { kind: "setup-error"; canRetry: boolean };

/** Color roles of the approved palette, resolved from the active theme. */
export interface Painter {
	rose(s: string): string;
	/** Signal levels 1..4 (rose low, mid, high, rose). */
	level(n: 1 | 2 | 3 | 4, s: string): string;
	mint(s: string): string;
	/** Setup, download and initialization only. */
	amber(s: string): string;
	/** The amber scanner's trail. */
	amberTrail(s: string): string;
	fg(s: string): string;
	muted(s: string): string;
	dim(s: string): string;
}

interface Token {
	text: string;
	width: number;
	action?: Action;
}

export interface Hit {
	action: Action;
	/** Columns relative to the rail's first cell; -1 is the space before it. `to` is exclusive. */
	from: number;
	to: number;
}

export interface Rail {
	text: string;
	width: number;
	hits: Hit[];
}

export const BLOCKS = 5;
const EMPTY = "▯";
const FULL = "▮";
/** Processing scanner: the head walks 0→4→0, the previous cell keeps a trail. */
const SCAN_PATH = [0, 1, 2, 3, 4, 3, 2, 1];
export const SCAN_STEP_MS = 125;

export function scannerCells(frame: number): ("head" | "trail" | "empty")[] {
	const head = SCAN_PATH[frame % SCAN_PATH.length]!;
	const trail = SCAN_PATH[(frame + SCAN_PATH.length - 1) % SCAN_PATH.length]!;
	return Array.from({ length: BLOCKS }, (_, i) => (i === head ? "head" : i === trail ? "trail" : "empty"));
}

/** MM:SS while capturing; grows past 99:59 instead of wrapping. */
export function formatClock(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Elapsed processing time: 0.8s · 12.4s · 2m 05s. */
export function formatElapsed(ms: number): string {
	const s = Math.max(0, ms) / 1000;
	if (s < 100) return `${s.toFixed(1)}s`;
	return `${Math.floor(s / 60)}m ${String(Math.floor(s % 60)).padStart(2, "0")}s`;
}

/** Audio length after a take: 0.6s · 12s · 1m 05s. */
export function formatAudio(ms: number): string {
	const s = Math.max(0, ms) / 1000;
	if (s < 1) return `${s.toFixed(1)}s`;
	if (s < 60) return `${Math.round(s)}s`;
	return `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

/** Processing time after a take: 0.8s · 12s. */
export function formatProcess(ms: number): string {
	const s = Math.max(0, ms) / 1000;
	return s < 10 ? `${s.toFixed(1)}s` : formatAudio(ms);
}

/** Every timer slot is at least 5 cells, right-aligned, so the controls never shift. */
const slot = (s: string) => s.padStart(5);

function meter(levels: readonly number[], p: Painter): string {
	const cells = Array.from({ length: BLOCKS }, (_, i) => levels[levels.length - BLOCKS + i] ?? 0);
	return cells.map((l) => (l <= 0 ? p.dim(EMPTY) : p.level(Math.min(4, Math.round(l)) as 1 | 2 | 3 | 4, FULL))).join("");
}

function scanner(frame: number, p: Painter): string {
	return scannerCells(frame)
		.map((c) => (c === "head" ? p.rose(FULL) : c === "trail" ? p.level(2, FULL) : p.dim(EMPTY)))
		.join("");
}

/** Failed signal: frozen, centre block lit (rose for dictation, amber for setup). */
function failedSignal(p: Painter, lit: (s: string) => string = p.rose): string {
	return Array.from({ length: BLOCKS }, (_, i) => (i === 2 ? lit(FULL) : p.dim(EMPTY))).join("");
}

function amberScanner(frame: number, p: Painter): string {
	return scannerCells(frame)
		.map((c) => (c === "head" ? p.amber(FULL) : c === "trail" ? p.amberTrail(FULL) : p.dim(EMPTY)))
		.join("");
}

/** Real progress over five blocks: completed amber, pending dim. */
function progressBar(progress: number, fill: (s: string) => string, p: Painter): string {
	const done = Math.max(0, Math.min(BLOCKS, Math.floor(progress * BLOCKS)));
	return fill(FULL.repeat(done)) + p.dim(EMPTY.repeat(BLOCKS - done));
}

/** 0–99% while transferring (100% only once complete), in a stable 3-cell slot. */
export function formatPercent(progress: number): string {
	return `${Math.min(99, Math.floor(progress * 100))}%`.padStart(3);
}

const tok = (text: string, action?: Action): Token => ({ text, width: visibleWidth(text), action });

/** Compositions for a view, richest first. Every one keeps all of the view's actions. */
function variants(view: View, p: Painter): Token[][] {
	const sep = tok(p.dim("│"));
	switch (view.kind) {
		case "idle":
			return [[tok(p.rose("○"), "start")]];
		case "recording": {
			const actions = [sep, tok(p.rose("■"), "stop"), tok(p.fg("✖"), "cancel")];
			return [
				[tok(meter(view.levels, p)), tok(p.fg(slot(formatClock(view.elapsedMs)))), ...actions],
				[tok(meter(view.levels, p)), tok(p.fg(formatClock(view.elapsedMs))), ...actions],
				[tok(p.fg(formatClock(view.elapsedMs))), ...actions],
				actions.slice(1),
			];
		}
		case "processing": {
			const actions = [sep, tok(p.fg("✖"), "cancel")];
			return [
				[tok(scanner(view.frame, p)), tok(p.fg(slot(formatElapsed(view.elapsedMs)))), ...actions],
				[tok(scanner(view.frame, p)), tok(p.fg(formatElapsed(view.elapsedMs))), ...actions],
				[tok(scanner(view.frame, p)), ...actions],
				actions.slice(1),
			];
		}
		case "completed": {
			const actions = [...(view.canUndo ? [tok(p.fg("undo"), "undo" as const)] : []), tok(p.rose("○"), "start" as const)];
			const ok = tok(p.mint("✓"));
			return [
				[ok, tok(p.muted(`${formatAudio(view.audioMs)} →`)), tok(p.mint(formatProcess(view.processMs))), sep, ...actions],
				[ok, sep, ...actions],
				actions,
			];
		}
		case "error": {
			const actions = [...(view.canRetry ? [tok(p.fg("retry"), "retry" as const)] : []), tok(p.fg("undo"), "undo" as const)];
			return [[tok(failedSignal(p)), tok(p.rose("!")), sep, ...actions], [tok(p.rose("!")), sep, ...actions], actions];
		}
		case "setup":
			// One control: the circle and its label start setup together.
			return [[tok(`${p.amber("○")} ${p.fg("setup")}`, "setup")]];
		case "downloading": {
			const actions = [sep, tok(p.fg("✖"), "cancel")];
			const arrow = tok(p.amber("↓"));
			if (view.progress === undefined) return [[arrow, tok(amberScanner(view.frame, p)), ...actions], [arrow, ...actions], actions.slice(1)];
			const pct = tok(p.fg(formatPercent(view.progress)));
			return [[arrow, tok(progressBar(view.progress, p.amber, p)), pct, ...actions], [arrow, pct, ...actions], actions.slice(1)];
		}
		case "preparing": {
			const actions = view.cancellable ? [sep, tok(p.fg("✖"), "cancel" as const)] : [];
			const arrow = tok(p.amber("↓"));
			return [[arrow, tok(amberScanner(view.frame, p)), ...actions], [arrow, ...actions]];
		}
		case "setup-done": {
			const actions = [sep, tok(p.rose("○"), "start" as const)];
			const ok = tok(p.mint("✓"));
			if (!view.downloaded) return [[ok, ...actions], actions.slice(1)];
			return [[ok, tok(progressBar(1, p.mint, p)), tok(p.mint("100%")), ...actions], [ok, ...actions], actions.slice(1)];
		}
		case "setup-error": {
			const actions = [...(view.canRetry ? [tok(p.fg("retry"), "retry" as const)] : []), tok(p.fg("setup"), "setup" as const)];
			return [[tok(failedSignal(p, p.amber)), tok(p.amber("!")), sep, ...actions], [tok(p.amber("!")), sep, ...actions], actions];
		}
	}
}

function layout(tokens: Token[]): Rail {
	let x = 0;
	const starts: number[] = [];
	for (const [i, t] of tokens.entries()) {
		starts.push(x);
		x += t.width + (i < tokens.length - 1 ? 1 : 0);
	}
	const width = x;
	const hits: Hit[] = [];
	tokens.forEach((t, i) => {
		if (!t.action) return;
		const prev = tokens[i - 1];
		const next = tokens[i + 1];
		// Widen into adjacent spaces, but never into a space shared with another action:
		// touching ■ must not cancel. The last control also takes the trailing " ─".
		const from = starts[i]! - (prev?.action ? 0 : 1);
		const to = starts[i]! + t.width + (next ? (next.action ? 0 : 1) : 2);
		hits.push({ action: t.action, from, to });
	});
	return { text: tokens.map((t) => t.text).join(" "), width, hits };
}

/**
 * The richest composition that fits `maxWidth` cells; undefined when not even the
 * bare controls fit (the composer then draws its plain border).
 */
export function renderRail(view: View, p: Painter, maxWidth: number): Rail | undefined {
	for (const tokens of variants(view, p)) {
		const rail = layout(tokens);
		if (rail.width <= maxWidth) return rail;
	}
	return undefined;
}
