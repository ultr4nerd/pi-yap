/**
 * Transcription providers. pi-yap talks to all of them the same way; what differs is
 * where audio goes and what has to be ready first:
 *
 *   local    transcribe.cpp on this machine; a model file to download; native streaming
 *            models report partial text while you speak
 *   openai   OpenAI's /audio/transcriptions          (audio leaves the machine)
 *   groq     Groq's OpenAI-compatible endpoint        (audio leaves the machine)
 *   custom   any OpenAI-compatible server: whisper.cpp's server, speaches, LocalAI…
 *
 * Keys are never stored by pi-yap: they come from pi's own credentials for that provider,
 * or from an environment variable.
 */
import type { Stream, TranscribeModel } from "transcribe-cpp";
import { type Engine, languageFor } from "./engine.ts";
import type { ModelEntry } from "./models.ts";
import type { Missing } from "./setup.ts";
import { SAMPLE_RATE } from "./vad.ts";

export interface Partial {
	committed: string;
	tentative: string;
}

export interface DecodeOptions {
	/** Setting: "auto" or a language code. */
	language: string;
	/** Preferred languages, for models that cannot detect the language themselves. */
	languages: readonly string[];
	style: "clean" | "verbatim";
}

/** A provider's own live stream (local streaming models). */
export interface NativeStream {
	push(pcm: Float32Array): void;
	readonly partial: Partial | undefined;
	finish(signal: AbortSignal): Promise<string>;
	cancel(): void;
}

export interface Provider {
	/** Stable identity, e.g. "local:cohere-transcribe-2.0-nano" or "openai:gpt-4o-mini-transcribe". */
	readonly key: string;
	readonly kind: "local" | "openai" | "groq" | "custom";
	readonly name: string;
	/** Audio is sent to another machine. */
	readonly remote: boolean;
	readonly needsDownload: boolean;
	/** Reports partial text natively while audio arrives. */
	readonly streaming: boolean;
	/** Windows long audio itself: send the whole take instead of chunks. */
	readonly wholeAudio: boolean;
	/** Re-transcribing the open chunk for live text is cheap enough (local only: no per-call cost). */
	readonly livePreviews: boolean;
	/** Why it cannot be used right now (sync: credentials are looked up by `refresh`). */
	missing(): Missing | undefined;
	/** Re-reads credentials / files. */
	refresh(): Promise<void>;
	/** Loads the model or checks the credentials (setup "preparing"). */
	prepare(signal: AbortSignal): Promise<void>;
	/** Transcribes one chunk of 16 kHz mono speech. */
	decode(pcm: Float32Array, opts: DecodeOptions, signal: AbortSignal): Promise<string>;
	openStream?(opts: DecodeOptions, onPartial: () => void): Promise<NativeStream>;
	dispose(): void;
}

/** Leading silence: some streaming models (Nemotron) drop the first word when speech starts at sample 0. */
const LEAD_IN = new Float32Array(Math.round(SAMPLE_RATE * 0.4));
const withLeadIn = (pcm: Float32Array) => {
	const out = new Float32Array(LEAD_IN.length + pcm.length);
	out.set(pcm, LEAD_IN.length);
	return out;
};

// ── local ──────────────────────────────────────────────────────────────────

/** Families that window long audio themselves (from Pi Voice's chunking policy). */
const HANDLES_LONG_AUDIO = (entry: ModelEntry) => entry.family === "whisper" || entry.id === "parakeet-ultra";

function runOptions(model: TranscribeModel, opts: DecodeOptions, signal?: AbortSignal) {
	const language = languageFor(model, opts.language, opts.languages);
	const style = model.supports("transcript_style") ? opts.style : undefined;
	// No timestamps: the default ("auto") computes the richest kind, which pi-yap never uses.
	return { timestamps: "none" as const, ...(language ? { language } : {}), ...(style ? { transcriptStyle: style } : {}), ...(signal ? { signal } : {}) };
}

export class LocalProvider implements Provider {
	readonly kind = "local" as const;
	readonly remote = false;
	readonly needsDownload = true;
	readonly livePreviews = true;
	readonly entry: ModelEntry;
	private readonly engine: () => Engine;
	private readonly installed: () => boolean;

