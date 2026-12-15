/**
 * Long takes are transcribed in chunks cut at real pauses (~30 s, never over 40 s), each
 * decoded while the user keeps talking, so stopping a long dictation only waits for the
 * last chunk. Models that window long audio themselves get the whole take.
 *
 * Ported from Pi Voice (MIT, github.com/earendil-works/pi-voice; notice in THIRD_PARTY_NOTICES.md, src/chunking.ts):
 * Silero's get_speech_timestamps segmentation, cut candidates in the middle of pauses,
 * and the greedy cut plan. `ChunkedTranscriber` additionally exposes the open chunk and
 * the text decoded so far, for live provisional text.
 */
import { FRAME, SAMPLE_RATE as RATE } from "./vad.ts";

const TARGET_SECONDS = 30;
export const MAX_CHUNK_SAMPLES = 40 * RATE;
const MIN_CHUNK = 5 * RATE;
// Live, a cut is final only once MIN_CHUNK past its window is scored: live cuts then match the offline plan.
const LOOKAHEAD = MIN_CHUNK;

const THRESHOLD = 0.5;
const NEG_THRESHOLD = THRESHOLD - 0.15;
const MIN_SPEECH = (250 * RATE) / 1000;
const MIN_SILENCE = (100 * RATE) / 1000;
const SPEECH_PAD = (30 * RATE) / 1000;

export type SpeechSegment = { start: number; end: number };

/** Speech segments (samples) from per-frame Silero probabilities, without a maximum length. */
export function speechSegments(probs: ArrayLike<number>, samples: number): SpeechSegment[] {
	const segments: SpeechSegment[] = [];
	let triggered = false;
	let start = 0;
	let tempEnd = 0;
	for (let i = 0; i < probs.length; i++) {
		const prob = probs[i]!;
		const at = i * FRAME;
		if (prob >= THRESHOLD && tempEnd !== 0) tempEnd = 0;
		if (prob >= THRESHOLD && !triggered) {
			triggered = true;
			start = at;
			continue;
		}
		if (prob < NEG_THRESHOLD && triggered) {
			if (tempEnd === 0) tempEnd = at;
			if (at - tempEnd < MIN_SILENCE) continue;
			if (tempEnd - start > MIN_SPEECH) segments.push({ start, end: tempEnd });
			triggered = false;
			tempEnd = 0;
		}
	}
	if (triggered && samples - start > MIN_SPEECH) segments.push({ start, end: samples });
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i]!;
		if (i === 0) segment.start = Math.max(0, segment.start - SPEECH_PAD);
		const next = segments[i + 1];
		if (!next) {
			segment.end = Math.min(samples, segment.end + SPEECH_PAD);
			continue;
		}
		const silence = next.start - segment.end;
		const pad = silence < 2 * SPEECH_PAD ? Math.floor(silence / 2) : SPEECH_PAD;
		segment.end = Math.min(samples, segment.end + pad);
		next.start = Math.max(0, next.start - pad);
	}
	return segments;
}

export type CutCandidate = { cut: number; gapSeconds: number };

/** One candidate in the middle of each pause, lead-in and tail included. */
export function cutCandidates(segments: readonly SpeechSegment[], samples: number): CutCandidate[] {
	const candidates: CutCandidate[] = [];
	let silenceStart = 0;
	for (const { start, end } of [...segments, { start: samples, end: samples }]) {
		if (start > silenceStart) candidates.push({ cut: Math.floor((silenceStart + start) / 2), gapSeconds: (start - silenceStart) / RATE });
		silenceStart = Math.max(silenceStart, end);
	}
	return candidates;
}

/**
 * Greedy, left to right: each cut is the best-scoring pause 5–40 s after the previous one,
 * preferring long pauses near 30 s that leave at least 5 s after them. With no pause, a hard
 * cut at 40 s (or halfway when that would leave under 5 s). 40 s or less is never cut.
 */
export function planCuts(candidates: readonly CutCandidate[], samples: number, from = 0): number[] {
	const cuts: number[] = [];
	let start = from;
	let first = 0;
	while (samples - start > MAX_CHUNK_SAMPLES) {
		while (first < candidates.length && candidates[first]!.cut < start + MIN_CHUNK) first++;
		let best: number | undefined;
		let bestScore = -Infinity;
		let fallback: number | undefined;
		let fallbackScore = -Infinity;
		for (let i = first; i < candidates.length && candidates[i]!.cut <= start + MAX_CHUNK_SAMPLES; i++) {
			const { cut, gapSeconds } = candidates[i]!;
			const position = (cut - start) / RATE;
			const score = Math.min(gapSeconds, 1) - (position > TARGET_SECONDS ? 0.1 * (position - TARGET_SECONDS) : 0.05 * (TARGET_SECONDS - position));
			if (samples - cut >= MIN_CHUNK && score > bestScore) {
				best = cut;
				bestScore = score;
			}
			if (score > fallbackScore) {
				fallback = cut;
				fallbackScore = score;
			}
		}
		const hardCut = samples - start < MAX_CHUNK_SAMPLES + MIN_CHUNK ? start + Math.floor((samples - start) / 2) : start + MAX_CHUNK_SAMPLES;
		start = best ?? fallback ?? hardCut;
		cuts.push(start);
	}
	return cuts;
}

