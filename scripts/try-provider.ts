// Dev check: node scripts/try-provider.ts <model-id> <file.f32> [partials]
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findModel, modelPath } from "../src/models.ts";
import { createTake, Engine } from "../src/provider.ts";
const agentDir = join(homedir(), ".pi", "agent");
const [id, file, partials] = process.argv.slice(2);
const entry = findModel(id!)!;
const buf = readFileSync(file!);
const pcm = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const engine = new Engine(modelPath(agentDir, entry));
let t = Date.now();
await engine.load();
console.log(`load ${Date.now() - t}ms`);
const seen: string[] = [];
const take = await createTake(engine, { language: process.env.LANG_HINT, style: "clean", partials: partials === "partials", onPartial: () => {
	const p = take.partial!; const line = `${p.committed} ⟨${p.tentative}⟩`; if (seen.at(-1) !== line) { seen.push(line); console.log("  partial:", line); }
} });
// feed in real time (30 ms chunks)
for (let i = 0; i < pcm.length; i += 480) { take.push(pcm.subarray(i, i + 480)); await new Promise((r) => setTimeout(r, 30)); }
t = Date.now();
const text = await take.finish(pcm, new AbortController().signal);
console.log(`final (${Date.now() - t}ms after stop, ${(pcm.length / 16000).toFixed(1)}s audio): ${text}`);
engine.dispose();
