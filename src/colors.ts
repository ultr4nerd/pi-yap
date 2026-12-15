/**
 * The approved palette, resolved from the active pi theme (no fixed hex):
 *   rose  → `error` (Catppuccin-style themes render it #f38ba8, the handoff's rose)
 *   mint  → `success`
 *   amber → `warning` (setup, download, initialization only); its scanner trail is
 *           `dim` mixed toward `warning` (55 %)
 * Mixing is in sRGB: in OKLCH the hue swings around the wheel on the way (dim→rose passed
 * through lavender and purple, dim→amber through green).
 *   fg / muted / dim → `text` / `muted` / `dim`
 *   rose low / mid / high → `dim` mixed toward `error` (30 / 55 / 80 %)
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { mixColors } from "@earendil-works/pi-tui";
import type { Painter } from "./rail.ts";

const MIX = { 1: 0.3, 2: 0.55, 3: 0.8 } as const;

export function painterFor(theme: Theme): Painter {
	const c = theme.colors as Record<string, Parameters<typeof mixColors>[0]>;
	const rose = c.error!;
	const base = c.dim ?? c.muted!;
	const tones = { 1: mixColors(base, rose, MIX[1], "srgb"), 2: mixColors(base, rose, MIX[2], "srgb"), 3: mixColors(base, rose, MIX[3], "srgb") };
	const amberTrail = mixColors(base, c.warning!, MIX[2], "srgb");
	return {
		rose: (s) => theme.fg("error", s),
		level: (n, s) => (n === 4 ? theme.fg("error", s) : theme.style(s, { fg: tones[n] })),
		mint: (s) => theme.fg("success", s),
		amber: (s) => theme.fg("warning", s),
		amberTrail: (s) => theme.style(s, { fg: amberTrail }),
		fg: (s) => theme.fg("text", s),
		muted: (s) => theme.fg("muted", s),
		dim: (s) => theme.fg("dim", s),
	};
}
