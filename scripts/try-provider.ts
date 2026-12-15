// Dev check: node scripts/try-provider.ts <model-id> <file.f32> [partials]
// Feeds a 16 kHz f32le file in real time through the VAD and a take, like the extension does.
import { readFileSync } from "node:fs";
import { Engine } from "../src/engine.ts";
import { findModel, modelPath, isInstalled } from "../src/models.ts";
import { LocalProvider } from "../src/providers.ts";
import { createTake } from "../src/take.ts";
import { Framer, Vad } from "../src/vad.ts";
const [id, file, partials] = process.argv.slice(2);
const entry = findModel(id!)!;
const buf = readFileSync(file!);
const pcm = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const engine = new Engine(modelPath(entry));
const provider = new LocalProvider(entry, () => engine, () => isInstalled(entry));
const vad = new Vad();
let t = Date.now();
await engine.load();
console.log(`load ${Date.now() - t}ms`);
const seen: string[] = [];
const take = await createTake(provider, {
	language: process.env.LANG_HINT ?? "auto", languages: ["es", "en"], style: "clean", partials: partials === "partials",
	onPartial: () => {
		const p = take.partial; if (!p) return;
		const line = `${p.committed} ⟨${p.tentative}⟩`; if (seen.at(-1) !== line) { seen.push(line); console.log("  partial:", line); }
	},
});
let kept = 0;
const filter = vad.createFilter((s, probs) => { kept += s.length; take.push(s, probs); }, entry.streaming);
const framer = new Framer();
for (let i = 0; i < pcm.length; i += 480) { framer.push(pcm.subarray(i, i + 480), (f) => filter.push(f)); await new Promise((r) => setTimeout(r, 30)); }
framer.flush((f) => filter.push(f));
await filter.finish();
t = Date.now();
const text = await take.finish(new AbortController().signal);
console.log(`VAD kept ${(kept / 16000).toFixed(1)}s of ${(pcm.length / 16000).toFixed(1)}s · final ${Date.now() - t}ms after stop: ${text}`);
engine.dispose(); await vad.dispose();
