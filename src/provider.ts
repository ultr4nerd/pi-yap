/**
 * Transcription through transcribe.cpp (local, Metal on Apple silicon).
 *
 * A Take is one dictation session's view of the model:
 * - streaming models feed the stream as audio arrives; `partial` is the stream's
 *   committed (stable) text plus its tentative (mutable) suffix;
 * - batch models optionally re-transcribe the take so far (`partials: "auto"`) and keep
 *   the word prefix two consecutive passes agree on as committed (LocalAgreement-2);
 *   the final text always comes from one full pass after the microphone stops.
 * Partials are replaced, never concatenated, so the final text cannot duplicate them.
 */
import type { Stream, TranscribeModel } from "transcribe-cpp";

export interface Partial {
	committed: string;
	tentative: string;
}

export interface TakeOptions {
	language?: string;
	style: "clean" | "verbatim";
	partials: boolean;
	onPartial: () => void;
}

export interface Take {
	/** Mono 16 kHz samples, in order. Copied: capture buffers may be reused. */
	push(chunk: Float32Array): void;
	readonly partial: Partial | undefined;
	/** Final text of the whole take. Rejects with the abort reason when cancelled. */
	finish(all: Float32Array, signal: AbortSignal): Promise<string>;
	/** Stops background work; safe to call at any time, more than once. */
	cancel(): void;
}

type Lib = typeof import("transcribe-cpp");
let lib: Promise<Lib> | undefined;
/** Loaded on first use: the native library is large and pi should start without it. */
export function transcribeLib(): Promise<Lib> {
	lib ??= import("transcribe-cpp");
	return lib;
}

export class Engine {
	private loading: Promise<TranscribeModel> | undefined;
	private model: TranscribeModel | undefined;

	readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	load(): Promise<TranscribeModel> {
		this.loading ??= transcribeLib()
			.then((t) => t.TranscribeModel.load(this.path))
			.then((m) => (this.model = m))
			.catch((e) => {
				this.loading = undefined;
				throw e;
			});
		return this.loading;
	}

	get loaded(): TranscribeModel | undefined {
		return this.model;
	}

	dispose(): void {
		this.model?.dispose();
		this.model = undefined;
		this.loading = undefined;
	}
}

function runOptions(model: TranscribeModel, opts: Pick<TakeOptions, "language" | "style">, signal?: AbortSignal) {
	const language = opts.language && opts.language !== "auto" && model.capabilities.languages.some((l) => l === opts.language || l.startsWith(`${opts.language}-`))
		? opts.language
		: undefined;
	const style = model.supports("transcript_style") ? opts.style : undefined;
	return { ...(language ? { language } : {}), ...(style ? { transcriptStyle: style } : {}), ...(signal ? { signal } : {}) };
}

/** Longest common prefix of two texts, in whole words. */
export function agreedPrefix(a: string, b: string): string {
	const x = a.split(/\s+/).filter(Boolean);
	const y = b.split(/\s+/).filter(Boolean);
	let n = 0;
	while (n < x.length && n < y.length && x[n] === y[n]) n++;
	return x.slice(0, n).join(" ");
}

function concat(chunks: readonly Float32Array[], total: number): Float32Array {
	const out = new Float32Array(total);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.length;
	}
	return out;
}

const SAMPLE_RATE = 16000;
/**
 * Leading silence given to the model before the take: some streaming models (Nemotron)
 * drop the first word when speech starts at the very first sample.
 */
const LEAD_IN = new Float32Array(Math.round(SAMPLE_RATE * 0.4));
const withLeadIn = (pcm: Float32Array) => {
	const out = new Float32Array(LEAD_IN.length + pcm.length);
	out.set(pcm, LEAD_IN.length);
	return out;
};
/** Re-transcribe a batch take at most this often, and only after this much new audio. */
const PARTIAL_EVERY_MS = 700;
const PARTIAL_MIN_NEW_MS = 350;
/** Too little audio makes models guess; wait for this much before the first preview pass. */
const PARTIAL_FIRST_MS = 1000;
/** Rolling partials stop past this; the final pass still covers everything. */
const PARTIAL_MAX_AUDIO_MS = 45_000;
/** Feed the stream in ~160 ms pieces: each feed is a native compute dispatch. */
const STREAM_FEED_SAMPLES = 2560;

export async function createTake(engine: Engine, opts: TakeOptions): Promise<Take> {
	const model = await engine.load();
	if (model.capabilities.supportsStreaming && opts.partials) return streamingTake(model, opts);
	return batchTake(model, opts);
}

/** Transcribes a whole take in one pass (retry, and batch finals). Long audio is split at quiet points. */
export async function transcribeAll(engine: Engine, pcm: Float32Array, opts: Pick<TakeOptions, "language" | "style">, signal: AbortSignal): Promise<string> {
	return runAll(await engine.load(), pcm, opts, signal);
}

async function runAll(model: TranscribeModel, pcm: Float32Array, opts: Pick<TakeOptions, "language" | "style">, signal: AbortSignal): Promise<string> {
	const max = model.capabilities.maxAudioMs > 0 ? Math.floor((model.capabilities.maxAudioMs / 1000) * SAMPLE_RATE) : Infinity;
	const texts: string[] = [];
	for (const [i, part] of splitForModel(pcm, Math.min(max, 30 * SAMPLE_RATE)).entries()) {
		signal.throwIfAborted();
		const r = await model.transcribe(i === 0 ? withLeadIn(part) : part, runOptions(model, opts, signal));
		texts.push(r.text.trim());
	}
	return texts.filter(Boolean).join(" ");
}

