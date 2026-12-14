// Dev check: prints dBFS per 100 ms window from the real microphone, and what the meter makes of it.
import { Recorder, SPEECH } from "@handy-computer/recorder";
import { SignalMeter } from "../src/meter.ts";
const meter = new SignalMeter({ sampleRate: 16000 });
let acc: number[] = [];
const rows: string[] = [];
const rec = await Recorder.open({ ...SPEECH, collect: false, onChunk: ({ samples }) => {
	for (const s of samples) acc.push(s);
	meter.push(samples);
	if (acc.length >= 1600) {
		const rms = Math.sqrt(acc.reduce((a, b) => a + b * b, 0) / acc.length);
		rows.push(`${(20 * Math.log10(Math.max(rms, 1e-7))).toFixed(1).padStart(6)} dB  floor ${meter.noiseFloorDb.toFixed(1)}  ${meter.history.join("")}`);
		acc = [];
	}
}});
rec.start();
await new Promise((r) => setTimeout(r, Number(process.argv[2] ?? 6000)));
await rec.stop(); await rec.close();
console.log(rows.join("\n"));
