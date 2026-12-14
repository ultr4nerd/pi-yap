/**
 * pi-dictation: local voice dictation in the composer's top border.
 *
 *   ○                      idle: start
 *   ▮▮▮▯▮ 00:12 │ ■ ✖      recording: stop and keep · cancel
 *   ▯▮▮▯▯  1.2s │ ✖        processing: cancel
 *   ✓ 12s → 0.8s │ undo ○  completed: undo the insertion · start again
 *   ▯▯▮▯▯ ! │ retry undo    error: retry with the same audio · discard
 *
 * Audio is captured and transcribed on the machine running pi (transcribe.cpp, Metal).
 */
import { CustomEditor, type ExtensionAPI, type ExtensionContext, getAgentDir, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, truncateToWidth } from "@earendil-works/pi-tui";
import { CaptureError, microphonePermission, openCapture } from "./capture.ts";
import { painterFor } from "./colors.ts";
import { Composer } from "./composer.ts";
import { Controller } from "./controller.ts";
import { downloadModel, findModel, formatSize, isInstalled, type ModelEntry, modelPath, modelsFor } from "./models.ts";
import { createTake, Engine, transcribeAll, transcribeLib } from "./provider.ts";
import type { Painter } from "./rail.ts";
import { type DictationSettings, readGlobalSettings, readState, resolveSettings, SETTINGS_KEY, writeState } from "./settings.ts";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;

// Shared across /reload: the ui object and editor factories outlive one extension
// instance, so they reach the live one through this registry instead of a closure.
const REGISTRY = Symbol.for("pi-dictation.registry");
interface Registry {
	composer: Composer | undefined;
	uiPatched: WeakSet<object>;
}
const registry: Registry = ((globalThis as Record<symbol, Registry>)[REGISTRY] ??= { composer: undefined, uiPatched: new WeakSet() });

const INNER = Symbol.for("pi-dictation.inner-factory");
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

