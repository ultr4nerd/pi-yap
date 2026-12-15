/**
 * transcribe.cpp, loaded lazily: the native library is large and pi should start without it.
 */
import type { TranscribeModel } from "transcribe-cpp";

type Lib = typeof import("transcribe-cpp");
let lib: Promise<Lib> | undefined;

export function transcribeLib(): Promise<Lib> {
	lib ??= import("transcribe-cpp");
	return lib;
}

/** One local model file. Loads once; on a GPU out-of-memory it retries on the CPU (as Pi Voice does). */
export class Engine {
	readonly path: string;
	private loading: Promise<TranscribeModel> | undefined;
	private model: TranscribeModel | undefined;
	private disposed = false;
	onFallback: ((reason: string) => void) | undefined;

	constructor(path: string) {
		this.path = path;
	}

	load(): Promise<TranscribeModel> {
		if (this.disposed) return Promise.reject(new Error("model unloaded"));
		this.loading ??= this.open()
			.then((m) => {
				// Disposed while loading: free it instead of keeping it alive forever.
				if (this.disposed) {
					m.dispose();
					throw new Error("model unloaded");
				}
				this.model = m;
				return m;
			})
			.catch((e) => {
				this.loading = undefined;
				throw e;
			});
		return this.loading;
	}

	private async open(): Promise<TranscribeModel> {
		const t = await transcribeLib();
		try {
			return await t.TranscribeModel.load(this.path);
		} catch (e) {
			if (!(e instanceof t.OutOfMemory)) throw e;
			const devices = await t.getAvailableBackendsAsync();
			const cpu = devices.find((d) => d.deviceType === "cpu");
			if (!cpu || !devices.some((d) => d.deviceType !== "cpu")) throw e;
			this.onFallback?.("the GPU ran out of memory; using the CPU");
			return t.TranscribeModel.load(this.path, { device: cpu });
		}
	}

	get loaded(): TranscribeModel | undefined {
		return this.model;
	}

	dispose(): void {
		this.disposed = true;
		this.model?.dispose();
		this.model = undefined;
		this.loading = undefined;
	}
}

/**
 * The language to ask for. "auto" stays automatic when the model detects languages; a model
 * that cannot (some Canary/Parakeet builds) gets the first preferred language it speaks.
 */
export function languageFor(model: TranscribeModel, setting: string, preferred: readonly string[]): string | undefined {
	// The model's own label: Nemotron, for instance, knows "es-US" and "es-ES", not "es".
	const speaks = (l: string) => model.capabilities.languages.find((x) => x === l || x.startsWith(`${l}-`) || l.startsWith(`${x}-`));
	if (setting && setting !== "auto") return speaks(setting);
	if (model.capabilities.supportsLanguageDetect) return undefined;
	for (const l of preferred) {
		const label = speaks(l);
		if (label) return label;
	}
	return undefined;
}
