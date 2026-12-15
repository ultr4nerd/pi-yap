/**
 * Dictation domain state, separate from presentation (`view()` maps it to the rail).
 *
 *   idle → recording → processing → completed → idle
 *             │            │            │
 *             └─ cancel ───┴────────────┴─ undo → idle
 *                          └─ failure → error ─ retry → processing
 *                                         └─ undo → idle
 *
 * Audio path: microphone → meter (raw amplitude) and → 512-sample frames → VAD → speech
 * only → kept for retry and handed to the take. Every session has a generation number;
 * each async continuation checks it, so late events of a cancelled, failed or replaced
 * session are ignored: text is inserted at most once, and never after a cancel.
 */
import { SignalMeter } from "./meter.ts";
import type { Partial } from "./providers.ts";
import { type Action, SCAN_STEP_MS, type View } from "./rail.ts";
import type { Take } from "./take.ts";
import { Framer, SAMPLE_RATE } from "./vad.ts";

export type Phase =
	| { kind: "idle" }
	| { kind: "recording"; gen: number; startedAt: number }
	| { kind: "processing"; gen: number; startedAt: number; audioMs: number }
	| { kind: "completed"; gen: number; audioMs: number; processMs: number; afterText: string | undefined; at: number }
	| { kind: "error"; gen: number; audio: Float32Array | undefined; audioMs: number; cause: string; provisional: string | undefined };

export interface CaptureHandle {
	stop(): Promise<void>;
}

/** The VAD for one take (see vad.ts SpeechFilter). */
export interface SpeechFilterLike {
	push(frame: Float32Array): void;
	finish(): Promise<void>;
	discard(): void;
	readonly keptSamples: number;
	readonly failed: boolean;
}

export interface ControllerDeps {
	now(): number;
	/** Opens the microphone; chunks go to `onAudio`. Rejects when nothing can be recorded. */
	openCapture(onAudio: (s: Float32Array) => void, onFailure: (e: { message: string; fatal: boolean }) => void): Promise<CaptureHandle>;
	/** VAD for a take: kept speech goes to `onSpeech` in order. */
	createFilter(onSpeech: (pcm: Float32Array, probs: number[] | undefined) => void): SpeechFilterLike;
	/** A take on the configured provider; rejects when it cannot be used. */
	createTake(onPartial: () => void): Promise<Take>;
	/** One full pass over saved speech (retry). */
	transcribe(audio: Float32Array, signal: AbortSignal): Promise<string>;
	/** Inserts confirmed text in the composer as one undoable edit; returns the composer text after it. */
	commit(text: string): string | undefined;
	/** Reverts the last commit if the composer still holds exactly `afterText`. */
	revert(afterText: string): boolean;
	composerText(): string | undefined;
	/** Something visible changed. */
	changed(): void;
	/** Diagnostics for `/yap status` and the log file. */
	log?(message: string): void;
}

/** Completed stays for this long without other activity (long enough to reach undo on a phone). */
export const COMPLETED_TIMEOUT_MS = 60_000;
/** A take stops itself (and keeps what was said) after this long. */
export const MAX_TAKE_MS = 15 * 60_000;

/** Growable buffer: one copy of the take's speech, for retry. */
class SpeechBuffer {
	private data = new Float32Array(0);
	length = 0;
	append(pcm: Float32Array): void {
		if (this.length + pcm.length > this.data.length) {
			const grown = new Float32Array(Math.max(this.length + pcm.length, this.data.length * 2, SAMPLE_RATE * 30));
			grown.set(this.data.subarray(0, this.length));
			this.data = grown;
		}
		this.data.set(pcm, this.length);
		this.length += pcm.length;
	}
	get audio(): Float32Array {
		return this.data.slice(0, this.length);
	}
}

