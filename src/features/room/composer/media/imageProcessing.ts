/**
 * Canvas-backed image and video-frame helpers. Isolated here so the rest of the media
 * pipeline (classification, content building, upload orchestration) stays
 * free of DOM/canvas dependencies and unit-testable without a browser.
 */

/** Maximum thumbnail box. Mirrors the size the timeline requests for inline images. */
export const THUMBNAIL_MAX = { w: 800, h: 600 } as const;

/** Generated thumbnail blob plus its scaled dimensions. */
export interface Thumbnail {
	blob: Blob;
	width: number;
	height: number;
	mimetype: string;
}

/**
 * Result of inspecting an image for upload: its intrinsic dimensions plus an
 * optional downscaled thumbnail (`null` when the image already fits the box).
 */
export interface ImageInspection {
	width: number;
	height: number;
	thumbnail: Thumbnail | null;
}

/**
 * Decode an image once to read its intrinsic dimensions and, when it exceeds
 * the thumbnail box, render a downscaled thumbnail from the same bitmap. The
 * thumbnail is JPEG unless the source has an alpha-capable format (PNG/WebP),
 * which we keep as PNG to preserve transparency.
 */
export async function inspectImage(
	file: Blob,
	max: { w: number; h: number } = THUMBNAIL_MAX,
): Promise<ImageInspection> {
	const bitmap = await createImageBitmap(file);
	const width = bitmap.width;
	const height = bitmap.height;

	// Fits the box → no separate thumbnail; the full upload is its own thumb.
	if (width <= max.w && height <= max.h) {
		bitmap.close();
		return { width, height, thumbnail: null };
	}

	const scale = Math.min(max.w / width, max.h / height);
	const tw = Math.max(1, Math.round(width * scale));
	const th = Math.max(1, Math.round(height * scale));

	// PNG/WebP/GIF can carry transparency; encode their thumbnails as PNG so we
	// don't flatten alpha onto an opaque background.
	const keepAlpha =
		file.type === "image/png" ||
		file.type === "image/webp" ||
		file.type === "image/gif";
	const mimetype = keepAlpha ? "image/png" : "image/jpeg";
	let blob: Blob | null;
	try {
		blob = await renderScaled(bitmap, tw, th, mimetype);
	} finally {
		bitmap.close();
	}
	if (!blob) return { width, height, thumbnail: null };

	return {
		width,
		height,
		thumbnail: { blob, width: tw, height: th, mimetype },
	};
}

/** Draw `source` at the given size and encode it; null without a 2D context. */
async function renderScaled(
	source: CanvasImageSource,
	width: number,
	height: number,
	mimetype: string,
): Promise<Blob | null> {
	if (typeof OffscreenCanvas !== "undefined") {
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.drawImage(source, 0, 0, width, height);
		return await canvas.convertToBlob({ type: mimetype, quality: 0.85 });
	}
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;
	ctx.drawImage(source, 0, 0, width, height);
	return await new Promise<Blob>((resolve, reject) => {
		canvas.toBlob(
			(b) => (b ? resolve(b) : reject(new Error("toBlob failed"))),
			mimetype,
			0.85,
		);
	});
}

/** What a video upload advertises about itself. */
export interface VideoInspection {
	width: number;
	height: number;
	/** Null when the container doesn't declare a length. */
	durationMs: number | null;
	/** A still frame; null when one couldn't be captured. */
	thumbnail: Thumbnail | null;
}

/** Bounds each wait on the decoder, so an odd file can't hold up its upload. */
const VIDEO_STEP_TIMEOUT_MS = 5000;

function nextVideoEvent(
	video: HTMLVideoElement,
	type: "loadedmetadata" | "seeked",
	timeoutMs: number,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const finish = (error?: Error): void => {
			clearTimeout(timer);
			video.removeEventListener(type, onEvent);
			video.removeEventListener("error", onError);
			if (error) reject(error);
			else resolve();
		};
		const onEvent = (): void => finish();
		const onError = (): void => finish(new Error("Couldn't decode video"));
		const timer = setTimeout(
			() => finish(new Error("Timed out decoding video")),
			timeoutMs,
		);
		video.addEventListener(type, onEvent);
		video.addEventListener("error", onError);
	});
}

/**
 * Read a video's dimensions and duration and capture a poster frame. Rejects
 * when the browser can't decode it at all; a failure to capture only the frame
 * still resolves with the dimensions.
 */
export async function inspectVideo(
	file: Blob,
	max: { w: number; h: number } = THUMBNAIL_MAX,
	timeoutMs: number = VIDEO_STEP_TIMEOUT_MS,
): Promise<VideoInspection> {
	const url = URL.createObjectURL(file);
	const video = document.createElement("video");
	video.muted = true;
	video.playsInline = true;
	video.preload = "auto";
	try {
		const metadata = nextVideoEvent(video, "loadedmetadata", timeoutMs);
		video.src = url;
		await metadata;
		const width = video.videoWidth;
		const height = video.videoHeight;
		if (!width || !height) throw new Error("No video track");
		const seconds = video.duration;
		const known = Number.isFinite(seconds) && seconds > 0;

		let thumbnail: Thumbnail | null = null;
		try {
			// Slightly in: the very first frame is often black.
			const seeked = nextVideoEvent(video, "seeked", timeoutMs);
			video.currentTime = known ? Math.min(1, seconds / 2) : 0.1;
			await seeked;
			const scale = Math.min(max.w / width, max.h / height, 1);
			const w = Math.max(1, Math.round(width * scale));
			const h = Math.max(1, Math.round(height * scale));
			const blob = await renderScaled(video, w, h, "image/jpeg");
			if (blob) {
				thumbnail = { blob, width: w, height: h, mimetype: "image/jpeg" };
			}
		} catch {
			// The poster is optional; the dimensions are still worth sending.
		}
		return {
			width,
			height,
			durationMs: known ? Math.round(seconds * 1000) : null,
			thumbnail,
		};
	} finally {
		// Release the decoder before revoking its source.
		video.removeAttribute("src");
		video.load();
		URL.revokeObjectURL(url);
	}
}
