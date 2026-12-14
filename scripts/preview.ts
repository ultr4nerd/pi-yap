// Renders every pi-yap state in the real pi-tui Editor wrapped by Composer, with pi's
// own dark and light themes, at several terminal widths.
//   node scripts/preview.ts            → preview/widths.html
//   node scripts/preview.ts --ansi 40  → ANSI to stdout at 40 columns
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Editor } from "@earendil-works/pi-tui";
import { painterFor } from "../src/colors.ts";
import { Composer } from "../src/composer.ts";
import type { View } from "../src/rail.ts";

// The package only exports its entry (ESM); the theme loader and JSON live next to it.
const themeDir = join(dirname(new URL(import.meta.resolve("@earendil-works/pi-coding-agent")).pathname), "modes/interactive/theme");
const { loadThemeFromPath } = await import(join(themeDir, "theme.js"));

const BASE = "Quiero que revises el package.json.";
const GHOST = "Y que corras solo el typecheck...";
const DONE = " Y que corras solo el typecheck.";

interface Scene {
	name: string;
	view: View;
	text: string;
	ghost?: string;
}
const scenes: Scene[] = [
	{ name: "Idle", view: { kind: "idle" }, text: BASE },
	{ name: "Listening", view: { kind: "recording", levels: [0, 0, 0, 0, 0], elapsedMs: 2_000 }, text: BASE },
	{ name: "Recording", view: { kind: "recording", levels: [2, 4, 3, 0, 1], elapsedMs: 12_000 }, text: BASE, ghost: GHOST },
	{ name: "Processing", view: { kind: "processing", frame: 2, elapsedMs: 1_200 }, text: BASE, ghost: GHOST },
	{ name: "Completed", view: { kind: "completed", audioMs: 12_000, processMs: 800, canUndo: true }, text: BASE + DONE },
	{ name: "Error", view: { kind: "error", canRetry: true }, text: BASE, ghost: GHOST },
	{ name: "Error (no audio to retry)", view: { kind: "error", canRetry: false }, text: BASE },
	{ name: "Cancelled → Idle", view: { kind: "idle" }, text: BASE },
	{ name: "Long take", view: { kind: "recording", levels: [4, 4, 3, 4, 2], elapsedMs: 754_000 }, text: BASE, ghost: GHOST },
	{ name: "Setup required", view: { kind: "setup" }, text: "" },
	{ name: "Downloading", view: { kind: "downloading", progress: 0.76, frame: 0 }, text: "" },
	{ name: "Downloading (size unknown)", view: { kind: "downloading", progress: undefined, frame: 2 }, text: "" },
	{ name: "Preparing", view: { kind: "preparing", frame: 2, cancellable: true }, text: "" },
	{ name: "Setup completed", view: { kind: "setup-done", downloaded: true }, text: "" },
	{ name: "Setup completed (no download)", view: { kind: "setup-done", downloaded: false }, text: "" },
	{ name: "Setup error", view: { kind: "setup-error", canRetry: true }, text: "" },
];
const WIDTHS = [32, 40, 64, 80, 100];

function render(theme: any, scene: Scene, width: number): string[] {
	const tui = { requestRender() {}, terminal: { rows: 40, columns: width } };
	const id = (s: string) => s;
	const ed = new Editor(tui as never, { borderColor: (s: string) => theme.fg("border", s), selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id } } as never);
	(ed as unknown as { focused: boolean }).focused = true;
	const composer = new Composer();
	const painter = painterFor(theme);
	composer.host = {
		view: () => scene.view,
		provisional: () => scene.ghost,
		painter: () => painter,
		act() {},
		active: () => false,
		holdsSubmit: () => false,
		agentIdle: () => true,
		edited() {},
	};
	composer.attach(ed, tui, { matches: () => false } as never);
	ed.setText(scene.text);
	const path = theme.fg("dim", "~/dev/pi-yap/preview".slice(0, width));
	// What pi's renderer does with its cursor markers: the fake cursor becomes reverse video.
	const cursor = (l: string) =>
		l.replace(/\x1b_pi:fc\x07([\s\S]*?)\x1b_pi:\/fc\x07/g, "\x1b[7m$1\x1b[27m").replace(/\x1b_pi:c\x07/g, "");
	return [path, ...ed.render(width).map(cursor)];
}

