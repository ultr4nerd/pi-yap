/**
 * A small log file for diagnosing problems after the fact (as Pi Voice keeps one):
 * <agentDir>/pi-yap/pi-yap.log, rotated to pi-yap.log.1 past 512 KB. Never throws.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX_BYTES = 512 * 1024;

export class Log {
	readonly path: string;
	readonly recent: string[] = [];

	constructor(agentDir: string) {
		this.path = join(agentDir, "pi-yap", "pi-yap.log");
	}

	write(message: string): void {
		const now = new Date();
		const pad = (n: number, w = 2) => String(n).padStart(w, "0");
		// Local time, like the rest of the user's day; the offset keeps it unambiguous.
		const off = -now.getTimezoneOffset();
		const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${off >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`;
		const line = `${stamp} ${message}`;
		this.recent.push(`${stamp.slice(11, 19)} ${message}`);
		if (this.recent.length > 20) this.recent.shift();
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			try {
				if (statSync(this.path).size > MAX_BYTES) renameSync(this.path, `${this.path}.1`);
			} catch {
				// no log yet
			}
			appendFileSync(this.path, `${line}\n`);
		} catch {
			// a log must never break dictation
		}
	}
}
