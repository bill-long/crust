export const SVG_TYPE = "image/svg+xml";

/**
 * The type to give a blob built from received media. A blob URL carries the
 * app's origin and the event's mimetype is written by its sender, so a document
 * type - text/html, or SVG and any other XML - must never reach one. Takes the first candidate that
 * names media, without its parameters; otherwise a neutral type, which media
 * elements sniff and which never renders as a document.
 */
export function mediaBlobType(
	...candidates: (string | null | undefined)[]
): string {
	for (const candidate of candidates) {
		const essence = candidate?.split(";")[0]?.trim().toLowerCase();
		if (essence?.endsWith("+xml")) continue;
		if (essence && /^(image|video|audio)\/[\w.+-]+$/.test(essence)) {
			return essence;
		}
	}
	return "application/octet-stream";
}