export default function dictation(pi: ExtensionAPI) {
	const agentDir = getAgentDir();
	let settings: DictationSettings = resolveSettings(readGlobalSettings(agentDir), readState(agentDir));
	let ctx: ExtensionContext | undefined;
	let engine: Engine | undefined;
	let painterCache: { theme: Theme; painter: Painter } | undefined;
	const log: string[] = [];
	const composer = new Composer();

	const model = (): ModelEntry | undefined => findModel(settings.model);
	const engineFor = (entry: ModelEntry): Engine => {
		const path = modelPath(agentDir, entry);
		if (engine?.path !== path) {
			engine?.dispose();
			engine = new Engine(path);
		}
		return engine;
	};
	const takeOptions = () => ({ language: settings.language, style: settings.style, partials: settings.partials === "auto" });

	const controller = new Controller({
		now: () => performance.now(),
		async openCapture(onAudio, onFailure) {
			return openCapture({ onAudio, onFailure: (e: CaptureError) => onFailure({ message: e.message, fatal: e.fatal }) });
		},
		async createTake(onPartial) {
			const entry = model();
			if (!entry) throw new Error(`unknown model ${settings.model}`);
			return createTake(engineFor(entry), { ...takeOptions(), onPartial });
		},
		transcribe(audio, signal) {
			const entry = model();
			if (!entry) return Promise.reject(new Error(`unknown model ${settings.model}`));
			return transcribeAll(engineFor(entry), audio, takeOptions(), signal);
		},
		commit: (text) => composer.commit(text),
		revert: (after) => composer.revert(after),
		composerText: () => composer.text(),
		changed: () => composer.render(),
		log: (m) => {
			log.push(`${new Date().toLocaleTimeString()} ${m}`);
			if (log.length > 20) log.shift();
		},
	});

	composer.host = {
		view: () => controller.view(),
		provisional: () => controller.provisional(),
		painter: () => {
			const theme = ctx!.ui.theme;
			if (painterCache?.theme !== theme) painterCache = { theme, painter: painterFor(theme) };
			return painterCache.painter;
		},
		act: (action) => {
			if (action === "start") return void begin();
			controller.act(action);
		},
		active: () => controller.active,
		holdsSubmit: () => controller.holdsSubmit,
		agentIdle: () => ctx?.isIdle() ?? true,
		edited: () => controller.edited(),
	};

	/** Starts a take, or opens model setup first when the model is not on disk yet. */
	async function begin(): Promise<void> {
		const c = ctx;
		if (!c) return;
		const entry = model();
		if (!entry || !isInstalled(agentDir, entry)) {
			await chooseModel(c, entry ? `${entry.name} is not downloaded yet` : undefined);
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
		settings = resolveSettings((pi.getSettings() as Record<string, unknown>)[SETTINGS_KEY], readState(agentDir));
		registry.composer = composer;
		// After every session_start handler: other extensions install their editors first.
		setTimeout(() => {
			if (ctx === c) installComposer(c.ui);
		}, 0);
	});

	pi.on("session_shutdown", () => {
		controller.dispose();
		composer.host = undefined;
		if (registry.composer === composer) registry.composer = undefined;
		engine?.dispose();
		engine = undefined;
		ctx = undefined;
	});

	if (settings.shortcut) {
		pi.registerShortcut(settings.shortcut as Parameters<ExtensionAPI["registerShortcut"]>[0], {
			description: "Dictation: start, or stop and keep",
			handler: async () => {
				if (controller.phase.kind === "idle" || controller.phase.kind === "completed") await begin();
				else controller.toggle();
			},
		});
	}

	const SUBCOMMANDS: Record<string, string> = {
		start: "start a take",
		stop: "stop and keep",
		cancel: "discard the active take",
		retry: "transcribe the failed take again",
		undo: "undo the last insertion, or discard a failed take",
		model: "choose and download the transcription model",
		status: "model, microphone and the last error",
	};

	pi.registerCommand("dictate", {
		description: "Voice dictation: /dictate [start|stop|cancel|retry|undo|model|status]",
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
					if (controller.phase.kind === "idle" || controller.phase.kind === "completed") return begin();
					return controller.toggle();
				case "start":
					return begin();
				case "stop":
				case "cancel":
				case "retry":
				case "undo":
					return controller.act(sub);
				case "model":
					return void (await chooseModel(c));
				case "status":
					return status(c);
				default:
					c.ui.notify(`Unknown: /dictate ${sub}`, "warning");
			}
		},
	});

	async function status(c: ExtensionContext): Promise<void> {
		const entry = model();
		const lines = [
			`model: ${entry ? `${entry.name} (${formatSize(entry.size)}, ${entry.streaming ? "streaming" : "batch"}${isInstalled(agentDir, entry) ? "" : ", not downloaded"})` : settings.model}`,
			`microphone: ${await microphonePermission()} (on this machine)`,
			`live text: ${settings.partials} · style: ${settings.style} · language: ${settings.language} · shortcut: ${settings.shortcut || "none"}`,
			`state: ${controller.phase.kind}${controller.lastError ? ` · last error: ${controller.lastError}` : ""}`,
			...log.slice(-5).map((l) => `  ${l}`),
		];
		c.ui.notify(lines.join("\n"), controller.lastError ? "warning" : "info");
	}

	async function chooseModel(c: ExtensionContext, reason?: string): Promise<void> {
		const { version } = await transcribeLib();
		const list = modelsFor(settings.languages, version().version);
		const role = (r: string[]) => (r.includes("best") ? " · recommended" : r.includes("fast") ? " · fast" : r.includes("accurate") ? " · accurate" : "");
		const labels = list.map(({ entry, roles }) => {
			const mark = entry.id === settings.model ? "● " : "  ";
			const langs = entry.languages.length > 3 ? `${entry.languages.length} languages` : entry.languages.join(", ");
			const disk = isInstalled(agentDir, entry) ? " · downloaded" : "";
			return `${mark}${entry.name} · ${formatSize(entry.size)} · ${langs}${entry.streaming ? " · live" : ""}${role(roles)}${disk}`;
		});
		const title = `${reason ? `${reason}. ` : ""}Transcription model for ${settings.languages.join(" + ")}`;
		const picked = await c.ui.select(title, labels);
		if (!picked) return;
		const entry = list[labels.indexOf(picked)]!.entry;
		if (!isInstalled(agentDir, entry)) {
			const ok = await c.ui.confirm("Download model", `${entry.name} · ${formatSize(entry.size)} from huggingface.co, verified with sha256. It stays on this machine.`);
			if (!ok) return;
			if (!(await download(c, entry))) return;
		}
		settings = { ...settings, model: entry.id };
		writeState(agentDir, { model: entry.id });
		c.ui.notify(`Dictation model: ${entry.name}`, "info");
	}

	/** Download with a quota-style progress bar; Esc cancels. */
	async function download(c: ExtensionContext, entry: ModelEntry): Promise<boolean> {
		const abort = new AbortController();
		let received = 0;
		let total = entry.size;
		let error: string | undefined;
		let redraw = () => {};
		const work = downloadModel(
			agentDir,
			entry,
			(r, t) => {
				received = r;
				total = t;
				redraw();
			},
			abort.signal,
		);
		const done = await c.ui.custom<boolean>((tui, theme, _kb, finish) => {
			redraw = () => tui.requestRender();
			work.then(
				() => finish(true),
				(e) => {
					error = abort.signal.aborted ? undefined : e instanceof Error ? e.message : String(e);
					finish(false);
				},
			);
			return {
				invalidate() {},
				handleInput(data: string) {
					if (data === "\x1b" || data === "\x03") abort.abort();
				},
				render(width: number) {
					const cells = 10;
					const filled = Math.round((received / total) * cells);
					const bar = theme.fg("success", "▮".repeat(filled)) + theme.fg("dim", "▮".repeat(cells - filled));
					const pct = `${Math.floor((received / total) * 100)}%`;
					return [
						truncateToWidth(` ${theme.fg("mdLink", entry.name)}  ${bar} ${theme.fg("text", pct)} ${theme.fg("muted", `${formatSize(received)} / ${formatSize(total)}`)}`, width),
						truncateToWidth(theme.fg("dim", " esc to cancel"), width),
					];
				},
			};
		});
		if (error) c.ui.notify(`Download failed: ${error}`, "error");
		return done;
	}
}
