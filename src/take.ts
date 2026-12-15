/**
 * One dictation take on a provider. Speech (already filtered by the VAD) arrives with its
 * frame probabilities; the provisional text is always real provider output:
 *
 * - native streaming providers report committed (stable) + tentative (mutable) text;
 * - batch providers get chunks cut at pauses, decoded while the user keeps talking; the
 *   decoded chunks are committed text. Local providers also re-transcribe the open chunk
 *   about every 0.7 s and keep the words two passes agree on (LocalAgreement-2); remote
 *   ones do not, since every pass would be a paid request.
 *
 * Partials are replaced, never concatenated, so the final text cannot duplicate them.
 */
import { ChunkedTranscriber, joinTranscripts } from "./chunking.ts";
import type { DecodeOptions, NativeStream, Partial, Provider } from "./providers.ts";
import type { Vad } from "./vad.ts";
import { SAMPLE_RATE } from "./vad.ts";

export interface Take {
	push(pcm: Float32Array, probs?: readonly number[]): void;
	readonly partial: Partial | undefined;
	/** The whole take's text. Rejects with the abort reason when `signal` aborts. */
	finish(signal: AbortSignal): Promise<string>;
	/** Stops all work; safe any time, more than once. */
	cancel(): void;
}

export interface TakeOptions extends DecodeOptions {
	partials: boolean;
	onPartial(): void;
}

const PREVIEW_EVERY_MS = 700;
const PREVIEW_MIN_NEW_MS = 350;
/** Too little audio makes models guess; wait for this much before the first preview pass. */
const PREVIEW_FIRST_MS = 1000;
const PREVIEW_MAX_MS = 45_000;

const words = (s: string) => s.split(/\s+/).filter(Boolean);
/** Compared without case or punctuation: "zone." and "zone" are the same word. */
const norm = (w: string) => w.toLocaleLowerCase().replace(/[\p{P}\p{S}]+/gu, "");

/** Number of leading words two hypotheses agree on. */
export function agreedWords(a: readonly string[], b: readonly string[]): number {
	let n = 0;
	while (n < a.length && n < b.length && norm(a[n]!) === norm(b[n]!)) n++;
	return n;
}

/**
 * LocalAgreement-2 over successive passes: words two passes agree on become committed and
 * are never taken back; the rest of the newest pass is tentative.
 */
export class Agreement {
	private committed: string[] = [];
	private previous: string[] = [];

	update(text: string): Partial {
		const next = words(text);
		const agreed = agreedWords(this.previous, next);
		if (agreed > this.committed.length && agreedWords(this.committed, next) >= this.committed.length) {
			this.committed = next.slice(0, agreed); // the newest pass's spelling and punctuation
		}
		this.previous = next;
		const tail = agreedWords(this.committed, next) >= this.committed.length ? next.slice(this.committed.length) : next.slice(Math.min(this.committed.length, next.length));
		return { committed: this.committed.join(" "), tentative: tail.join(" ") };
	}
}

export async function createTake(provider: Provider, opts: TakeOptions): Promise<Take> {
	if (provider.streaming && opts.partials && provider.openStream) return streamingTake(await provider.openStream(opts, opts.onPartial));
	return chunkedTake(provider, opts);
}

function streamingTake(stream: NativeStream): Take {
	return {
		push: (pcm) => stream.push(pcm),
		get partial() {
			return stream.partial;
		},
		finish: (signal) => stream.finish(signal),
		cancel: () => stream.cancel(),
	};
}