	constructor(entry: ModelEntry, engine: () => Engine, installed: () => boolean) {
		this.entry = entry;
		this.engine = engine;
		this.installed = installed;
	}

	get key() {
		return `local:${this.entry.id}`;
	}
	get name() {
		return this.entry.name;
	}
	get streaming() {
		return this.entry.streaming;
	}
	get wholeAudio() {
		return HANDLES_LONG_AUDIO(this.entry);
	}

	missing(): Missing | undefined {
		return this.installed() ? undefined : "not-downloaded";
	}

	async refresh(): Promise<void> {}

	async prepare(signal: AbortSignal): Promise<void> {
		// Loading runs on a worker and cannot be interrupted; cancelling stops waiting for it.
		await Promise.race([
			this.engine().load(),
			new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
		]);
	}

	async decode(pcm: Float32Array, opts: DecodeOptions, signal: AbortSignal): Promise<string> {
		const model = await this.engine().load();
		signal.throwIfAborted();
		const r = await model.transcribe(withLeadIn(pcm), runOptions(model, opts, signal));
		return r.text.trim();
	}

	async openStream(opts: DecodeOptions, onPartial: () => void): Promise<NativeStream> {
		const model = await this.engine().load();
		const session = model.createSession();
		let stream: Stream;
		try {
			stream = await session.stream({ ...runOptions(model, opts), commitPolicy: "stable_prefix" });
		} catch (e) {
			session.dispose();
			throw e;
		}
		return nativeStream(model, session, stream, opts, onPartial);
	}

	dispose(): void {}
}

/** Feed the stream in ~160 ms pieces: each feed is a native compute dispatch. */
const STREAM_FEED_SAMPLES = 2560;

