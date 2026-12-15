/**
 * Composer integration: wraps whatever editor is active (pi's own, or a CustomEditor
 * from another extension) without replacing it.
 *
 * - The rail is drawn at the right end of the top border; the left border shortens.
 * - Provisional text is drawn, muted, at the cursor during render only. It is never in
 *   the buffer: Enter cannot send it, partial updates create no undo entries, and edits
 *   made while dictating cannot collide with it.
 * - Confirmed text goes in with one `insertTextAtCursor`, which pi-tui records as a
 *   single undo snapshot; `revert` pops exactly that snapshot if nothing changed since.
 * - Clicks on the top border map to the rail's controls (fullscreen mode routes mouse
 *   events to components; regular mode leaves the mouse to the terminal).
 */
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fitInsertion } from "./join.ts";
import { type Action, type Hit, type Painter, renderRail, type View } from "./rail.ts";

export interface ComposerHost {
	/** Undefined hides the rail (dictation cannot work on this machine). */
	view(): View | undefined;
	provisional(): string | undefined;
	painter(): Painter;
	act(action: Action): void;
	/** Provisional text is visible but not in the buffer: hold Enter (and Alt+Enter). */
	holdsSubmit(): boolean;
	/**
	 * Esc, offered to dictation first. Returns true when it was used (cancel a take, discard
	 * an error). The host only takes it while the agent is idle: otherwise Esc keeps
	 * interrupting the agent.
	 */
	escape(): boolean;
	edited(): void;
}

/** The subset of pi-tui's Editor this module drives (public API plus a few internals). */
interface EditorLike {
	render(width: number): string[];
	handleInput(data: string): void;
	handleMouse?(event: MouseLike): unknown;
	getText(): string;
	getLines(): string[];
	getCursor(): { line: number; col: number };
	insertTextAtCursor(text: string): void;
	undo(): void;
	isShowingAutocomplete?(): boolean;
	renderTopBorder(width: number, hidden: number): string;
	borderColor(s: string): string;
	state: { lines: string[]; cursorLine: number; cursorCol: number };
	buildVisualLineMap(width: number): { logicalLine: number; startCol: number; length: number }[];
	lastWidth: number;
	scrollOffset: number;
	renderedVisibleLineCount: number;
	paddingX: number;
}

interface MouseLike {
	type: string;
	button: string;
	x: number;
	y: number;
}

/** Minimum left border kept before the rail; below this the plain border is drawn. */
const MIN_LEFT = 1;

/**
 * pi-yap draws on pi-tui's Editor through a few internals (private in its typings). An
 * editor without them (another implementation, or a future pi-tui) is left untouched:
 * no rail, no provisional text, rather than an exception inside pi's editor factory.
 */
export function canAttach(editor: unknown): boolean {
	const ed = editor as Partial<Record<keyof EditorLike, unknown>> | undefined;
	if (!ed) return false;
	const fns: (keyof EditorLike)[] = ["render", "handleInput", "getText", "getLines", "getCursor", "insertTextAtCursor", "undo", "renderTopBorder", "buildVisualLineMap"];
	const st = ed.state as { lines?: unknown } | undefined;
	return fns.every((f) => typeof ed[f] === "function") && typeof ed.borderColor === "function" && Array.isArray(st?.lines);
}

export class Composer {
	private editor: EditorLike | undefined;
	private requestRender: (() => void) | undefined;
	private hits: Hit[] = [];
	host: ComposerHost | undefined;

	/** Wraps one editor instance (called from the editor factory). */
	attach(editor: unknown, tui: { requestRender(): void }, kb: KeybindingsManager): boolean {
		if (!canAttach(editor)) return false;
		const ed = editor as EditorLike;
		this.editor = ed;
		this.requestRender = () => tui.requestRender();
		const self = this;

		const topBorder = ed.renderTopBorder.bind(ed);
		ed.renderTopBorder = (width: number, hidden: number) => {
			const host = self.host;
			const view = host && self.editor === ed ? host.view() : undefined;
			if (!host || !view) {
				self.hits = [];
				return topBorder(width, hidden);
			}
			const rail = renderRail(view, host.painter(), width - MIN_LEFT - 3);
			if (!rail) {
				self.hits = [];
				return topBorder(width, hidden);
			}
			const start = width - rail.width - 2; // "<left> <rail> ─"
			self.hits = rail.hits.map((h) => ({ ...h, from: h.from + start, to: h.to + start }));
			return `${topBorder(start - 1, hidden)} ${rail.text} ${ed.borderColor("─")}`;
		};

		const render = ed.render.bind(ed);
		ed.render = (width: number) => {
			const host = self.host;
			const ghost = host && self.editor === ed ? host.provisional() : undefined;
			if (!ghost) return render(width);
			return renderWithGhost(ed, render, width, ghost, host!.painter());
		};

		const handleMouse = ed.handleMouse?.bind(ed);
		ed.handleMouse = (event: MouseLike) => {
			if (self.host && self.editor === ed && event.y === 0) {
				const hit = self.hits.find((h) => event.x >= h.from && event.x < h.to);
				if (hit) {
					if (event.type === "click" && event.button === "left") self.host.act(hit.action);
					// Press/release over a control must not start a text selection either.
					return { handled: true };
				}
			}
			return handleMouse?.(event);
		};

		const handleInput = ed.handleInput.bind(ed);
		ed.handleInput = (data: string) => {
			const host = self.host;
			if (host && self.editor === ed && !ed.isShowingAutocomplete?.()) {
				// Hold Enter (and the follow-up key) while provisional text is showing: it is not
				// in the buffer, so sending now would send a prompt without the dictated words.
				const sends = (kb.matches(data, "tui.input.submit") || kb.matches(data, "app.message.followUp")) && !kb.matches(data, "tui.input.newLine");
				if (sends && host.holdsSubmit()) return;
				if (kb.matches(data, "app.interrupt") && host.escape()) return;
			}
			const before = ed.getText();
			handleInput(data);
			if (host && ed.getText() !== before) host.edited();
		};
		return true;
	}

