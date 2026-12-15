// Dev helper: node scripts/download.ts <model-id>...
import { downloadModel, findModel, formatSize, isInstalled } from "../src/models.ts";
for (const id of process.argv.slice(2)) {
	const entry = findModel(id);
	if (!entry) throw new Error(`unknown model ${id}`);
	if (isInstalled(entry)) { console.log(`${id}: installed`); continue; }
	let last = 0;
	const t0 = Date.now();
	await downloadModel(entry, (r, t) => {
		if (!t) return;
		const pct = Math.floor((r / t) * 100);
		if (pct >= last + 10) { last = pct; console.log(`${id}: ${pct}% of ${formatSize(t)}`); }
	});
	console.log(`${id}: done, verified, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
