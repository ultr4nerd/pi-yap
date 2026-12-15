/**
 * Renders the README image: the composer's top border in each state, from the real pi-tui
 * Editor wrapped by pi-yap's Composer and a real pi theme (mock data).
 *
 *   node scripts/screenshot.ts > docs/screenshot.svg
 *   rsvg-convert -z 2 docs/screenshot.svg -o docs/screenshot.png
 *
 * Same drawing as pi-quota-footer's screenshot: blocks become rounded cells.
 */
import { fileURLToPath } from "node:url";
import { Editor } from "@earendil-works/pi-tui";
// Internal pi module, used only by this dev script to get a real theme.
import { loadThemeFromPath } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { painterFor } from "../src/colors.ts";
import { Composer } from "../src/composer.ts";
import type { View } from "../src/rail.ts";

const themeFile = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent").replace(/index\.js$/, "modes/interactive/theme/dark.json"));
const theme = loadThemeFromPath(themeFile, "truecolor");
const painter = painterFor(theme);
const COLS = 76;

function composer(view: View, text: string, ghost?: string): string[] {
	const tui = { requestRender() {}, terminal: { rows: 40, columns: COLS } };
	const id = (s: string) => s;
	const ed = new Editor(tui as never, { borderColor: (s: string) => theme.fg("border", s), selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id } } as never);
	const c = new Composer();
	c.host = { view: () => view, provisional: () => ghost, painter: () => painter, act() {}, holdsSubmit: () => false, escape: () => false, edited() {} };
	c.attach(ed, tui, { matches: () => false } as never);
	ed.setText(text);
	return ed.render(COLS).map((l) => l.replace(/\x1b_[^\x07]*\x07/g, ""));
}

const BASE = "Quiero que revises el package.json.";
const states: [string, View, string, string?][] = [
	["idle", { kind: "idle" }, BASE],
	["listening", { kind: "recording", levels: [0, 0, 0, 0, 0], elapsedMs: 2_000 }, BASE],
	["recording · live text", { kind: "recording", levels: [2, 4, 3, 0, 1], elapsedMs: 12_000 }, BASE, "Y que corras solo el typecheck"],
	["processing", { kind: "processing", frame: 2, elapsedMs: 1_200 }, BASE, "Y que corras solo el typecheck"],
	["completed", { kind: "completed", audioMs: 12_000, processMs: 800, canUndo: true }, `${BASE} Y que corras solo el typecheck.`],
	["error", { kind: "error", canRetry: true }, BASE, "Y que corras solo el typecheck"],
	["setup", { kind: "setup" }, ""],
	["downloading", { kind: "downloading", progress: 0.76, frame: 0 }, ""],
	["preparing", { kind: "preparing", frame: 2, cancellable: true }, ""],
	["setup completed", { kind: "setup-done", downloaded: true }, ""],
	["setup error", { kind: "setup-error", canRetry: true }, ""],
];

// ---------- ANSI → SVG ----------

const FONT = 13.5;
const CW = FONT * 0.6;
const MONO = "'Geist Mono', 'JetBrains Mono', 'SF Mono', Menlo, monospace";
const DEFAULT_FG = "#dfe1e6";

interface Run {
	col: number;
	text: string;
	fg: string;
	dim: boolean;
}

function parse(line: string): Run[] {
	const runs: Run[] = [];
	let fg = DEFAULT_FG;
	let dim = false;
	let col = 0;
	let buf = "";
	let start = 0;
	const flush = () => {
		if (buf) runs.push({ col: start, text: buf, fg, dim });
		buf = "";
		start = col;
	};
	for (let i = 0; i < line.length; ) {
		if (line[i] === "\x1b" && line[i + 1] === "[") {
			const end = line.indexOf("m", i);
			const codes = line.slice(i + 2, end).split(";").map(Number);
			flush();
			for (let k = 0; k < codes.length; k++) {
				const c = codes[k];
				if (c === 0) [fg, dim] = [DEFAULT_FG, false];
				else if (c === 2) dim = true;
				else if (c === 22) dim = false;
				else if (c === 39) fg = DEFAULT_FG;
				else if (c === 38 && codes[k + 1] === 2) {
					fg = `rgb(${codes[k + 2]},${codes[k + 3]},${codes[k + 4]})`;
					k += 4;
				}
			}
			i = end + 1;
			continue;
		}
		const ch = String.fromCodePoint(line.codePointAt(i)!);
		buf += ch;
		col++;
		i += ch.length;
	}
	flush();
	return runs;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function drawLine(line: string, x: number, y: number): string {
	let out = "";
	for (const r of parse(line)) {
		const op = r.dim ? ' opacity="0.6"' : "";
		let seg = "";
		let segCol = r.col;
		const flushSeg = (col: number) => {
			if (seg.trim()) out += `<text x="${(x + segCol * CW).toFixed(1)}" y="${y}" fill="${r.fg}"${op} xml:space="preserve">${esc(seg)}</text>`;
			seg = "";
			segCol = col;
		};
		[...r.text].forEach((ch, j) => {
			const col = r.col + j;
			const cx = x + col * CW;
			if (ch === "▮" || ch === "▯" || ch === "─") {
				flushSeg(col + 1);
				if (ch === "▮") out += `<rect x="${(cx + 1.4).toFixed(1)}" y="${y - 10.5}" width="${(CW - 2.8).toFixed(1)}" height="12" rx="1.6" fill="${r.fg}"${op}/>`;
				else if (ch === "▯") out += `<rect x="${(cx + 1.9).toFixed(1)}" y="${y - 10}" width="${(CW - 3.8).toFixed(1)}" height="11" rx="1.4" fill="none" stroke="${r.fg}" stroke-width="1"${op}/>`;
				else out += `<rect x="${cx.toFixed(1)}" y="${y - 4.5}" width="${(CW + 0.2).toFixed(1)}" height="1" fill="${r.fg}" opacity="0.5"/>`;
				return;
			}
			if (!seg) segCol = col;
			seg += ch;
		});
		flushSeg(0);
	}
	return out;
}

const LH = 22;
const PAD_X = 22;
const PAD_Y = 20;
const BG = "#101218";

const lines: string[] = [];
for (const [name, view, text, ghost] of states) {
	const rows = composer(view, text, ghost);
	lines.push(theme.fg("dim", name));
	lines.push(rows[0]!); // top border with the rail
	if (text || ghost) lines.push(rows[1]!);
	lines.push("");
}
lines.pop();

const width = Math.round(PAD_X * 2 + COLS * CW);
const height = PAD_Y * 2 + lines.length * LH;
let body = "";
lines.forEach((l, i) => (body += drawLine(l, PAD_X, PAD_Y + i * LH + 15)));

process.stdout.write(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<rect width="${width}" height="${height}" rx="8" fill="${BG}"/>
<g font-family="${MONO}" font-size="${FONT}">${body}</g>
</svg>
`);
