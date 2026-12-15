/**
 * pi-yap — Less typing. More yapping.
 * Minimalist, provider-agnostic voice input for Pi, in the composer's top border.
 *
 *   ○                      idle: start
 *   ▮▮▮▯▮ 00:12 │ ■ ✖      recording: stop and keep · cancel
 *   ▯▮▮▯▯  1.2s │ ✖        processing: cancel
 *   ✓ 12s → 0.8s │ undo ○  completed: undo the insertion · start again
 *   ▯▯▮▯▯ ! │ retry undo    error: retry with the same audio · discard
 *
 *   ○ setup                no provider yet: open settings
 *   ↓ ▮▮▮▯▯ 76% │ ✖        downloading · cancel
 *   ↓ ▯▮▮▯▯ │ ✖            preparing (verify, load, check the key) · cancel
 *   ✓ ▮▮▮▮▮ 100% │ ○       setup completed · start
 *   ▯▯▮▯▯ ! │ retry setup   setup error
 */
import { CustomEditor, type ExtensionAPI, type ExtensionContext, getAgentDir, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { type CaptureError, type Microphone, microphonePermission, openCapture, PERMISSION_HINT, probeMicrophone } from "./capture.ts";
import { painterFor } from "./colors.ts";
import { Composer } from "./composer.ts";
import { Controller } from "./controller.ts";
import { Engine, transcribeLib } from "./engine.ts";
import { Log } from "./log.ts";
import {
	deleteModel,
	displayPath,
	downloadModel,
	findModel,
	formatSize,
	hubCacheDir,
	isInstalled,
	type ModelEntry,
	modelPath,
	modelsFor,
	partialBytes,
	processesUsing,
} from "./models.ts";
import { isLocalUrl, LocalProvider, PRESETS, type Provider, RemoteProvider } from "./providers.ts";
import type { Action } from "./rail.ts";
import { type ProviderChoice, readGlobalSettings, readState, resolveSettings, SETTINGS_KEY, writeState, type YapSettings } from "./settings.ts";
import { Setup, type SetupTarget } from "./setup.ts";
import { createTake, transcribeAll } from "./take.ts";
import { Vad } from "./vad.ts";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;

// Shared across /reload: the ui object and editor factories outlive one extension
// instance, so they reach the live one through this registry instead of a closure.
const REGISTRY = Symbol.for("pi-yap.registry");
interface Registry {
	composer: Composer | undefined;
	uiPatched: WeakSet<object>;
}
const registry: Registry = ((globalThis as Record<symbol, Registry>)[REGISTRY] ??= { composer: undefined, uiPatched: new WeakSet() });

const INNER = Symbol.for("pi-yap.inner-factory");
type Wrapped = EditorFactory & { [INNER]?: EditorFactory | undefined };

export function wrapFactory(factory: EditorFactory | undefined): EditorFactory {
	const inner = factory && INNER in factory ? (factory as Wrapped)[INNER] : factory;
	const wrapped: Wrapped = ((tui, theme, keybindings) => {
		// pi's own composer embeds the working indicator in its border; keep that when standing in for it.
		const editor = inner ? inner(tui, theme, keybindings) : new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
		registry.composer?.attach(editor, tui, keybindings as KeybindingsManager);
		return editor;
	}) as Wrapped;
	wrapped[INNER] = inner;
	return wrapped;
}

/** Every editor any extension installs gets the rail; the composer itself is never replaced. */
export function installComposer(ui: ExtensionContext["ui"]): void {
	if (!registry.uiPatched.has(ui)) {
		registry.uiPatched.add(ui);
		const set = ui.setEditorComponent.bind(ui);
		ui.setEditorComponent = (factory) => set(factory === undefined && !registry.composer ? undefined : wrapFactory(factory));
	}
	ui.setEditorComponent(ui.getEditorComponent());
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The provider-seeding fields of a settings block; everything else falls back to defaults. */
function pickProvider(raw: unknown): Record<string, unknown> {
	const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	return { provider: m.provider, model: m.model, baseUrl: m.baseUrl, apiKeyEnv: m.apiKeyEnv };
}

export default function yap(pi: ExtensionAPI) {
	const agentDir = getAgentDir();
	const log = new Log(agentDir);
	let settings: YapSettings = resolveSettings(readGlobalSettings(agentDir), readState(agentDir));
	let ctx: ExtensionContext | undefined;
	const composer = new Composer();
	const vad = new Vad();
	let engine: Engine | undefined;
	let provider: Provider | undefined;
	let providerFor: string | undefined;
	/** A choice being set up: kept only once setup succeeds; `previous` comes back otherwise. */
	let pending: { choice: ProviderChoice; previous: ProviderChoice | undefined } | undefined;
	let unloadTimer: ReturnType<typeof setTimeout> | undefined;
	/** What this machine can capture; until the first probe, assume it can (no flicker). */
	let mic: Microphone = { ok: true };
	let micTimer: ReturnType<typeof setInterval> | undefined;
	const MIC_RECHECK_MS = 30_000;
	const recheckMicrophone = async () => {
		const before = JSON.stringify(mic);
		mic = await probeMicrophone();
		if (JSON.stringify(mic) !== before) {
			log.write(mic.ok ? `microphone available${mic.name ? `: ${mic.name}` : ""}` : `microphone unavailable: ${mic.reason}`);
			composer.render();
		}
	};
	/**
	 * The rail only where dictation can work: hidden at rest when there is no usable
	 * microphone (a server, a closed laptop), never in the middle of a take or a setup step.
	 */
	const railHidden = () => {
		if (settings.rail === "never") return true;
		if (settings.rail === "always" || mic.ok) return false;
		const sk = setup.phase.kind;
		const busy = controller.phase.kind !== "idle" || sk === "downloading" || sk === "preparing" || sk === "done" || sk === "error";
		return !busy;
	};

	/** A local model (0.5–5 GB) stays loaded for quick takes, and is released after a quiet while. */
	const UNLOAD_AFTER_MS = 10 * 60_000;
	const releaseEngine = () => {
		engine?.dispose();
		engine = undefined;
	};
	const scheduleUnload = () => {
		if (unloadTimer) clearTimeout(unloadTimer);
		unloadTimer = setTimeout(() => {
			const k = setup.phase.kind;
			if (controller.active || k === "downloading" || k === "preparing") return scheduleUnload();
			if (engine) log.write("model unloaded after 10 idle minutes");
			releaseEngine();
		}, UNLOAD_AFTER_MS);
		unloadTimer.unref?.();
	};

	const engineFor = (entry: ModelEntry): Engine => {
		const path = modelPath(entry);
		if (engine?.path !== path) {
			engine?.dispose();
			engine = new Engine(path);
			engine.onFallback = (reason) => log.write(`model: ${reason}`);
		}
		return engine;
	};

	const lookupKey = async (piProvider: string) => ctx?.modelRegistry.getApiKeyForProvider(piProvider);

	function buildProvider(choice: ProviderChoice): Provider | undefined {
		if (choice.provider === "local") {
			const entry = findModel(choice.model);
			return entry ? new LocalProvider(entry, () => engineFor(entry), () => isInstalled(entry)) : undefined;
		}
		if (choice.provider === "custom") {
			const host = (() => {
				try {
					return new URL(choice.baseUrl!).host;
				} catch {
					return choice.baseUrl!;
				}
			})();
			return new RemoteProvider({ kind: "custom", label: host, baseUrl: choice.baseUrl!, model: choice.model, apiKeyEnv: choice.apiKeyEnv, keyRequired: !!choice.apiKeyEnv }, lookupKey);
		}
		const preset = PRESETS.find((p) => p.kind === choice.provider)!;
		return new RemoteProvider(
			{ kind: preset.kind, label: preset.label, baseUrl: preset.baseUrl, model: choice.model, apiKeyEnv: choice.apiKeyEnv ?? preset.env, piProvider: preset.piProvider, keyPattern: preset.keyPattern, keyRequired: true },
			lookupKey,
		);
	}

	/** The provider for the current choice (rebuilt when the choice changes). */
	function current(): Provider | undefined {
		const id = settings.choice ? JSON.stringify(settings.choice) : undefined;
		if (id !== providerFor) {
			provider?.dispose();
			releaseEngine(); // a different provider or model: free the old model's memory now
			provider = settings.choice ? buildProvider(settings.choice) : undefined;
			providerFor = id;
		}
		return provider;
	}

	const decodeOptions = () => ({ language: settings.language, languages: settings.languages, style: settings.style });

	const setup = new Setup({
		now: () => performance.now(),
		missing() {
			const p = current();
			return p ? p.missing() : "unconfigured";
		},
		async download(target, onProgress, onVerify, signal) {
			const entry = findModel(target.id);
			if (!entry) throw new Error(`unknown model ${target.id}`);
			await downloadModel(entry, onProgress, signal, onVerify);
		},
		async prepare(_target, signal) {
			const p = current();
			if (!p) throw new Error("no provider configured");
			await p.prepare(signal);
		},
		changed: () => composer.render(),
		log: (m) => log.write(m),
		ready() {
			if (!pending) return;
			writeState(agentDir, pending.choice);
			log.write(`provider ready: ${pending.choice.provider} · ${pending.choice.model}`);
			pending = undefined;
			scheduleUnload();
		},
		abandoned() {
			if (!pending) return;
			settings = { ...settings, choice: pending.previous };
			log.write(`setup abandoned; back to ${pending.previous ? `${pending.previous.provider} · ${pending.previous.model}` : "no provider"}`);
			pending = undefined;
		},
	});

	const controller = new Controller({
		now: () => performance.now(),
		async openCapture(onAudio, onFailure) {
			return openCapture({ onAudio, onFailure: (e: CaptureError) => onFailure({ message: e.message, fatal: e.fatal }) }, mic.ok ? mic.device : undefined);
		},
		createFilter: (onSpeech) =>
			vad.createFilter(onSpeech, !!current()?.streaming && settings.partials === "auto", (e) => log.write(`voice activity detection unavailable, keeping all audio: ${message(e)}`)),
		async createTake(onPartial) {
			const p = current();
			if (!p) throw new Error("no provider configured");
			return createTake(p, { ...decodeOptions(), partials: settings.partials === "auto", onPartial });
		},
		transcribe(audio, signal) {
			const p = current();
			if (!p) return Promise.reject(new Error("no provider configured"));
			return transcribeAll(p, vad, audio, decodeOptions(), signal);
		},
		commit(text) {
			scheduleUnload();
			if (composer.attached) return composer.commit(text);
			// An editor pi-yap cannot draw on: never lose the words; paste them, without undo.
			ctx?.ui.pasteToEditor(text);
			return undefined;
		},
		revert: (after) => composer.revert(after),
		composerText: () => composer.text(),
		changed: () => composer.render(),
		log: (m) => log.write(m),
	});

	/** Every action is fire-and-forget from the UI; failures are reported, never thrown into pi. */
	const run = (what: string, work: () => Promise<unknown> | unknown) => {
		Promise.resolve()
			.then(work)
			.catch((e) => {
				log.write(`${what}: ${message(e)}`);
				ctx?.ui.notify(`pi-yap: ${what} failed: ${message(e)}`, "error");
			});
	};

	function act(action: Action): void {
		const inSetup = setup.view() !== undefined;
		switch (action) {
			case "setup":
				return run("settings", openSettings);
			case "start":
				setup.finish(); // "setup completed" hands over to dictation
				return run("start", begin);
			case "cancel":
				return inSetup ? setup.cancel() : controller.act("cancel");
			case "retry":
				return inSetup ? setup.retry() : controller.act("retry");
			default:
				if (!inSetup) controller.act(action);
		}
	}

	/** Start / stop from the keyboard. In an error it retries (or, without audio to retry, starts over). */
	function toggle(): void {
		if (railHidden()) return void explainHidden();
		const sk = setup.phase.kind;
		if (sk === "error") return setup.retry();
		if (sk === "downloading" || sk === "preparing") return void ctx?.ui.notify("Setup is still running: ✖ on the border cancels it", "info");
		const p = controller.phase;
		if (p.kind === "idle" || p.kind === "completed") return run("start", begin);
		if (p.kind === "recording") return controller.act("stop");
		if (p.kind === "error") {
			if (p.audio) return controller.act("retry");
			controller.act("undo");
			return run("start", begin);
		}
	}

	composer.host = {
		view: () => (railHidden() ? undefined : (setup.view() ?? controller.view())),
		provisional: () => controller.provisional(),
		// Per call: ctx.ui.theme is one object whose colors change with the theme.
		painter: () => painterFor(ctx!.ui.theme),
		act,
		holdsSubmit: () => controller.holdsSubmit,
		escape() {
			if (!(ctx?.isIdle() ?? true)) return false; // a running agent keeps Esc
			if (setup.phase.kind === "error") {
				setup.dismiss();
				return true;
			}
			if (controller.active) {
				controller.act("cancel");
				return true;
			}
			if (controller.phase.kind === "error") {
				controller.act("undo");
				return true;
			}
			return false;
		},
		edited: () => controller.edited(),
	};

	function explainHidden(): void {
		const why = settings.rail === "never" ? 'the rail is off ("rail": "never" in settings)' : !mic.ok ? mic.reason : "";
		ctx?.ui.notify(`pi-yap: dictation is unavailable here: ${why}`, "info");
	}

	/** Starts a take; without a usable provider, setup comes first (never a recording). */
	async function begin(): Promise<void> {
		const c = ctx;
		if (!c) return;
		await recheckMicrophone();
		if (railHidden()) return explainHidden();
		await current()?.refresh();
		setup.refresh();
		if (!setup.ready) {
			if (setup.view()?.kind === "setup") await openSettings();
			return;
		}
		if ((await microphonePermission()) === "denied") {
			c.ui.notify(`Microphone access is denied: ${PERMISSION_HINT}`, "warning");
			return;
		}
		await controller.start();
	}

	pi.on("session_start", (_event, c) => {
		if (c.mode !== "tui") return;
		ctx = c;
		// Provider fields come from the global settings only: a project's settings must not
		// be able to send your speech to a server of its choosing.
		const merged = { ...((pi.getSettings() as Record<string, unknown>)[SETTINGS_KEY] as object), ...pickProvider(readGlobalSettings(agentDir)) };
		settings = resolveSettings(merged, readState(agentDir));
		setup.refresh();
		registry.composer = composer;
		// Synchronously: pi loads the prompt history into the active editor right after
		// session_start. Editors other extensions install later are wrapped by the patch.
		installComposer(c.ui);
		// Credentials are looked up asynchronously; the rail settles once they are known.
		run("credentials", async () => {
			await current()?.refresh();
			setup.refresh();
		});
		// Microphone: now, then every 30 s while nothing is happening (a lid opens, a headset arrives).
		run("microphone", recheckMicrophone);
		if (micTimer) clearInterval(micTimer);
		micTimer = setInterval(() => {
			if (controller.active) return;
			void recheckMicrophone().catch(() => {});
		}, MIC_RECHECK_MS);
		micTimer.unref?.();
	});

	pi.on("session_shutdown", () => {
		if (unloadTimer) clearTimeout(unloadTimer);
		unloadTimer = undefined;
		if (micTimer) clearInterval(micTimer);
		micTimer = undefined;
		controller.dispose();
		setup.dispose();
		composer.host = undefined;
		if (registry.composer === composer) registry.composer = undefined;
		provider?.dispose();
		provider = undefined;
		providerFor = undefined;
		engine?.dispose();
		engine = undefined;
		void vad.dispose();
		ctx = undefined;
	});

	if (settings.shortcut) {
		pi.registerShortcut(settings.shortcut as Parameters<ExtensionAPI["registerShortcut"]>[0], {
			description: "Yap: start, or stop and keep",
			handler: async (c) => {
				if (c.mode !== "tui") return;
				toggle();
			},
		});
	}

	const SUBCOMMANDS: Record<string, string> = {
		start: "start a take",
		stop: "stop and keep",
		cancel: "discard the active take, or cancel setup",
		retry: "try the failed take or setup step again",
		undo: "undo the last insertion, or discard a failed take",
		status: "provider, microphone and the last error",
	};

	pi.registerCommand("yap", {
		description: "Voice input: /yap [start|stop|cancel|retry|undo|status]",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const items = Object.entries(SUBCOMMANDS)
				.filter(([k]) => k.startsWith(prefix.trim()))
				.map(([k, d]) => ({ value: k, label: k, description: d }));
			return items.length ? items : null;
		},
		handler: async (args, c) => {
			if (c.mode !== "tui") return; // the microphone and the rail need pi's interactive UI
			ctx = c;
			const sub = args.trim();
			if (sub !== "status" && sub !== "cancel") {
				await recheckMicrophone();
				if (railHidden() && !controller.active) return explainHidden();
			}
			switch (sub) {
				case "":
					return toggle();
				case "start":
					return begin();
				case "stop":
				case "cancel":
				case "retry":
				case "undo":
					return act(sub);
				case "status":
					return status(c);
				default:
					c.ui.notify(`Unknown: /yap ${sub}`, "warning");
			}
		},
	});

	pi.registerCommand("yap-settings", {
		description: "Voice input: choose the transcription provider and model",
		handler: async (_args, c) => {
			if (c.mode !== "tui") return;
			ctx = c;
			await openSettings();
		},
	});

	async function status(c: ExtensionContext): Promise<void> {
		const p = current();
		await p?.refresh();
		const sp = setup.phase;
		const where =
			p instanceof LocalProvider
				? `model file: ${isInstalled(p.entry) ? displayPath(modelPath(p.entry)) : `not downloaded (${displayPath(hubCacheDir())})`}`
				: p instanceof RemoteProvider
					? `endpoint: ${p.config.baseUrl} · key: ${p.keySource} · audio is sent there`
					: "";
		const lines = [
			`provider: ${p ? `${p.name}${p.remote ? " (audio leaves this machine)" : p instanceof RemoteProvider ? " (local server)" : " (this machine)"}${p.streaming ? " · streaming" : ""}` : "not configured"}`,
			...(where ? [where] : []),
			`setup: ${sp.kind === "required" ? `required (${sp.missing})` : sp.kind}${setup.lastError ? ` · last setup error: ${setup.lastError}` : ""}`,
			`microphone: ${mic.ok ? `available${mic.name ? ` (${mic.name})` : ""}` : `unavailable: ${mic.reason}`} · permission ${await microphonePermission()} · rail: ${settings.rail}${railHidden() ? " (hidden)" : ""}`,
			`live text: ${settings.partials} · style: ${settings.style} · language: ${settings.language} · shortcut: ${settings.shortcut || "none"}`,
			`dictation: ${controller.phase.kind}${controller.lastError ? ` · last error: ${controller.lastError}` : ""}`,
			`log: ${displayPath(log.path)}`,
			...log.recent.slice(-5).map((l) => `  ${l}`),
		];
		c.ui.notify(lines.join("\n"), controller.lastError || setup.lastError ? "warning" : "info");
	}

	// ── settings ─────────────────────────────────────────────────────────────

	/** Provider first, then its model. Downloading, sending audio out and deleting are explicit choices. */
	async function openSettings(): Promise<void> {
		const c = ctx;
		if (!c) return;
		if (controller.active) {
			c.ui.notify("Finish or cancel the current take first", "info");
			return;
		}
		const sp = setup.phase;
		const problem = sp.kind === "error" ? `Setup failed: ${sp.cause}. ` : "";
		const keyNote = async (kind: "openai" | "groq") => {
			const preset = PRESETS.find((p) => p.kind === kind)!;
			const probe = new RemoteProvider({ kind, label: preset.label, baseUrl: preset.baseUrl, model: preset.models[0]!, apiKeyEnv: preset.env, piProvider: preset.piProvider, keyPattern: preset.keyPattern, keyRequired: true }, lookupKey);
			await probe.refresh();
			if (!probe.missing()) return `key: ${probe.keySource}`;
			return probe.piLoginOnly ? `needs $${preset.env} (pi's ${preset.label} login is a subscription, not an API key)` : `needs $${preset.env} or an API key for ${preset.label} in pi`;
		};
		const mark = (k: string) => (settings.choice?.provider === k ? "● " : "  ");
		const options = [
			{ kind: "local" as const, label: `${mark("local")}On this machine · transcribe.cpp · private, works offline` },
			{ kind: "openai" as const, label: `${mark("openai")}OpenAI · cloud · ${await keyNote("openai")}` },
			{ kind: "groq" as const, label: `${mark("groq")}Groq · cloud · ${await keyNote("groq")}` },
			{ kind: "custom" as const, label: `${mark("custom")}OpenAI-compatible server · whisper.cpp server, speaches, LocalAI…` },
		];
		const picked = await c.ui.select(`${problem}pi-yap · where to transcribe`, options.map((o) => o.label));
		if (!picked) return;
		const kind = options.find((o) => o.label === picked)!.kind;
		if (kind === "local") return chooseLocalModel(c);
		if (kind === "custom") return chooseCustomServer(c);
		return chooseRemoteModel(c, kind);
	}

	/** Tries a choice; it is saved only once setup proves it works (see setup.ready / abandoned). */
	async function choose(choice: ProviderChoice, target: SetupTarget, downloaded: boolean): Promise<void> {
		pending = { choice, previous: pending?.previous ?? settings.choice };
		settings = { ...settings, choice };
		log.write(`trying provider: ${choice.provider} · ${choice.model}`);
		setup.install(target, downloaded);
	}

	async function chooseLocalModel(c: ExtensionContext): Promise<void> {
		const { version } = await transcribeLib();
		const list = modelsFor(settings.languages, version().version);
		const role = (r: string[]) => (r.includes("best") ? " · recommended" : r.includes("fast") ? " · fast" : r.includes("accurate") ? " · accurate" : "");
		const active = settings.choice?.provider === "local" ? settings.choice.model : undefined;
		const labels = list.map(({ entry, roles }) => {
			const langs = entry.languages.length > 3 ? `${entry.languages.length} languages` : entry.languages.join(", ");
			const partial = partialBytes(entry);
			const disk = isInstalled(entry) ? " · downloaded" : partial ? ` · paused ${Math.floor((partial / entry.size) * 100)}%` : "";
			return `${entry.id === active ? "● " : "  "}${entry.name} · ${formatSize(entry.size)} · ${langs}${entry.streaming ? " · live" : ""}${role(roles)}${disk}`;
		});
		const used = list.reduce((n, { entry }) => n + (isInstalled(entry) ? entry.size : 0), 0);
		const where = used ? ` · ${formatSize(used)} in ${displayPath(hubCacheDir())}` : "";
		const picked = await c.ui.select(`pi-yap · model for ${settings.languages.join(" + ")}${where}`, labels);
		if (!picked) return;
		const entry = list[labels.indexOf(picked)]!.entry;
		const downloaded = isInstalled(entry);
		if (downloaded) {
			const use = entry.id === active ? "Keep using it" : "Use it";
			const remove = `Delete · frees ${formatSize(entry.size)}`;
			const choice = await c.ui.select(entry.name, [use, remove]);
			if (!choice) return;
			if (choice === remove) return removeModel(c, entry);
			if (entry.id === active && setup.ready) return;
		} else {
			const resume = partialBytes(entry);
			const what = resume ? `resumes at ${Math.floor((resume / entry.size) * 100)}%` : `${formatSize(entry.size)} from huggingface.co`;
			const ok = await c.ui.confirm("Download model", `${entry.name} · ${what}, verified with sha256, kept in ${displayPath(hubCacheDir())}, the Hugging Face cache other programs can share.`);
			if (!ok) return;
		}
		await choose({ provider: "local", model: entry.id }, { id: entry.id, name: entry.name, needsDownload: true }, downloaded);
	}

	async function chooseRemoteModel(c: ExtensionContext, kind: "openai" | "groq"): Promise<void> {
		const preset = PRESETS.find((p) => p.kind === kind)!;
		const other = "Other model…";
		const active = settings.choice?.provider === kind ? settings.choice.model : undefined;
		const labels = [...preset.models.map((m) => `${m === active ? "● " : "  "}${m}`), `  ${other}`];
		const picked = await c.ui.select(`pi-yap · ${preset.label} model`, labels);
		if (!picked) return;
		let model = picked.trim().replace(/^● /, "");
		if (model === other) {
			model = (await c.ui.input(`${preset.label} transcription model`, preset.models[0]))?.trim() ?? "";
			if (!model) return;
		}
		const ok = await c.ui.confirm(`Use ${preset.label}`, `Your speech will be sent to ${preset.label} (${preset.baseUrl}) to be transcribed. The API key comes from $${preset.env} or an API key for ${preset.label} in pi (a subscription login cannot transcribe); pi-yap never stores it. Long takes are sent in chunks while you talk.`);
		if (!ok) return;
		await choose({ provider: kind, model }, { id: `${kind}:${model}`, name: `${preset.label} · ${model}`, needsDownload: false }, true);
	}

	async function chooseCustomServer(c: ExtensionContext): Promise<void> {
		const prev = settings.choice?.provider === "custom" ? settings.choice : undefined;
		const baseUrl = (await c.ui.input("Server URL (OpenAI-compatible, with /v1)", prev?.baseUrl ?? "http://localhost:8080/v1"))?.trim();
		if (!baseUrl) return;
		try {
			new URL(baseUrl);
		} catch {
			c.ui.notify(`Not a URL: ${baseUrl}`, "warning");
			return;
		}
		const model = (await c.ui.input("Model name the server expects", prev?.model ?? "whisper-1"))?.trim();
		if (!model) return;
		const apiKeyEnv = (await c.ui.input("Environment variable with its API key (empty: none)", prev?.apiKeyEnv ?? ""))?.trim();
		if (!isLocalUrl(baseUrl)) {
			const plain = baseUrl.startsWith("http://") ? " It uses plain http: your speech would travel unencrypted." : "";
			const ok = await c.ui.confirm(`Use ${new URL(baseUrl).host}`, `Your speech will be sent to ${baseUrl} to be transcribed.${plain}`);
			if (!ok) return;
		}
		await choose({ provider: "custom", model, baseUrl, ...(apiKeyEnv ? { apiKeyEnv } : {}) }, { id: `custom:${model}`, name: `${baseUrl} · ${model}`, needsDownload: false }, true);
	}

	async function removeModel(c: ExtensionContext, entry: ModelEntry): Promise<void> {
		const k = setup.phase.kind;
		if (k === "downloading" || k === "preparing") {
			c.ui.notify("Wait for the current setup step to finish, or cancel it", "info");
			return;
		}
		const users = await processesUsing(entry);
		const inUse = users.length ? ` In use right now by: ${users.join(", ")}.` : "";
		const ok = await c.ui.confirm(
			`Delete ${entry.name}?`,
			`Frees ${formatSize(entry.size)} in ${displayPath(hubCacheDir())}. Other programs that use the Hugging Face cache would have to download it again.${inUse}`,
		);
		if (!ok) return;
		if (engine?.path === modelPath(entry)) releaseEngine();
		deleteModel(entry);
		log.write(`deleted ${entry.id}`);
		// The choice stays; without its file the rail goes back to ○ setup.
		setup.refresh();
		c.ui.notify(`Deleted ${entry.name} · ${formatSize(entry.size)} freed`, "info");
	}
}
