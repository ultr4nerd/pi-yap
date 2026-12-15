/**
 * Provider readiness, separate from dictation. Not having a provider yet is a normal
 * preparation state, never an error.
 *
 *   required ─ setup (user picks) ─► downloading ─► preparing ─► done ─► ready
 *       ▲                               │  ✖           │  ✖                 (idle)
 *       └───────────────────────────────┴──────────────┘
 *                                  failure ─► error ─ retry ─► same step
 *                                                 └─ setup ─► picker
 *
 * Nothing is downloaded or chosen automatically: `install` only runs after an explicit
 * choice. Every async step checks its generation, so a cancelled download or load can
 * never move the state afterwards.
 */
import { SCAN_STEP_MS, type View } from "./rail.ts";

/** Why no provider is usable yet (internal: the rail shows one `○ setup` for all of them). */
export type Missing = "unconfigured" | "credentials" | "not-downloaded" | "not-initialized";

export interface SetupTarget {
	id: string;
	name: string;
	/** Local providers need files; remote ones might not. */
	needsDownload: boolean;
}

export type SetupPhase =
	| { kind: "ready" }
	| { kind: "required"; missing: Missing }
	| { kind: "downloading"; gen: number; target: SetupTarget; received: number; total: number | undefined; startedAt: number }
	| { kind: "preparing"; gen: number; target: SetupTarget; downloaded: boolean; startedAt: number }
	| { kind: "done"; gen: number; downloaded: boolean }
	| { kind: "error"; gen: number; target: SetupTarget; step: "download" | "prepare"; downloaded: boolean; cause: string };

export interface SetupDeps {
	now(): number;
	/** Fetches and verifies the provider's files; `onVerify` marks the end of measurable progress. */
	download(target: SetupTarget, onProgress: (received: number, total: number | undefined) => void, onVerify: () => void, signal: AbortSignal): Promise<void>;
	/** Loads / initializes the provider (e.g. the model on the GPU). */
	prepare(target: SetupTarget, signal: AbortSignal): Promise<void>;
	/** Reason the provider is not usable right now, or undefined when it is. */
	missing(): Missing | undefined;
	changed(): void;
	log?(message: string): void;
	/** The target is ready (download and preparation succeeded): the choice can be kept. */
	ready?(target: SetupTarget): void;
	/** Setup was cancelled or its error dismissed: the previous choice applies again. */
	abandoned?(target: SetupTarget): void;
}

/** Setup completed stays this long, then the rail returns to idle by itself. */
export const DONE_MS = 2_500;

export class Setup {
	phase: SetupPhase;
	lastError: string | undefined;
	private gen = 0;
	private abort: AbortController | undefined;
	private ticker: ReturnType<typeof setInterval> | undefined;
	private doneTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly deps: SetupDeps;

	constructor(deps: SetupDeps) {
		this.deps = deps;
		this.phase = this.idlePhase();
	}

	/** Re-reads readiness (startup, settings changes). Leaves running steps alone. */
	refresh(): void {
		const k = this.phase.kind;
		if (k === "downloading" || k === "preparing" || k === "error" || k === "done") return;
		this.set(this.idlePhase());
	}

	get ready(): boolean {
		return this.phase.kind === "ready";
	}

	/** The setup rail, or undefined when the dictation rail applies. */
	view(): View | undefined {
		const p = this.phase;
		const now = this.deps.now();
		switch (p.kind) {
			case "ready":
				return undefined;
			case "required":
				return { kind: "setup" };
			case "downloading":
				return {
					kind: "downloading",
					progress: p.total ? p.received / p.total : undefined,
					frame: Math.floor((now - p.startedAt) / SCAN_STEP_MS),
				};
			case "preparing":
				return { kind: "preparing", frame: Math.floor((now - p.startedAt) / SCAN_STEP_MS), cancellable: true };
			case "done":
				return { kind: "setup-done", downloaded: p.downloaded };
			case "error":
				return { kind: "setup-error", canRetry: true };
		}
	}

	/** After an explicit choice: download when needed, then prepare. */
	install(target: SetupTarget, alreadyDownloaded: boolean): void {
		this.stop();
		const gen = ++this.gen;
		if (target.needsDownload && !alreadyDownloaded) void this.download(gen, target);
		else void this.prepare(gen, target, false);
	}

	cancel(): void {
		const p = this.phase;
		if (p.kind !== "downloading" && p.kind !== "preparing") return;
		this.gen++;
		this.stop();
		this.deps.abandoned?.(p.target);
		this.set(this.idlePhase());
	}

