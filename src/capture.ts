/**
 * Microphone capture on the machine running pi (@handy-computer/recorder, 16 kHz mono).
 * When pi runs remotely (SSH, a phone terminal), this is the host's microphone, not the phone's.
 *
 * `PI_YAP_AUDIO_FILE` (raw f32le, 16 kHz mono) replaces the microphone with a file
 * played in real time: used for tests and previews, never in normal use.
 */
import { readFileSync } from "node:fs";

export const SAMPLE_RATE = 16000;

export interface CaptureSinks {
	onAudio(samples: Float32Array): void;
	/** The device failed mid-take; audio so far is kept. */
	onFailure(error: CaptureError): void;
}

export interface Capture {
	/** Ends the take and releases the device. */
	stop(): Promise<void>;
}

export class CaptureError extends Error {
	readonly code: string;
	/** Nothing was recorded, so there is nothing to retry. */
	readonly fatal: boolean;
	constructor(code: string, message: string, fatal: boolean) {
		super(message);
		this.code = code;
		this.fatal = fatal;
	}
}

/** Where people grant microphone access, per platform. */
export const PERMISSION_HINT =
	process.platform === "darwin"
		? "allow it for this terminal in System Settings › Privacy & Security › Microphone"
		: process.platform === "win32"
			? "allow it in Settings › Privacy & security › Microphone"
			: "check that the input device is available and not muted (PulseAudio/PipeWire)";

const HINTS: Record<string, string> = {
	PermissionDenied: `microphone access denied: ${PERMISSION_HINT}`,
	DeviceUnavailable: "no microphone available",
	DeviceBusy: "the microphone is busy in another app",
	OpenTimedOut: "the microphone did not open in time",
	DeviceLost: "the microphone was disconnected",
	NoAudio: "the microphone delivered no audio",
};

function captureError(e: unknown, fatal: boolean): CaptureError {
	const code = (e as { code?: string })?.code ?? "Backend";
	const detail = (e as { detail?: string })?.detail;
	return new CaptureError(code, HINTS[code] ?? `microphone error (${code}${detail ? `: ${detail}` : ""})`, fatal);
}

type RecorderLib = typeof import("@handy-computer/recorder");
let recorderLib: Promise<RecorderLib> | undefined;
const loadRecorder = () => (recorderLib ??= import("@handy-computer/recorder"));

const audioFile = () => process.env.PI_YAP_AUDIO_FILE;

export async function microphonePermission(): Promise<string> {
	if (audioFile()) return "granted";
	return (await loadRecorder()).permissionStatus();
}

export async function openCapture(sinks: CaptureSinks): Promise<Capture> {
	const file = audioFile();
	if (file) return openFile(file, sinks);
	const { Recorder, SPEECH } = await loadRecorder();
	let recorder: Awaited<ReturnType<typeof Recorder.open>>;
	try {
		recorder = await Recorder.open({
			...SPEECH,
			collect: false, // the controller keeps its own copy, needed for live partials anyway
			onChunk: ({ samples }) => sinks.onAudio(samples),
			onFailure: (e) => sinks.onFailure(captureError(e, false)),
		});
		recorder.start();
	} catch (e) {
		throw captureError(e, true);
	}
	let stopped = false;
	return {
		async stop() {
			if (stopped) return;
			stopped = true;
			try {
				if (recorder.isRecording) await recorder.stop();
			} finally {
				await recorder.close();
			}
		},
	};
}

/** Plays a raw f32le 16 kHz mono file as if it came from the microphone, then silence. */
function openFile(path: string, sinks: CaptureSinks): Capture {
	const buf = readFileSync(path);
	const pcm = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
	const chunk = 480; // 30 ms, like SPEECH
	let at = 0;
	const timer = setInterval(() => {
		const piece = at < pcm.length ? pcm.slice(at, at + chunk) : new Float32Array(chunk);
		at += chunk;
		sinks.onAudio(piece);
	}, 30);
	return {
		async stop() {
			clearInterval(timer);
		},
	};
}