/** Splits at the quietest 100 ms window inside the last third of each `max`-sample span. */
export function splitForModel(pcm: Float32Array, max: number): Float32Array[] {
	if (pcm.length <= max) return [pcm];
	const parts: Float32Array[] = [];
	let start = 0;
	const win = SAMPLE_RATE / 10;
	while (pcm.length - start > max) {
		let best = start + max;
		let bestEnergy = Infinity;
		for (let at = start + Math.floor((max * 2) / 3); at + win <= start + max; at += win) {
			let e = 0;
			for (let i = at; i < at + win; i++) e += pcm[i]! * pcm[i]!;
			if (e < bestEnergy) {
				bestEnergy = e;
				best = at + win / 2;
			}
		}
		parts.push(pcm.subarray(start, best));
		start = best;
	}
	parts.push(pcm.subarray(start));
	return parts;
}

function batchTake(model: TranscribeModel, opts: TakeOptions): Take {
	const chunks: Float32Array[] = [];
	let total = 0;
	let partial: Partial | undefined;
	let previous = "";
	let lastSamples = 0;
	let lastAt = 0;
	let running: Promise<void> | undefined;
	let abort: AbortController | undefined;
	let closed = false;
	let timer: ReturnType<typeof setInterval> | undefined;

	const tick = () => {
		if (closed || running || !opts.partials) return;
		const now = Date.now();
		if (now - lastAt < PARTIAL_EVERY_MS) return;
		if ((total - lastSamples) / SAMPLE_RATE < PARTIAL_MIN_NEW_MS / 1000) return;
		if (total / SAMPLE_RATE > PARTIAL_MAX_AUDIO_MS / 1000) return;
		if (total / SAMPLE_RATE < PARTIAL_FIRST_MS / 1000) return;
		lastAt = now;
		lastSamples = total;
		const pcm = withLeadIn(concat(chunks, total));
		abort = new AbortController();
		running = model
			.transcribe(pcm, runOptions(model, opts, abort.signal))
			.then((r) => {
				if (closed) return;
				const text = r.text.trim();
				const committed = agreedPrefix(previous, text);
				const tentative = text.split(/\s+/).filter(Boolean).slice(committed ? committed.split(" ").length : 0).join(" ");
				previous = text;
				partial = { committed, tentative };
				opts.onPartial();
			})
			.catch(() => {
				// A failed or aborted preview pass is not an error: the final pass decides.
			})
			.finally(() => {
				running = undefined;
				abort = undefined;
			});
	};
	if (opts.partials) {
		timer = setInterval(tick, 100);
		timer.unref?.();
	}

	return {
		push(chunk) {
			if (closed) return;
			chunks.push(new Float32Array(chunk));
			total += chunk.length;
		},
		get partial() {
			return partial;
		},
		async finish(all, signal) {
			closed = true;
			if (timer) clearInterval(timer);
			abort?.abort();
			await running; // one compute per model: let the preview pass unwind first
			return runAll(model, all, opts, signal);
		},
		cancel() {
			closed = true;
			if (timer) clearInterval(timer);
			abort?.abort();
		},
	};
}

async function streamingTake(model: TranscribeModel, opts: TakeOptions): Promise<Take> {
	const session = model.createSession();
	let stream: Stream;
	try {
		stream = await session.stream({ ...runOptions(model, opts), commitPolicy: "stable_prefix" });
	} catch (e) {
		session.dispose();
		throw e;
	}
	let partial: Partial | undefined;
	let pending: Float32Array[] = [LEAD_IN];
	let pendingSamples = LEAD_IN.length;
	let queue: Promise<void> = Promise.resolve();
	let failure: unknown;
	let closed = false;

	const feed = (pcm: Float32Array) => {
		queue = queue.then(async () => {
			if (closed || failure) return;
			try {
				const update = await stream.feed(pcm);
				if (closed) return;
				if (update.committedChanged || update.tentativeChanged) {
					const t = stream.text;
					partial = { committed: t.committed.trim(), tentative: t.tentative.trim() };
					opts.onPartial();
				}
			} catch (e) {
				failure = e;
			}
		});
	};
	const flushPending = () => {
		if (!pendingSamples) return;
		feed(concat(pending, pendingSamples));
		pending = [];
		pendingSamples = 0;
	};
	const close = () => {
		closed = true;
		stream.reset(); // safe while a feed is in flight: teardown is deferred natively
		session.dispose();
	};

	return {
		push(chunk) {
			if (closed) return;
			pending.push(new Float32Array(chunk));
			pendingSamples += chunk.length;
			if (pendingSamples >= STREAM_FEED_SAMPLES) flushPending();
		},
		get partial() {
			return partial;
		},
		async finish(all, signal) {
			flushPending();
			const onAbort = () => close();
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				await queue;
				signal.throwIfAborted();
				if (failure) {
					// The stream broke mid-take: the whole recording still exists, use one batch pass.
					close();
					return runAll(model, all, opts, signal);
				}
				await stream.finalize();
				signal.throwIfAborted();
				const text = (stream.snapshot.text ?? `${stream.text.committed} ${stream.text.tentative}`).trim();
				return text;
			} finally {
				signal.removeEventListener("abort", onAbort);
				if (!closed) close();
			}
		},
		cancel() {
			if (!closed) close();
		},
	};
}