function chunkedTake(provider: Provider, opts: TakeOptions): Take {
	const abort = new AbortController();
	const transcriber = new ChunkedTranscriber((chunk) => provider.decode(chunk, opts, abort.signal), {
		chunked: !provider.wholeAudio,
		onDecoded: opts.onPartial,
	});
	const previews = opts.partials && provider.livePreviews;
	let openStart = 0;
	let agreement = new Agreement();
	let preview: Partial = { committed: "", tentative: "" };
	/** The open chunk the preview belongs to: once that chunk is cut, its decoded text replaces it. */
	let previewStart = -1;
	/** The last preview of a chunk just cut, shown until that chunk's decoded text arrives. */
	let bridge = "";
	let lastSamples = 0;
	let lastAt = 0;
	let running: Promise<void> | undefined;
	let previewAbort: AbortController | undefined;
	let closed = false;
	const timer = previews ? setInterval(tick, 100) : undefined;
	// Not caught up = a cut chunk is still decoding (the tick waits for it); notice cuts anyway.
	const noticeCut = () => {
		const start = transcriber.samples - transcriber.openAudio.length;
		if (start !== openStart && previewStart >= 0) {
			openStart = start;
			bridge = `${preview.committed} ${preview.tentative}`.trim();
			agreement = new Agreement();
			preview = { committed: "", tentative: "" };
			previewStart = -1;
			lastSamples = 0;
		}
	};
	timer?.unref?.();

	function tick() {
		if (closed || running || !transcriber.caughtUp) return;
		const open = transcriber.openAudio;
		const start = transcriber.samples - open.length;
		if (start !== openStart) {
			// A chunk was cut: the preview starts over on the new one; the old preview bridges
			// the gap until the cut chunk's decoded text arrives.
			openStart = start;
			bridge = previewStart >= 0 ? `${preview.committed} ${preview.tentative}`.trim() : "";
			agreement = new Agreement();
			preview = { committed: "", tentative: "" };
			previewStart = -1;
			lastSamples = 0;
		}
		const now = Date.now();
		if (now - lastAt < PREVIEW_EVERY_MS) return;
		if (open.length < (PREVIEW_FIRST_MS / 1000) * SAMPLE_RATE || open.length > (PREVIEW_MAX_MS / 1000) * SAMPLE_RATE) return;
		if (open.length - lastSamples < (PREVIEW_MIN_NEW_MS / 1000) * SAMPLE_RATE) return;
		lastAt = now;
		lastSamples = open.length;
		const pcm = open.slice(); // the transcriber's buffer may move while this runs
		previewAbort = new AbortController();
		running = provider
			.decode(pcm, opts, previewAbort.signal)
			.then((text) => {
				if (closed || transcriber.samples - transcriber.openAudio.length !== start) return;
				preview = agreement.update(text);
				previewStart = start;
				opts.onPartial();
			})
			.catch(() => {
				// A failed or aborted preview is not an error: the final pass decides.
			})
			.finally(() => {
				running = undefined;
				previewAbort = undefined;
			});
	}

	const stopPreviews = async () => {
		closed = true;
		if (timer) clearInterval(timer);
		previewAbort?.abort();
		await running; // one compute per local model: let the preview pass unwind first
	};

	return {
		push: (pcm, probs) => {
			transcriber.push(pcm, probs);
			if (previews) noticeCut();
		},
		get partial() {
			// A preview only counts for the chunk that is still open; a cut chunk speaks through
			// its decoded text, bridged by its last preview while it decodes.
			const current = previewStart === transcriber.samples - transcriber.openAudio.length && transcriber.openAudio.length > 0;
			const p = current ? preview : { committed: "", tentative: "" };
			const pending = transcriber.caughtUp ? "" : bridge;
			if (transcriber.caughtUp) bridge = "";
			const committed = joinTranscripts([transcriber.decodedText, pending, p.committed]);
			return committed || p.tentative ? { committed, tentative: p.tentative } : undefined;
		},
		async finish(signal) {
			const onAbort = () => abort.abort(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				await stopPreviews();
				signal.throwIfAborted();
				return await transcriber.finish();
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		},
		cancel() {
			void stopPreviews();
			abort.abort();
		},
	};
}

/** One full pass over saved speech (retry): VAD scores cut it at pauses like a live take. */
export async function transcribeAll(provider: Provider, vad: Vad, audio: Float32Array, opts: DecodeOptions, signal: AbortSignal): Promise<string> {
	const probs = provider.wholeAudio ? undefined : await vad.scoreClip(audio, signal).catch(() => undefined);
	signal.throwIfAborted();
	const transcriber = new ChunkedTranscriber((chunk) => provider.decode(chunk, opts, signal), { chunked: probs !== undefined });
	transcriber.push(audio, probs);
	return transcriber.finish();
}
