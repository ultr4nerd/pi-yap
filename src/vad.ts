/**
 * Voice activity detection with the bundled Silero VAD (models/silero-vad-v6.2-F32.gguf).
 * Only speech reaches the transcription provider: models do not hallucinate words out of
 * silence or room noise, long pauses cost nothing, and "nothing was said" is a real answer.
 *
 * Ported from Pi Voice (MIT, github.com/earendil-works/pi-voice; notice in THIRD_PARTY_NOTICES.md, src/vad.ts), whose
 * constants come from Handy's SmoothedVad (github.com/cjpais/handy).
 */
import { fileURLToPath } from "node:url";
import type { TranscribeModel } from "transcribe-cpp";
import { transcribeLib } from "./engine.ts";

export const SAMPLE_RATE = 16000;
/** Silero scores 512-sample (32 ms) frames. */
export const FRAME = 512;
const THRESHOLD = 0.3;
const PREFILL_MS = 450;
const ONSET_MS = 60;
export const OFFLINE_HANGOVER_MS = 450;
/** Streaming models keep more trailing audio: they need it to settle the last words. */
export const STREAMING_HANGOVER_MS = 1650;
const MODEL_PATH = fileURLToPath(new URL("../models/silero-vad-v6.2-F32.gguf", import.meta.url));

const framesFor = (ms: number) => Math.ceil((ms * SAMPLE_RATE) / (FRAME * 1000));

/** Probabilities of speech per frame become kept spans: an onset, the prefill before it, a hangover after. */
export class SpeechGate<T> {
	private readonly buffer: { frame: T; emitted: boolean }[] = [];
	private hangover = 0;
	private onset = 0;
	private speaking = false;
	private readonly prefill: number;
	private readonly onsetFrames: number;
	private readonly hangoverFrames: number;

	constructor(options: { prefillFrames: number; onsetFrames: number; hangoverFrames: number }) {
		this.prefill = options.prefillFrames;
		this.onsetFrames = options.onsetFrames;
		this.hangoverFrames = options.hangoverFrames;
	}

	get inSpeech(): boolean {
		return this.speaking;
	}

	/** The frames to keep now, in order. */
	push(frame: T, voiced: boolean): T[] {
		const buffered = { frame, emitted: false };
		this.buffer.push(buffered);
		while (this.buffer.length > this.prefill + 1) this.buffer.shift();
		if (!this.speaking) {
			if (!voiced) {
				this.onset = 0;
				return [];
			}
			if (++this.onset < this.onsetFrames) return [];
			this.speaking = true;
			this.onset = 0;
			this.hangover = this.hangoverFrames;
			return this.takeWithheld();
		}
		if (voiced) this.hangover = this.hangoverFrames;
		else if (this.hangover > 0) this.hangover--;
		else {
			this.speaking = false;
			return [];
		}
		buffered.emitted = true;
		return [frame];
	}

	takeWithheld(): T[] {
		const out: T[] = [];
		for (const b of this.buffer) {
			if (b.emitted) continue;
			b.emitted = true;
			out.push(b.frame);
		}
		return out;
	}

	finish(): T[] {
		return this.onset > 0 ? this.takeWithheld() : [];
	}
}

export interface Scorer {
	score(frame: Float32Array): Promise<number>;
	dispose(): void;
}

/** Kept audio, in order, with each whole frame's speech probability (undefined once the detector failed). */
export type OnSpeech = (pcm: Float32Array, probs: number[] | undefined) => void;

/**
 * One take's VAD. Frames queue and are scored in order (scoring is async). If the
 * detector cannot load or fails, nothing is lost: the rest of the take passes through.
 */
export class SpeechFilter {
	private readonly gate: SpeechGate<{ samples: Float32Array; prob?: number }>;
	private readonly pending: Float32Array[] = [];
	private scorer: Scorer | undefined;
	private running: Promise<void> | undefined;
	private finishing = false;
	private discarded = false;
	/** True when the detector was unavailable: the whole take was kept. */
	failed = false;
	keptSamples = 0;
	private readonly openScorer: () => Promise<Scorer>;
	private readonly onSpeech: OnSpeech;
	private readonly onFailure: (e: unknown) => void;

	constructor(options: { openScorer: () => Promise<Scorer>; onSpeech: OnSpeech; hangoverMs: number; onFailure?: (e: unknown) => void }) {
		this.openScorer = options.openScorer;
		this.onSpeech = options.onSpeech;
		this.onFailure = options.onFailure ?? (() => {});
		this.gate = new SpeechGate({ prefillFrames: framesFor(PREFILL_MS), onsetFrames: framesFor(ONSET_MS), hangoverFrames: framesFor(options.hangoverMs) });
	}

	/** One frame of FRAME samples (only the take's last frame may be shorter). */
	push(frame: Float32Array): void {
		if (this.finishing || this.discarded) return;
		this.pending.push(frame);
		this.kick();
	}

	/** Decides every queued frame; resolves when all kept audio has been handed over. */
	async finish(): Promise<void> {
		this.finishing = true;
		while (this.running) await this.running;
		if (this.discarded) return;
		if (!this.failed) this.keep(this.gate.finish());
		this.release();
	}

