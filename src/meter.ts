/**
 * Signal meter: amplitude history of the live microphone, not volume, spectrum or progress.
 *
 * RMS is aggregated over ~100 ms windows, gated against an adaptive noise floor and
 * quantized to 0 (silence) … 4. Samples enter on the right; silence drains the history
 * as new empty samples push the old ones out.
 */
import { BLOCKS } from "./rail.ts";

export const WINDOW_MS = 100;
const MIN_FLOOR_DB = -65;
/**
 * No room is this noisy, but speech is louder: capping the floor here means someone who
 * talks without a pause from the first instant still lights the meter (and is not mistaken
 * for silence) before the first pause teaches the real floor.
 */
const MAX_FLOOR_DB = -45;
const FLOOR_WINDOWS = 30;

export interface MeterOptions {
	sampleRate: number;
	/** dB above the noise floor where the first level starts. */
	gateDb?: number;
	/** dB per level above the gate. */
	stepDb?: number;
	size?: number;
}

export class SignalMeter {
	readonly history: number[];
	private readonly windowSamples: number;
	private sumSquares = 0;
	private count = 0;
	/** Recent window levels (dBFS); the room's noise floor is their minimum. */
	private recent: number[] = [];
	private readonly gateDb: number;
	private readonly stepDb: number;
	private last = 0;
	/** Peak level seen in this take; lets callers tell "no speech" apart. */
	peak = 0;

	constructor(opts: MeterOptions) {
		this.windowSamples = Math.round((opts.sampleRate * WINDOW_MS) / 1000);
		this.gateDb = opts.gateDb ?? 10;
		this.stepDb = opts.stepDb ?? 7;
		this.history = Array(opts.size ?? BLOCKS).fill(0);
	}

	/** Feeds mono samples; returns true when at least one new history sample was produced. */
	push(samples: Float32Array): boolean {
		let produced = false;
		for (let i = 0; i < samples.length; i++) {
			const s = samples[i]!;
			this.sumSquares += s * s;
			if (++this.count >= this.windowSamples) {
				this.addWindow(Math.sqrt(this.sumSquares / this.count));
				this.sumSquares = 0;
				this.count = 0;
				produced = true;
			}
		}
		return produced;
	}

	private addWindow(rms: number): void {
		const db = 20 * Math.log10(Math.max(rms, 1e-7));
		this.recent.push(db);
		if (this.recent.length > FLOOR_WINDOWS) this.recent.shift();
		const above = db - this.noiseFloorDb - this.gateDb;
		let level = above < 0 ? 0 : Math.min(4, 1 + Math.floor(above / this.stepDb));
		// Moderate release: a level may fall at most one step per window.
		if (level < this.last - 1) level = this.last - 1;
		this.last = level;
		this.peak = Math.max(this.peak, level);
		this.history.push(level);
		this.history.shift();
	}

	/**
	 * The quietest window of the last ~3 s: speech always pauses within that span, so it
	 * does not lift the floor, while a noisier room is learned as soon as it is quiet.
	 * Digital silence (zeros) must not drag it below a real room, or ordinary room noise
	 * would then light the meter.
	 */
	get noiseFloorDb(): number {
		const quietest = this.recent.length ? Math.min(...this.recent) : MIN_FLOOR_DB;
		return Math.min(MAX_FLOOR_DB, Math.max(MIN_FLOOR_DB, quietest));
	}
}