function nativeStream(model: TranscribeModel, session: { dispose(): void }, stream: Stream, opts: DecodeOptions, onPartial: () => void): NativeStream {
	let partial: Partial | undefined;
	let pending: Float32Array[] = [LEAD_IN];
	let pendingSamples = LEAD_IN.length;
	let queue: Promise<void> = Promise.resolve();
	let failure: unknown;
	let closed = false;
	const all: Float32Array[] = [];
	const feed = (pcm: Float32Array) => {
		queue = queue.then(async () => {
			if (closed || failure) return;
			try {
				const update = await stream.feed(pcm);
				if (closed) return;
				if (update.committedChanged || update.tentativeChanged) {
					const t = stream.text;
					partial = { committed: t.committed.trim(), tentative: t.tentative.trim() };
					onPartial();
				}
			} catch (e) {
				failure = e;
			}
		});
	};
	const flush = () => {
		if (!pendingSamples) return;
		const out = new Float32Array(pendingSamples);
		let at = 0;
		for (const p of pending) {
			out.set(p, at);
			at += p.length;
		}
		feed(out);
		pending = [];
		pendingSamples = 0;
	};
	const close = () => {
		closed = true;
		stream.reset(); // safe while a feed is in flight: teardown is deferred natively
		session.dispose();
	};
	return {
		push(pcm) {
			if (closed) return;
			all.push(pcm);
			pending.push(pcm);
			pendingSamples += pcm.length;
			if (pendingSamples >= STREAM_FEED_SAMPLES) flush();
		},
		get partial() {
			return partial;
		},
		async finish(signal) {
			flush();
			const onAbort = () => close();
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				await queue;
				signal.throwIfAborted();
				if (failure) {
					// The stream broke mid-take: the speech still exists, decode it in one pass.
					close();
					const pcm = new Float32Array(all.reduce((n, p) => n + p.length, 0));
					let at = 0;
					for (const p of all) {
						pcm.set(p, at);
						at += p.length;
					}
					const r = await model.transcribe(withLeadIn(pcm), runOptions(model, opts, signal));
					return r.text.trim();
				}
				await stream.finalize();
				signal.throwIfAborted();
				return (stream.snapshot.text ?? `${stream.text.committed} ${stream.text.tentative}`).trim();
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

// ── OpenAI-compatible ──────────────────────────────────────────────────────

export interface RemotePreset {
	kind: "openai" | "groq";
	label: string;
	baseUrl: string;
	models: readonly string[];
	/** pi's credential provider id, then this environment variable. */
	piProvider: string;
	env: string;
	/**
	 * What an API key looks like. pi can hold a subscription login (OAuth) for the same
	 * provider: that token is never an API key and must not be sent as one.
	 */
	keyPattern: RegExp;
}

export const PRESETS: readonly RemotePreset[] = [
	{ kind: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", models: ["gpt-4o-mini-transcribe", "gpt-4o-transcribe", "whisper-1"], piProvider: "openai", env: "OPENAI_API_KEY", keyPattern: /^sk-/ },
	{ kind: "groq", label: "Groq", baseUrl: "https://api.groq.com/openai/v1", models: ["whisper-large-v3-turbo", "whisper-large-v3"], piProvider: "groq", env: "GROQ_API_KEY", keyPattern: /^gsk_/ },
];

export interface RemoteConfig {
	kind: "openai" | "groq" | "custom";
	label: string;
	baseUrl: string;
	model: string;
	/** Environment variable holding the key (custom servers may need none). */
	apiKeyEnv?: string;
	piProvider?: string;
	/** Only pi credentials matching this are used (see RemotePreset.keyPattern). */
	keyPattern?: RegExp;
	keyRequired: boolean;
}

/** pi's stored key for a provider (its /login or auth.json), if pi has one. */
export type KeyLookup = (piProvider: string) => Promise<string | undefined>;

export class RemoteProvider implements Provider {
	readonly needsDownload = false;
	readonly streaming = false;
	readonly wholeAudio = false;
	readonly livePreviews = false;
	readonly config: RemoteConfig;
	private key_: string | undefined;
	private checked = false;
	/** pi has a credential for this provider that is not an API key (a subscription login). */
	piLoginOnly = false;
	private readonly lookup: KeyLookup;
	private readonly fetchImpl: typeof fetch;

	constructor(config: RemoteConfig, lookup: KeyLookup, fetchImpl: typeof fetch = fetch) {
		this.config = config;
		this.lookup = lookup;
		this.fetchImpl = fetchImpl;
	}

	get kind() {
		return this.config.kind;
	}
	/** Audio leaves this machine for another one (a server on this machine or the LAN is not counted as cloud). */
	get remote() {
		return !isLocalUrl(this.config.baseUrl);
	}
	get key() {
		return `${this.config.kind}:${this.config.model}`;
	}
	get name() {
		return `${this.config.label} · ${this.config.model}`;
	}

	/** Where the key comes from, for /yap status (never the key itself). */
	get keySource(): string {
		if (!this.config.keyRequired && !this.key_) return "no key";
		if (this.config.apiKeyEnv && process.env[this.config.apiKeyEnv]) return `$${this.config.apiKeyEnv}`;
		if (this.key_) return `pi credentials (${this.config.piProvider})`;
		return this.piLoginOnly ? `missing: pi's ${this.config.piProvider} login is a subscription, not an API key` : "missing";
	}

	missing(): Missing | undefined {
		if (!this.checked) return undefined; // refresh() decides; until then do not block
		return this.config.keyRequired && !this.key_ ? "credentials" : undefined;
	}

	async refresh(): Promise<void> {
		const env = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv]?.trim() : undefined;
		let key = env || undefined;
		this.piLoginOnly = false;
		if (!key && this.config.piProvider) {
			const fromPi = (await this.lookup(this.config.piProvider).catch(() => undefined))?.trim();
			if (fromPi && (!this.config.keyPattern || this.config.keyPattern.test(fromPi))) key = fromPi;
			else if (fromPi) this.piLoginOnly = true;
		}
		this.key_ = key;
		this.checked = true;
	}

	private headers(): Record<string, string> {
		return this.key_ ? { authorization: `Bearer ${this.key_}` } : {};
	}

	/**
	 * Proves it works end to end: a real transcription of half a second of silence (a
	 * negligible request). Listing models is not enough: a key can list models and still
	 * not be allowed to transcribe.
	 */
	async prepare(signal: AbortSignal): Promise<void> {
		await this.refresh();
		if (this.config.keyRequired && !this.key_) {
			const hint = this.piLoginOnly ? ` (pi's ${this.config.piProvider} login is a subscription, which cannot transcribe)` : "";
			throw new Error(`no API key: set $${this.config.apiKeyEnv ?? "an API key"}${hint}`);
		}
		try {
			await this.decode(new Float32Array(SAMPLE_RATE / 2), { language: "auto", languages: [], style: "clean" }, signal);
		} catch (e) {
			const m = e instanceof Error ? e.message : String(e);
			if (/HTTP (401|403)/.test(m)) throw new Error(`${this.config.label} rejected the API key for transcription (${m.replace(/^.*?HTTP /, "HTTP ")})`);
			throw e;
		}
	}

	/** Never let the key reach a message, a log or the UI, even if a server echoes it back. */
	private redact(text: string): string {
		return this.key_ ? text.split(this.key_).join("[key]") : text;
	}

	async decode(pcm: Float32Array, opts: DecodeOptions, signal: AbortSignal): Promise<string> {
		try {
			return await this.request(pcm, opts, AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]));
		} catch (e) {
			if (signal.aborted) throw signal.reason ?? e; // cancelled by the user: not an error
			const err = e as Error & { cause?: { code?: string; message?: string } };
			if (err.name === "TimeoutError") throw new Error(`${this.config.label} did not answer in ${REQUEST_TIMEOUT_MS / 1000}s`);
			const cause = err.cause?.code ?? err.cause?.message;
			throw new Error(this.redact(err.message === "fetch failed" ? `${this.config.label} unreachable${cause ? ` (${cause})` : ""}` : err.message));
		}
	}

	private async request(pcm: Float32Array, opts: DecodeOptions, signal: AbortSignal): Promise<string> {
		const form = new FormData();
		form.append("file", new Blob([encodeWav(pcm)], { type: "audio/wav" }), "speech.wav");
		form.append("model", this.config.model);
		form.append("response_format", "json");
		const language = opts.language !== "auto" ? opts.language.split("-")[0] : undefined;
		if (language) form.append("language", language);
		const res = await this.fetchImpl(`${trimSlash(this.config.baseUrl)}/audio/transcriptions`, { method: "POST", headers: this.headers(), body: form, signal });
		if (!res.ok) {
			const detail = await res.text().catch(() => "");
			const message = /"message"\s*:\s*"([^"]+)"/.exec(detail)?.[1] ?? detail.slice(0, 160);
			throw new Error(`${this.config.label}: HTTP ${res.status}${message ? ` · ${message}` : ""}`);
		}
		const body = await res.text();
		let json: { text?: unknown };
		try {
			json = JSON.parse(body) as { text?: unknown };
		} catch {
			throw new Error(`${this.config.label} returned something that is not a transcription (${res.headers.get("content-type") ?? "no content type"})`);
		}
		if (typeof json.text !== "string") throw new Error(`${this.config.label} returned no text`);
		return json.text.trim();
	}

	dispose(): void {}
}

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** A request that gets no answer this long fails (with retry), instead of processing forever. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** Loopback and private-network addresses: a server there is not "the cloud". */
export function isLocalUrl(url: string): boolean {
	try {
		const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
		return host === "localhost" || host.endsWith(".local") || host === "::1" || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
	} catch {
		return false;
	}
}

/** 16 kHz mono PCM16 WAV: what every OpenAI-compatible server accepts. */
export function encodeWav(pcm: Float32Array): ArrayBuffer {
	const buf = new ArrayBuffer(44 + pcm.length * 2);
	const v = new DataView(buf);
	const ascii = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
	ascii(0, "RIFF");
	v.setUint32(4, 36 + pcm.length * 2, true);
	ascii(8, "WAVE");
	ascii(12, "fmt ");
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true); // PCM
	v.setUint16(22, 1, true); // mono
	v.setUint32(24, SAMPLE_RATE, true);
	v.setUint32(28, SAMPLE_RATE * 2, true);
	v.setUint16(32, 2, true);
	v.setUint16(34, 16, true);
	ascii(36, "data");
	v.setUint32(40, pcm.length * 2, true);
	for (let i = 0; i < pcm.length; i++) {
		const s = Math.max(-1, Math.min(1, pcm[i]!));
		v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
	}
	return buf;
}