// ── ANSI → HTML (the SGR subset pi themes and the editor use) ───────────────
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function toHtml(line: string): string {
	let out = "";
	let fg: string | undefined;
	let inverse = false;
	let bold = false;
	let faint = false;
	const re = /\x1b\[([0-9;]*)m|\x1b_[^\x07]*\x07|\x1b\][^\x07]*\x07/g;
	let last = 0;
	const flush = (text: string) => {
		if (!text) return;
		const style = [fg && (inverse ? `background:${fg};color:var(--bg)` : `color:${fg}`), !fg && inverse && "background:var(--fg);color:var(--bg)", bold && "font-weight:700", faint && "opacity:.6"].filter(Boolean).join(";");
		out += style ? `<span style="${style}">${esc(text)}</span>` : esc(text);
	};
	for (const m of line.matchAll(re)) {
		flush(line.slice(last, m.index));
		last = m.index! + m[0].length;
		if (m[1] === undefined) continue;
		const p = m[1] === "" ? [0] : m[1].split(";").map(Number);
		for (let i = 0; i < p.length; i++) {
			const c = p[i]!;
			if (c === 0) [fg, inverse, bold, faint] = [undefined, false, false, false];
			else if (c === 1) bold = true;
			else if (c === 2) faint = true;
			else if (c === 22) [bold, faint] = [false, false];
			else if (c === 7) inverse = true;
			else if (c === 27) inverse = false;
			else if (c === 39) fg = undefined;
			else if (c === 38 && p[i + 1] === 2) {
				fg = `rgb(${p[i + 2]},${p[i + 3]},${p[i + 4]})`;
				i += 4;
			}
		}
	}
	flush(line.slice(last));
	return out;
}

const ansiIdx = process.argv.indexOf("--ansi");
if (ansiIdx !== -1) {
	const width = Number(process.argv[ansiIdx + 1] ?? 80);
	const theme = loadThemeFromPath(join(themeDir, "dark.json"), "truecolor");
	for (const scene of scenes) {
		console.log(theme.fg("muted", `\n${scene.name} · ${width} cols`));
		for (const l of render(theme, scene, width)) console.log(l);
	}
	process.exit(0);
}

const sections: string[] = [];
for (const name of ["dark", "light"]) {
	const theme = loadThemeFromPath(join(themeDir, `${name}.json`), "truecolor");
	const bg = name === "dark" ? "#14161a" : "#fbfbfa";
	const fgc = name === "dark" ? "#dee0e1" : "#3b3f41";
	let html = `<h2>pi theme: ${name}</h2><div class="theme" style="--bg:${bg};--fg:${fgc}">`;
	for (const scene of scenes) {
		html += `<h3>${scene.name}</h3><div class="row">`;
		for (const width of WIDTHS) {
			const lines = render(theme, scene, width).map(toHtml).join("\n");
			html += `<figure><figcaption>${width} cols</figcaption><pre style="width:${width}ch">${lines}</pre></figure>`;
		}
		html += "</div>";
	}
	sections.push(`${html}</div>`);
}
const page = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>pi-yap · widths</title><style>
body{margin:0;background:#0c0d12;color:#cfd3dc;font:14px/1.5 system-ui,sans-serif}main{padding:20px 14px 60px;max-width:1700px;margin:auto}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 6px}h3{font-size:12px;color:#8c93a3;margin:14px 0 4px;font-weight:600}
p{color:#8c93a3;margin:4px 0 12px;font-size:13px}.row{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start}
figure{margin:0}figcaption{font-size:11px;color:#8c93a3;margin-bottom:3px}
pre{margin:0;background:var(--bg);color:var(--fg);font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;padding:6px 0;border-radius:6px;white-space:pre;overflow:hidden;box-sizing:content-box;outline:1px solid #2a2d38}
@media(max-width:600px){pre{font-size:11px}}
</style></head><body><main><h1>pi-yap · composer at 32 / 40 / 64 / 80 / 100 columns</h1>
<p>Rendered by the real pi-tui Editor with the pi-yap composer integration and pi's built-in themes (truecolor). Provisional text is muted and not in the buffer. Generated ${new Date().toISOString().slice(0, 16).replace("T", " ")}.</p>
${sections.join("\n")}</main></body></html>`;
const out = join(dirname(new URL(import.meta.url).pathname), "..", "preview", "widths.html");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, page);
console.log(out);