// Scripts written without spaces between words, and CJK punctuation.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\u3000-\u303f\uff00-\uffef]/u;

/** Chunk texts in order: a space between two chunks unless either side is unspaced script. */
export function joinTranscripts(texts: readonly string[]): string {
	let joined = "";
	let last: string | undefined;
	for (const raw of texts) {
		const text = raw.trim();
		if (!text) continue;
		if (last !== undefined && !UNSPACED.test(last) && !UNSPACED.test(String.fromCodePoint(text.codePointAt(0)!))) joined += " ";
		joined += text;
		last = Array.from(text).at(-1);
	}
	return joined;
}

export type ChunkDecoder = (chunk: Float32Array) => Promise<string>;

/**
 * Buffers speech and its probabilities and decodes it in chunks, in order, one at a time.
 * Pushed live, each chunk is decoded as soon as its cut is certain; `finish` cuts and
 * decodes the rest. `chunked: false` decodes the whole take in one piece.
 */
export class ChunkedTranscriber {
	private audio = new Float32Array(0);
	private length = 0;
	private readonly probs: number[] = [];
	private scored: boolean;
	private start = 0;
	private readonly texts: string[] = [];
	private decodedCount = 0;
	private decoding: Promise<void> = Promise.resolve();
	private failure: { error: unknown } | undefined;
	private readonly decode: ChunkDecoder;
	private readonly onDecoded: () => void;

	constructor(decode: ChunkDecoder, options: { chunked: boolean; onDecoded?: () => void }) {
		this.decode = decode;
		this.scored = options.chunked;
		this.onDecoded = options.onDecoded ?? (() => {});
	}

	get samples(): number {
		return this.length;
	}

	/** Audio not yet assigned to a chunk (what a live preview pass should look at). */
	get openAudio(): Float32Array {
		return this.audio.subarray(this.start, this.length);
	}

	/** Text of the leading chunks already decoded, in order. */
	get decodedText(): string {
		return joinTranscripts(this.texts.slice(0, this.decodedCount));
	}

	/** True while every committed chunk is decoded (nothing queued ahead of a preview pass). */
	get caughtUp(): boolean {
		return this.decodedCount === this.texts.length;
	}

	/** `probs` scores each whole FRAME-sample frame of `pcm`, in order. */
	push(pcm: Float32Array, probs?: readonly number[]): void {
		if (pcm.length === 0) return;
		this.trackScores(pcm.length, probs);
		this.append(pcm);
		if (!this.scored || this.length - this.start <= MAX_CHUNK_SAMPLES + LOOKAHEAD) return;
		const segments = speechSegments(this.probs, this.length);
		if (segments.at(-1)?.end !== this.length) return; // a pause still open moves its midpoint
		for (const cut of planCuts(cutCandidates(segments, this.length), this.length, this.start)) {
			if (this.length - this.start <= MAX_CHUNK_SAMPLES + LOOKAHEAD) break;
			this.commit(cut);
		}
	}

	async finish(): Promise<string> {
		const samples = this.length;
		const cuts = this.scored ? planCuts(cutCandidates(speechSegments(this.probs, samples), samples), samples, this.start) : [];
		for (const cut of cuts) this.commit(cut);
		if (samples > this.start || this.texts.length === 0) this.commit(samples);
		await this.decoding;
		if (this.failure) throw this.failure.error;
		return joinTranscripts(this.texts);
	}

	/** Settles once no chunk is decoding; never rejects. */
	idle(): Promise<void> {
		return this.decoding;
	}

	private trackScores(samples: number, probs: readonly number[] | undefined): void {
		if (!this.scored) return;
		const aligned = this.length % FRAME === 0 && probs !== undefined && (probs.length === Math.floor(samples / FRAME) || probs.length === Math.ceil(samples / FRAME));
		if (aligned) {
			for (const p of probs) this.probs.push(p);
			return;
		}
		this.scored = false; // no more cuts: the rest is decoded in one piece
	}

	private append(pcm: Float32Array): void {
		if (this.length + pcm.length > this.audio.length) {
			const grown = new Float32Array(Math.max(this.length + pcm.length, this.audio.length * 2, RATE * 60));
			grown.set(this.audio.subarray(0, this.length));
			this.audio = grown;
		}
		this.audio.set(pcm, this.length);
		this.length += pcm.length;
	}

	private commit(end: number): void {
		const index = this.texts.length;
		const chunk = this.audio.subarray(this.start, end);
		this.start = end;
		this.texts.push("");
		this.decoding = this.decoding.then(async () => {
			if (this.failure) return;
			try {
				this.texts[index] = await this.decode(chunk);
				this.decodedCount = index + 1;
				this.onDecoded();
			} catch (error) {
				this.failure = { error };
			}
		});
	}
}
