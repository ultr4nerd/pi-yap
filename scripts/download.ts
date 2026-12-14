// Dev helper: node scripts/download.ts <model-id>...
import { homedir } from "node:os";
import { join } from "node:path";
import { downloadModel, findModel, formatSize, isInstalled } from "../src/models.ts";
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
for (const id of process.argv.slice(2)) {
	const entry = findModel(id);
	if (!entry) throw new Error(`unknown model ${id}`);
	if (isInstalled(agentDir, entry)) { console.log(`${id}: installed`); continue; }
	let last = 0;
	const t0 = Date.now();
	await downloadModel(agentDir, entry, (r, t) => {
		if (!t) return;
		const pct = Math.floor((r / t) * 100);
		if (pct >= last + 10) { last = pct; console.log(`${id}: ${pct}% of ${formatSize(t)}`); }
	});
	console.log(`${id}: done, verified, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