export class Controller {
	phase: Phase = { kind: "idle" };
	lastError: string | undefined;
	private gen = 0;
	private meter = new SignalMeter({ sampleRate: SAMPLE_RATE });
	private recordedSamples = 0;
	/** Any non-zero sample: a real microphone is never exactly zero, even in a quiet room. */
	private heardSignal = false;
	private speech = new SpeechBuffer();
	private framer = new Framer();
	private filter: SpeechFilterLike | undefined;
	private take: Take | undefined;
	private takeReady: Promise<Take | undefined> | undefined;
	/** Speech that arrived before the take existed, handed over in order once it does. */
	private early: { pcm: Float32Array; probs: number[] | undefined }[] = [];
	private capture: CaptureHandle | undefined;
	/** Until the device has closed: chunks delivered while stopping still belong to the take. */
	private capturing = false;
	private abort: AbortController | undefined;
	private ticker: ReturnType<typeof setInterval> | undefined;
	private expiry: ReturnType<typeof setTimeout> | undefined;
	private limit: ReturnType<typeof setTimeout> | undefined;
	private readonly deps: ControllerDeps;

	constructor(deps: ControllerDeps) {
		this.deps = deps;
	}

	// ── presentation ────────────────────────────────────────────────────────

	view(): View {
		const p = this.phase;
		const now = this.deps.now();
		switch (p.kind) {
			case "idle":
				return { kind: "idle" };
			case "recording":
				return { kind: "recording", levels: this.meter.history, elapsedMs: now - p.startedAt };
			case "processing":
				return { kind: "processing", frame: Math.floor((now - p.startedAt) / SCAN_STEP_MS), elapsedMs: now - p.startedAt };
			case "completed":
				return { kind: "completed", audioMs: p.audioMs, processMs: p.processMs, canUndo: p.afterText !== undefined };
			case "error":
				return { kind: "error", canRetry: p.audio !== undefined };
		}
	}

	/**
	 * Provisional text shown muted in the composer while recording or processing, and
	 * kept (frozen) by a failed take until retry or undo resolves it.
	 */
	provisional(): string | undefined {
		if (this.phase.kind === "error") return this.phase.provisional;
		if (this.phase.kind !== "recording" && this.phase.kind !== "processing") return undefined;
		const p: Partial | undefined = this.take?.partial;
		if (!p) return undefined;
		return `${p.committed} ${p.tentative}`.trim() || undefined;
	}

	/** Recording or processing: a take is open. */
	get active(): boolean {
		return this.phase.kind === "recording" || this.phase.kind === "processing";
	}

	/** Provisional text is on screen but not in the buffer: Enter must not send without it. */
	get holdsSubmit(): boolean {
		return this.active || (this.phase.kind === "error" && this.phase.provisional !== undefined);
	}

	// ── actions ─────────────────────────────────────────────────────────────

	act(action: Action): void {
		switch (action) {
			case "start":
				return void this.start();
			case "stop":
				return void this.stop();
			case "cancel":
				return this.cancel();
			case "retry":
				return void this.retry();
			case "undo":
				return this.undo();
		}
	}