	/** Esc on a setup error: leave it, back to whatever was usable before. */
	dismiss(): void {
		const p = this.phase;
		if (p.kind !== "error") return;
		this.gen++;
		this.stop();
		this.lastError = undefined;
		this.deps.abandoned?.(p.target);
		this.set(this.idlePhase());
	}

	retry(): void {
		const p = this.phase;
		if (p.kind !== "error") return;
		const gen = ++this.gen;
		if (p.step === "download") void this.download(gen, p.target);
		else void this.prepare(gen, p.target, p.downloaded);
	}

	/** The rail's ○ during "setup completed": dictation takes over now. */
	finish(): void {
		if (this.phase.kind !== "done") return;
		this.gen++;
		this.stop();
		this.set(this.idlePhase());
	}

	dispose(): void {
		this.gen++;
		this.stop();
	}

	private async download(gen: number, target: SetupTarget): Promise<void> {
		const abort = new AbortController();
		this.abort = abort;
		this.set({ kind: "downloading", gen, target, received: 0, total: undefined, startedAt: this.deps.now() });
		this.animate();
		let verifying = false;
		try {
			await this.deps.download(
				target,
				(received, total) => {
					const p = this.phase;
					if (this.gen !== gen || p.kind !== "downloading") return;
					const before = p.total ? Math.floor((p.received / p.total) * 100) : -1;
					this.phase = { ...p, received, total };
					// Redraw on whole-percent steps only; the scanner case redraws on its own timer.
					if (total && Math.floor((received / total) * 100) !== before) this.deps.changed();
				},
				() => {
					if (this.gen !== gen) return;
					verifying = true;
					// Verification has no measurable progress: it is part of "preparing".
					this.set({ kind: "preparing", gen, target, downloaded: true, startedAt: this.deps.now() });
				},
				abort.signal,
			);
		} catch (e) {
			if (this.gen !== gen || abort.signal.aborted) return;
			this.fail(gen, target, verifying ? "prepare" : "download", verifying, e);
			return;
		}
		if (this.gen !== gen) return;
		await this.prepare(gen, target, true, true);
	}

	private async prepare(gen: number, target: SetupTarget, downloaded: boolean, keepStart = false): Promise<void> {
		const abort = new AbortController();
		this.abort = abort;
		const current = this.phase;
		const startedAt = keepStart && current.kind === "preparing" ? current.startedAt : this.deps.now();
		this.set({ kind: "preparing", gen, target, downloaded, startedAt });
		this.animate();
		try {
			await this.deps.prepare(target, abort.signal);
		} catch (e) {
			if (this.gen !== gen || abort.signal.aborted) return;
			// A failed load after a download is retried as a load: the file is already verified.
			this.fail(gen, target, "prepare", downloaded, e);
			return;
		}
		if (this.gen !== gen) return;
		this.stop();
		this.lastError = undefined;
		this.deps.ready?.(target);
		this.set({ kind: "done", gen, downloaded });
		this.doneTimer = setTimeout(() => {
			if (this.phase.kind === "done" && this.phase.gen === gen) this.finish();
		}, DONE_MS);
		this.doneTimer.unref?.();
	}

	private fail(gen: number, target: SetupTarget, step: "download" | "prepare", downloaded: boolean, e: unknown): void {
		this.stop();
		const cause = e instanceof Error ? e.message : String(e);
		this.lastError = cause;
		this.deps.log?.(`setup ${step}: ${cause}`);
		this.set({ kind: "error", gen, target, step, downloaded, cause });
	}

	private idlePhase(): SetupPhase {
		const missing = this.deps.missing();
		return missing ? { kind: "required", missing } : { kind: "ready" };
	}

	private set(phase: SetupPhase): void {
		this.phase = phase;
		this.deps.changed();
	}

	/** Scanner frames while downloading without a size, or preparing. */
	private animate(): void {
		if (this.ticker) return;
		this.ticker = setInterval(() => {
			const k = this.phase.kind;
			if (k === "preparing" || (k === "downloading" && this.phase.total === undefined)) this.deps.changed();
		}, SCAN_STEP_MS);
		this.ticker.unref?.();
	}

	private stop(): void {
		this.abort?.abort();
		this.abort = undefined;
		if (this.ticker) clearInterval(this.ticker);
		this.ticker = undefined;
		if (this.doneTimer) clearTimeout(this.doneTimer);
		this.doneTimer = undefined;
	}
}
