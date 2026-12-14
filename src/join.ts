/**
 * Fits dictated text into the composer at the cursor, respecting what is around it:
 * a space after a word, none at the start of a line or after an opening bracket,
 * and a space before following text unless it starts with punctuation.
 */

const OPENERS = /[\s([{¿¡"'“‘«-]$/u;
const CLOSERS = /^[\s.,;:!?…)\]}"'”’»]/u;

export function fitInsertion(before: string, after: string, text: string): string {
	const t = text.replace(/\s+/g, " ").trim();
	if (!t) return "";
	const lead = before.length > 0 && !OPENERS.test(before) && !/^[.,;:!?…)]/u.test(t) ? " " : "";
	const tail = after.length > 0 && !CLOSERS.test(after) ? " " : "";
	return lead + t + tail;
}