	async start(): Promise<void> {
		const k = this.phase.kind;
		if (k === "recording" || k === "processing") return;
		this.resetSession();
		const gen = ++this.gen;
		this.meter = new SignalMeter({ sampleRate: SAMPLE_RATE });
		this.recordedSamples = 0;
		this.heardSignal = false;
		this.speech = new SpeechBuffer();
		this.framer = new Framer();
		this.early = [];
		this.capturing = true;
		this.set({ kind: "recording", gen, startedAt: this.deps.now() });
		this.animate(100);
		this.limit = setTimeout(() => {
			if (this.gen === gen && this.phase.kind === "recording") {
				this.deps.log?.(`take reached ${MAX_TAKE_MS / 60_000} min: stopped, keeping it`);
				void this.stop();
			}
		}, MAX_TAKE_MS);
		this.limit.unref?.();

		this.filter = this.deps.createFilter((pcm, probs) => {
			if (this.gen !== gen) return;
			this.speech.append(pcm);
			if (this.take) this.take.push(pcm, probs);
			else this.early.push({ pcm, probs });
		});

		// The provider loads while the microphone is already listening; speech is buffered
		// and handed to the take once it exists.
		this.takeReady = this.deps
			.createTake(() => {
				if (this.gen === gen) this.deps.changed();
			})
			.then((take) => {
				if (this.gen !== gen) {
					take.cancel();
					return undefined;
				}
				for (const { pcm, probs } of this.early) take.push(pcm, probs);
				this.early = [];
				this.take = take;
				return take;
			})
			.catch((e) => {
				this.deps.log?.(`provider: ${message(e)}`);
				return undefined;
			});

		try {
			const capture = await this.deps.openCapture(
				(s) => {
					if (this.gen !== gen || !this.capturing) return;
					this.recordedSamples += s.length;
					if (!this.heardSignal && s.some((x) => x !== 0)) this.heardSignal = true;
					if (this.meter.push(s)) this.deps.changed();
					this.framer.push(s, (frame) => this.filter?.push(frame));
				},
				(e) => {
					if (this.gen !== gen) return;
					this.deps.log?.(`capture: ${e.message}`);
					// The device broke mid-take: keep what was recorded and finish with it.
					if (this.phase.kind === "recording") void this.stop(e.message);
				},
			);
			// Stopped, cancelled or replaced while the device was opening: release it now.
			// (`phase` may have changed during the await; TypeScript cannot see that.)
			if (this.gen !== gen || (this.phase as Phase).kind !== "recording") {
				void capture.stop().catch(() => {});
				return;
			}
			this.capture = capture;
		} catch (e) {
			if (this.gen !== gen) return;
			this.fail(gen, message(e), undefined);
		}
	}

	async stop(captureFailure?: string): Promise<void> {
		const p = this.phase;
		if (p.kind !== "recording") return;
		const gen = p.gen;
		const startedAt = this.deps.now();
		this.set({ kind: "processing", gen, startedAt, audioMs: (this.recordedSamples / SAMPLE_RATE) * 1000 });
		this.animate(SCAN_STEP_MS);
		this.clearLimit();
		const capture = this.capture;
		this.capture = undefined;
		// The recorder resolves stop() after delivering every chunk of the take: keep them.
		await capture?.stop().catch(() => {});
		this.capturing = false;
		if (this.gen !== gen) return;
		const audioMs = (this.recordedSamples / SAMPLE_RATE) * 1000;
		const filter = this.filter;
		this.framer.flush((frame) => filter?.push(frame));
		await filter?.finish();
		if (this.gen !== gen) return;

		if (!this.heardSignal && this.recordedSamples > 0 && !captureFailure) {
			// Exact zeros: the device delivers no audio at all (input muted, or a laptop's
			// built-in microphone with the lid closed). Nothing to retry.
			this.fail(gen, "the microphone delivered only digital silence: is the input muted, or the laptop lid closed?", undefined);
			return;
		}
		const noSpeech = filter && !filter.failed ? filter.keptSamples === 0 : this.meter.peak === 0;
		if (noSpeech && !captureFailure) {
			// Nothing was said: no text to insert, nothing to report.
			this.finishEmpty(gen);
			return;
		}
		const audio = this.speech.audio;
		const abort = new AbortController();
		this.abort = abort;
		try {
			const take = await this.takeReady;
			if (this.gen !== gen) return;
			const text = take ? await take.finish(abort.signal) : await this.deps.transcribe(audio, abort.signal);
			if (this.gen !== gen || abort.signal.aborted) return;
			this.complete(gen, text, audioMs, startedAt);
		} catch (e) {
			if (this.gen !== gen || abort.signal.aborted) return;
			this.fail(gen, captureFailure ? `${captureFailure}; ${message(e)}` : message(e), audio.length ? audio : undefined);
		}
	}

	cancel(): void {
		if (!this.active) return;
		this.gen++; // everything still in flight for the old session is now ignored
		this.resetSession();
		this.set({ kind: "idle" });
	}

