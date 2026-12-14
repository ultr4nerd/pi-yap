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
 *   ↓ ▯▮▮▯▯ │ ✖            preparing (verify, load) · cancel
 *   ✓ ▮▮▮▮▮ 100% │ ○       setup completed · start
 *   ▯▯▮▯▯ ! │ retry setup   setup error
 *
 * The local provider captures and transcribes on the machine running pi (transcribe.cpp).
 */
import { CustomEditor, type ExtensionAPI, type ExtensionContext, getAgentDir, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { type CaptureError, microphonePermission, openCapture } from "./capture.ts";
import { painterFor } from "./colors.ts";
import { Composer } from "./composer.ts";
import { Controller } from "./controller.ts";
import { downloadModel, findModel, formatSize, isInstalled, migrateModels, type ModelEntry, modelPath, modelsFor } from "./models.ts";
import { createTake, Engine, transcribeAll, transcribeLib } from "./provider.ts";
import type { Action, Painter } from "./rail.ts";
import { readGlobalSettings, readState, resolveSettings, settingsBlock, writeState, type YapSettings } from "./settings.ts";
import { Setup, type SetupTarget } from "./setup.ts";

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

function wrapFactory(factory: EditorFactory | undefined): EditorFactory {
	const inner = factory && INNER in factory ? (factory as Wrapped)[INNER] : factory;
	const wrapped: Wrapped = ((tui, theme, keybindings) => {
		const editor = inner ? inner(tui, theme, keybindings) : new CustomEditor(tui, theme, keybindings);
		registry.composer?.attach(editor, tui, keybindings as KeybindingsManager);
		return editor;
	}) as Wrapped;
	wrapped[INNER] = inner;
	return wrapped;
}

/** Every editor any extension installs gets the rail; the composer itself is never replaced. */
function installComposer(ui: ExtensionContext["ui"]): void {
	if (!registry.uiPatched.has(ui)) {
		registry.uiPatched.add(ui);
		const set = ui.setEditorComponent.bind(ui);
		ui.setEditorComponent = (factory) => set(factory === undefined && !registry.composer ? undefined : wrapFactory(factory));
	}
	ui.setEditorComponent(ui.getEditorComponent());
}

const targetFor = (entry: ModelEntry): SetupTarget => ({ id: entry.id, name: entry.name, needsDownload: true });

export default function yap(pi: ExtensionAPI) {
	const agentDir = getAgentDir();
	try {
		migrateModels(agentDir);
	} catch {
		// Leave old files where they are; the picker can still download again.
	}
	let settings: YapSettings = resolveSettings(readGlobalSettings(agentDir), readState(agentDir));
	let ctx: ExtensionContext | undefined;
	let engine: Engine | undefined;
	let painterCache: { theme: Theme; painter: Painter } | undefined;
	const log: string[] = [];
	const addLog = (m: string) => {
		log.push(`${new Date().toLocaleTimeString()} ${m}`);
		if (log.length > 20) log.shift();
	};
	const composer = new Composer();

	const model = (): ModelEntry | undefined => (settings.model ? findModel(settings.model) : undefined);
	const engineFor = (entry: ModelEntry): Engine => {
		const path = modelPath(agentDir, entry);
		if (engine?.path !== path) {
			engine?.dispose();
			engine = new Engine(path);
		}
		return engine;
	};
	const takeOptions = () => ({ language: settings.language, style: settings.style, partials: settings.partials === "auto" });

	const setup = new Setup({
		now: () => performance.now(),
		missing() {
			const entry = model();
			if (!entry) return "unconfigured";
			if (!isInstalled(agentDir, entry)) return "not-downloaded";
			return undefined; // a downloaded model loads on the first take: start in idle
		},
		async download(target, onProgress, onVerify, signal) {
			const entry = findModel(target.id);
			if (!entry) throw new Error(`unknown model ${target.id}`);
			await downloadModel(agentDir, entry, onProgress, signal, onVerify);
		},
		async prepare(target, signal) {
			const entry = findModel(target.id);
			if (!entry) throw new Error(`unknown model ${target.id}`);
			// Loading runs on a worker and cannot be interrupted; cancelling stops waiting for it.
			await Promise.race([
				engineFor(entry).load(),
				new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
			]);
		},
		changed: () => composer.render(),
		log: addLog,
	});

	const controller = new Controller({
		now: () => performance.now(),
		async openCapture(onAudio, onFailure) {
			return openCapture({ onAudio, onFailure: (e: CaptureError) => onFailure({ message: e.message, fatal: e.fatal }) });
		},
		async createTake(onPartial) {
			const entry = model();
			if (!entry) throw new Error("no model configured");
			return createTake(engineFor(entry), { ...takeOptions(), onPartial });
		},
		transcribe(audio, signal) {
			const entry = model();
			if (!entry) return Promise.reject(new Error("no model configured"));
			return transcribeAll(engineFor(entry), audio, takeOptions(), signal);
		},
		commit: (text) => composer.commit(text),
		revert: (after) => composer.revert(after),
		composerText: () => composer.text(),
		changed: () => composer.render(),
		log: addLog,
	});

	function act(action: Action): void {
		const inSetup = setup.view() !== undefined;
		switch (action) {
			case "setup":
				return void openSettings();
			case "start":
				setup.finish(); // "setup completed" hands over to dictation
				return void begin();
			case "cancel":
				return inSetup ? setup.cancel() : controller.act("cancel");
			case "retry":
				return inSetup ? setup.retry() : controller.act("retry");
			default:
				if (!inSetup) controller.act(action);
		}
	}

	composer.host = {
		view: () => setup.view() ?? controller.view(),
		provisional: () => controller.provisional(),
		painter: () => {
			const theme = ctx!.ui.theme;
			if (painterCache?.theme !== theme) painterCache = { theme, painter: painterFor(theme) };
			return painterCache.painter;
		},
		act,
		active: () => controller.active,
		holdsSubmit: () => controller.holdsSubmit,
		agentIdle: () => ctx?.isIdle() ?? true,
		edited: () => controller.edited(),
	};

	/** Starts a take; without a usable provider, setup comes first (never a recording). */
	async function begin(): Promise<void> {
		const c = ctx;
		if (!c) return;
		setup.refresh();
		if (!setup.ready) {
			if (setup.view()?.kind === "setup") await openSettings();
			return;
		}
		if ((await microphonePermission()) === "denied") {
			c.ui.notify("Microphone access is denied for this terminal: System Settings › Privacy & Security › Microphone", "warning");
			return;
		}
		await controller.start();
	}

	pi.on("session_start", (_event, c) => {
		if (c.mode !== "tui") return;
		ctx = c;
		settings = resolveSettings(settingsBlock(pi.getSettings()), readState(agentDir));
		setup.refresh();
		registry.composer = composer;
		// After every session_start handler: other extensions install their editors first.
		setTimeout(() => {
			if (ctx === c) installComposer(c.ui);
		}, 0);
	});

	pi.on("session_shutdown", () => {
		controller.dispose();
		setup.dispose();
		composer.host = undefined;
		if (registry.composer === composer) registry.composer = undefined;
		engine?.dispose();
		engine = undefined;
		ctx = undefined;
	});

	if (settings.shortcut) {
		pi.registerShortcut(settings.shortcut as Parameters<ExtensionAPI["registerShortcut"]>[0], {
			description: "Yap: start, or stop and keep",
			handler: async () => toggle(),
		});
	}

	async function toggle(): Promise<void> {
		const k = controller.phase.kind;
		if (k === "idle" || k === "completed") await begin();
		else controller.toggle();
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
			ctx = c;
			const sub = args.trim();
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
		description: "Voice input: choose the transcription model",
		handler: async (_args, c) => {
			ctx = c;
			await openSettings();
		},
	});

	async function status(c: ExtensionContext): Promise<void> {
		const entry = model();
		const sp = setup.phase;
		const lines = [
			`provider: local (transcribe.cpp) · model: ${entry ? `${entry.name} (${formatSize(entry.size)}, ${entry.streaming ? "streaming" : "batch"}${isInstalled(agentDir, entry) ? "" : ", not downloaded"})` : "not configured"}`,
			`setup: ${sp.kind === "required" ? `required (${sp.missing})` : sp.kind}${setup.lastError ? ` · last setup error: ${setup.lastError}` : ""}`,
			`microphone: ${await microphonePermission()} (on this machine)`,
			`live text: ${settings.partials} · style: ${settings.style} · language: ${settings.language} · shortcut: ${settings.shortcut || "none"}`,
			`dictation: ${controller.phase.kind}${controller.lastError ? ` · last error: ${controller.lastError}` : ""}`,
			...log.slice(-5).map((l) => `  ${l}`),
		];
		c.ui.notify(lines.join("\n"), controller.lastError || setup.lastError ? "warning" : "info");
	}

	/** Settings: pick a model; downloading is an explicit, confirmed decision. */
	async function openSettings(): Promise<void> {
		const c = ctx;
		if (!c) return;
		if (controller.active) {
			c.ui.notify("Finish or cancel the current take first", "info");
			return;
		}
		const { version } = await transcribeLib();
		const list = modelsFor(settings.languages, version().version);
		const role = (r: string[]) => (r.includes("best") ? " · recommended" : r.includes("fast") ? " · fast" : r.includes("accurate") ? " · accurate" : "");
		const labels = list.map(({ entry, roles }) => {
			const mark = entry.id === settings.model ? "● " : "  ";
			const langs = entry.languages.length > 3 ? `${entry.languages.length} languages` : entry.languages.join(", ");
			const disk = isInstalled(agentDir, entry) ? " · downloaded" : "";
			return `${mark}${entry.name} · ${formatSize(entry.size)} · ${langs}${entry.streaming ? " · live" : ""}${role(roles)}${disk}`;
		});
		const sp = setup.phase;
		const problem = sp.kind === "error" ? `Setup failed: ${sp.cause}. ` : "";
		const picked = await c.ui.select(`${problem}pi-yap · transcription model for ${settings.languages.join(" + ")}`, labels);
		if (!picked) return;
		const entry = list[labels.indexOf(picked)]!.entry;
		const downloaded = isInstalled(agentDir, entry);
		if (!downloaded) {
			const ok = await c.ui.confirm("Download model", `${entry.name} · ${formatSize(entry.size)} from huggingface.co, verified with sha256. It stays on this machine.`);
			if (!ok) return;
		}
		settings = { ...settings, model: entry.id };
		writeState(agentDir, { model: entry.id });
		setup.install(targetFor(entry), downloaded);
	}
}