	discard(): void {
		if (this.discarded) return;
		this.discarded = true;
		this.pending.length = 0;
		if (this.running) void this.running.then(() => this.release());
		else this.release();
	}

	private kick(): void {
		if (this.running || this.discarded || this.pending.length === 0) return;
		const running = this.drain()
			.catch((e: unknown) => this.fail(e))
			.finally(() => {
				if (this.running === running) this.running = undefined;
				this.kick();
			});
		this.running = running;
	}

	private async drain(): Promise<void> {
		if (!this.scorer && !this.failed) {
			try {
				this.scorer = await this.openScorer();
			} catch (e) {
				this.fail(e);
			}
			if (this.discarded) return;
		}
		while (this.pending.length > 0 && !this.discarded) {
			const frame = this.pending.shift()!;
			if (this.failed) {
				this.keep([{ samples: frame }]);
				continue;
			}
			// Only a take's last frame is short; it follows the current decision.
			if (frame.length < FRAME) {
				if (this.gate.inSpeech) this.keep([{ samples: frame }]);
				continue;
			}
			let prob: number;
			try {
				prob = await this.scorer!.score(frame);
			} catch (e) {
				this.fail(e);
				this.keep([{ samples: frame }]);
				continue;
			}
			if (this.discarded) return;
			this.keep(this.gate.push({ samples: frame, prob }, prob > THRESHOLD));
		}
	}

	private fail(e: unknown): void {
		if (this.failed) return;
		this.failed = true;
		this.onFailure(e);
		this.keep(this.gate.takeWithheld());
		this.release();
	}

	private keep(frames: { samples: Float32Array; prob?: number }[]): void {
		if (frames.length === 0 || this.discarded) return;
		const pcm = concat(frames.map((f) => f.samples));
		this.keptSamples += pcm.length;
		const whole = frames.filter((f) => f.samples.length === FRAME);
		const probs = whole.every((f) => f.prob !== undefined) ? whole.map((f) => f.prob!) : undefined;
		try {
			this.onSpeech(pcm, probs);
		} catch {
			// The consumer's problem; the audio is already counted and the take goes on.
		}
	}

	private release(): void {
		this.scorer?.dispose();
		this.scorer = undefined;
	}
}

/** Re-cuts capture chunks (any size) into FRAME-sample frames. */
export class Framer {
	private buf = new Float32Array(FRAME);
	private fill = 0;

	push(samples: Float32Array, out: (frame: Float32Array) => void): void {
		let i = 0;
		while (i < samples.length) {
			const n = Math.min(FRAME - this.fill, samples.length - i);
			this.buf.set(samples.subarray(i, i + n), this.fill);
			this.fill += n;
			i += n;
			if (this.fill === FRAME) {
				out(this.buf);
				this.buf = new Float32Array(FRAME);
				this.fill = 0;
			}
		}
	}

	/** The last, short frame, if any. */
	flush(out: (frame: Float32Array) => void): void {
		if (this.fill > 0) out(this.buf.slice(0, this.fill));
		this.fill = 0;
	}
}

/** The bundled Silero model, loaded on first use and kept across takes. */
export class Vad {
	private model: Promise<TranscribeModel> | undefined;
	private disposed = false;

	private async loaded(): Promise<TranscribeModel> {
		if (this.disposed) throw new Error("pi-yap is shutting down");
		this.model ??= transcribeLib()
			.then((t) => t.TranscribeModel.load(MODEL_PATH))
			.catch((e) => {
				this.model = undefined; // a failed load is retried by the next take
				throw e;
			});
		const model = await this.model;
		if (this.disposed) throw new Error("pi-yap is shutting down");
		return model;
	}

	createFilter(onSpeech: OnSpeech, streaming: boolean, onFailure?: (e: unknown) => void): SpeechFilter {
		return new SpeechFilter({
			openScorer: () => this.openScorer(),
			onSpeech,
			hangoverMs: streaming ? STREAMING_HANGOVER_MS : OFFLINE_HANGOVER_MS,
			onFailure,
		});
	}

	/** Silero's probability for each frame of a whole clip (retry needs them to cut chunks). */
	async scoreClip(pcm: Float32Array, signal?: AbortSignal): Promise<number[]> {
		const session = (await this.loaded()).createVadSession();
		try {
			return (await session.run(pcm, { signal })).probs;
		} finally {
			session.dispose();
		}
	}

	private async openScorer(): Promise<Scorer> {
		const session = (await this.loaded()).createVadSession({ nThreads: 1 });
		return {
			async score(frame) {
				const { probs } = await session.streamFeed(frame);
				if (probs.length !== 1) throw new Error(`Silero VAD returned ${probs.length} probabilities for one frame`);
				return probs[0]!;
			},
			dispose: () => session.dispose(),
		};
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		const model = await this.model?.catch(() => undefined);
		this.model = undefined;
		model?.dispose();
	}
}

export function concat(pieces: readonly Float32Array[]): Float32Array {
	if (pieces.length === 1) return pieces[0]!;
	const out = new Float32Array(pieces.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of pieces) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}