	async retry(): Promise<void> {
		const p = this.phase;
		if (p.kind !== "error" || !p.audio) return;
		const gen = ++this.gen;
		const audio = p.audio;
		const startedAt = this.deps.now();
		this.set({ kind: "processing", gen, startedAt, audioMs: p.audioMs });
		this.animate(SCAN_STEP_MS);
		const abort = new AbortController();
		this.abort = abort;
		try {
			const text = await this.deps.transcribe(audio, abort.signal);
			if (this.gen !== gen || abort.signal.aborted) return;
			this.complete(gen, text, p.audioMs, startedAt);
		} catch (e) {
			if (this.gen !== gen || abort.signal.aborted) return;
			this.fail(gen, message(e), audio, p.provisional);
		}
	}

	undo(): void {
		const p = this.phase;
		if (p.kind === "completed") {
			if (p.afterText !== undefined) this.deps.revert(p.afterText);
			this.set({ kind: "idle" });
		} else if (p.kind === "error") {
			// Discards only the failed session and its audio; earlier dictations stay.
			this.gen++;
			this.lastError = undefined;
			this.set({ kind: "idle" });
		}
	}

	/** The composer changed by hand: undo is no longer safe, so completed retires. */
	edited(): void {
		const p = this.phase;
		if (p.kind === "completed" && p.afterText !== undefined && this.deps.composerText() !== p.afterText) this.set({ kind: "idle" });
	}

	dispose(): void {
		this.gen++;
		this.resetSession();
		this.clearExpiry();
		this.phase = { kind: "idle" };
	}

	// ── internals ───────────────────────────────────────────────────────────

	private complete(gen: number, text: string, audioMs: number, startedAt: number): void {
		this.stopAnimation();
		this.take = undefined;
		this.takeReady = undefined;
		this.abort = undefined;
		this.filter = undefined;
		const processMs = this.deps.now() - startedAt;
		if (!text.trim()) return this.finishEmpty(gen);
		const afterText = this.deps.commit(text);
		this.lastError = undefined;
		this.set({ kind: "completed", gen, audioMs, processMs, afterText, at: this.deps.now() });
		this.expiry = setTimeout(() => {
			if (this.phase.kind === "completed" && this.phase.gen === gen) this.set({ kind: "idle" });
		}, COMPLETED_TIMEOUT_MS);
		this.expiry.unref?.();
	}

	private finishEmpty(gen: number): void {
		if (this.gen !== gen) return;
		this.resetSession();
		this.set({ kind: "idle" });
	}

	private fail(gen: number, cause: string, audio: Float32Array | undefined, provisional = this.provisional()): void {
		const audioMs = audio ? (audio.length / SAMPLE_RATE) * 1000 : 0;
		this.resetSession();
		this.lastError = cause;
		this.deps.log?.(`error: ${cause}`);
		this.set({ kind: "error", gen, audio, audioMs, cause, provisional });
	}

	/** Stops capture, VAD, provider work and timers of the current session (not its audio for retry). */
	private resetSession(): void {
		this.capturing = false;
		this.stopAnimation();
		this.clearExpiry();
		this.clearLimit();
		this.abort?.abort();
		this.abort = undefined;
		this.take?.cancel();
		this.take = undefined;
		void this.takeReady?.then((t) => t?.cancel());
		this.takeReady = undefined;
		this.filter?.discard();
		this.filter = undefined;
		this.early = [];
		const capture = this.capture;
		this.capture = undefined;
		void capture?.stop().catch(() => {});
	}

	private set(phase: Phase): void {
		if (phase.kind !== "completed") this.clearExpiry();
		this.phase = phase;
		this.deps.changed();
	}

	/** Redraws only while something moves (counter, scanner); idle never ticks. */
	private animate(everyMs: number): void {
		this.stopAnimation();
		this.ticker = setInterval(() => this.deps.changed(), everyMs);
		this.ticker.unref?.();
	}

	private stopAnimation(): void {
		if (this.ticker) clearInterval(this.ticker);
		this.ticker = undefined;
	}

	private clearExpiry(): void {
		if (this.expiry) clearTimeout(this.expiry);
		this.expiry = undefined;
	}

	private clearLimit(): void {
		if (this.limit) clearTimeout(this.limit);
		this.limit = undefined;
	}
}

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