	/** True once an editor pi-yap can draw on is attached. */
	get attached(): boolean {
		return this.editor !== undefined;
	}

	/** Inserts at the cursor as one undo step; returns the composer text after it. */
	commit(text: string): string | undefined {
		const ed = this.editor;
		if (!ed) return undefined;
		const { line, col } = ed.getCursor();
		const current = ed.getLines()[line] ?? "";
		const insertion = fitInsertion(current.slice(0, col), current.slice(col), text);
		if (!insertion) return undefined;
		ed.insertTextAtCursor(insertion);
		this.requestRender?.();
		return ed.getText();
	}

	/** Undoes the last commit only if the composer is exactly as that commit left it. */
	revert(afterText: string): boolean {
		const ed = this.editor;
		if (!ed || ed.getText() !== afterText) return false;
		ed.undo();
		this.requestRender?.();
		return true;
	}

	text(): string | undefined {
		return this.editor?.getText();
	}

	render(): void {
		this.requestRender?.();
	}

	/** Columns of each control on the top border, for tests and previews. */
	get controlHits(): readonly Hit[] {
		return this.hits;
	}
}

/**
 * Renders with the provisional text spliced in at the cursor (same spacing the commit
 * will use), the cursor after it, then repaints those cells muted and restores the buffer.
 */
function renderWithGhost(ed: EditorLike, render: (w: number) => string[], width: number, ghost: string, p: Painter): string[] {
	const st = ed.state;
	const saved = { lines: st.lines, cursorLine: st.cursorLine, cursorCol: st.cursorCol };
	const line = st.lines[st.cursorLine] ?? "";
	const col = st.cursorCol;
	const insertion = fitInsertion(line.slice(0, col), line.slice(col), ghost.replace(/\n/g, " "));
	if (!insertion) return render(width);
	const lead = insertion.length - insertion.trimStart().length;
	const core = insertion.trim();
	const from = col + lead;
	const to = from + core.length;
	try {
		st.lines = [...saved.lines];
		st.lines[st.cursorLine] = line.slice(0, col) + insertion + line.slice(col);
		st.cursorCol = to;
		const rows = render(width);
		try {
			paintGhost(ed, rows, width, st.cursorLine, from, to, p);
		} catch {
			// Unexpected editor internals: show the text unstyled rather than break rendering.
		}
		return rows;
	} finally {
		st.lines = saved.lines;
		st.cursorLine = saved.cursorLine;
		st.cursorCol = saved.cursorCol;
	}
}

function paintGhost(ed: EditorLike, rows: string[], width: number, logical: number, from: number, to: number, p: Painter): void {
	const text = ed.state.lines[logical] ?? "";
	const visual = ed.buildVisualLineMap(ed.lastWidth);
	const lead = Math.min(ed.paddingX ?? 0, Math.max(0, Math.floor((width - 1) / 2)));
	const count = ed.renderedVisibleLineCount ?? 0;
	const offset = ed.scrollOffset ?? 0;
	const [open, close] = splitStyle(p.muted("\u0000"));
	for (let r = 0; r < count; r++) {
		const vl = visual[offset + r];
		const rowIdx = r + 1; // row 0 is the top border
		if (!vl || vl.logicalLine !== logical || rows[rowIdx] === undefined) continue;
		const a = Math.max(from, vl.startCol);
		const b = Math.min(to, vl.startCol + vl.length);
		if (a >= b) continue;
		const c0 = lead + visibleWidth(text.slice(vl.startCol, a));
		const c1 = c0 + visibleWidth(text.slice(a, b));
		rows[rowIdx] = paintColumns(rows[rowIdx]!, c0, c1, open, close);
	}
}

/** The SGR that opens and closes a style, from a styled placeholder. */
function splitStyle(styled: string): [string, string] {
	const i = styled.indexOf("\u0000");
	return [styled.slice(0, i), styled.slice(i + 1)];
}

// CSI (incl. SGR), OSC and APC sequences; APC carries the hardware cursor marker.
const ESCAPE = /\x1b\[[0-9;:?<=>]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/y;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Restyles visible columns [from, to) of a rendered row: colors inside the range are
 * dropped (and replayed after it, so later text keeps its styling), every other
 * escape sequence — cursor marker included — is kept in place.
 */
export function paintColumns(row: string, from: number, to: number, open: string, close: string): string {
	let out = "";
	let col = 0;
	let inside = false;
	let dropped = "";
	let i = 0;
	while (i < row.length) {
		ESCAPE.lastIndex = i;
		const esc = ESCAPE.exec(row);
		if (esc) {
			const seq = esc[0];
			if (inside && col >= to) {
				out += close + dropped;
				inside = false;
				dropped = "";
			}
			if (inside && seq.startsWith("\x1b[") && seq.endsWith("m")) dropped += seq;
			else out += seq;
			i += seq.length;
			continue;
		}
		// Next grapheme (up to the next escape).
		const nextEsc = row.indexOf("\x1b", i + 1);
		const chunk = row.slice(i, nextEsc === -1 ? undefined : nextEsc);
		const g = segmenter.segment(chunk)[Symbol.iterator]().next().value!.segment;
		const w = visibleWidth(g);
		if (!inside && col >= from && col < to) {
			out += open;
			inside = true;
		}
		if (inside && col >= to) {
			out += close + dropped;
			inside = false;
			dropped = "";
		}
		out += g;
		col += w;
		i += g.length;
	}
	if (inside) out += close + dropped;
	return out;
}
