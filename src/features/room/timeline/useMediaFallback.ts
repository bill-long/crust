import {
	type Accessor,
	createEffect,
	createSignal,
	on,
	onCleanup,
} from "solid-js";
import { useClient } from "../../../client/client";
import { createMediaFetcher } from "../../../client/media";
import { mediaBlobType } from "../../../lib/mediaBlobType";

/**
 * Ceiling on a whole-file download into memory. The bytes actually received are
 * the hard limit, since the size in the event is sender-supplied and may be
 * understated. A claimed size over the limit is still taken at its word: some
 * homeservers send no Content-Length, so an honest oversized file would otherwise
 * cost the user the whole allowance before being refused. A sender who overstates
 * it only loses inline playback; the failure card still offers the download.
 */
export const MAX_FALLBACK_BYTES = 200 * 1024 * 1024;

export type MediaFallbackPhase =
	/** The element streams the homeserver URL directly (the normal case). */
	| "streaming"
	/** Streaming failed; the whole file is being downloaded. */
	| "downloading"
	/** The element plays the downloaded blob. */
	| "ready"
	| "download-failed"
	/** The complete file is in hand and the browser still can't play it. */
	| "unplayable"
	| "too-large"
	/** Streaming works for this file but broke, and it is too large to download. */
	| "interrupted";

/** Phases in which the failure card stands in for the player. */
export function isPlaybackFailure(phase: MediaFallbackPhase): boolean {
	return (
		phase === "download-failed" ||
		phase === "unplayable" ||
		phase === "too-large" ||
		phase === "interrupted"
	);
}

export interface MediaFallback {
	phase: Accessor<MediaFallbackPhase>;
	/** What the element should play: the streaming URL, nothing while the file
	 * downloads, then the blob URL. */
	src: Accessor<string | null>;
	/** Whether the element should start by itself: only to carry on a playback
	 * the user had running, never one they had paused. */
	autoplay: Accessor<boolean>;
	/** Whole percent downloaded, or null when the total size is unknown. */
	percent: Accessor<number | null>;
	onError: (e: Event & { currentTarget: HTMLMediaElement }) => void;
	onLoadedMetadata: (e: Event & { currentTarget: HTMLMediaElement }) => void;
	retry: () => void;
	/** Give up on a running download and return to the unplayed player. */
	cancel: () => void;
	/** Ref for both the player and the failure card, so that keyboard focus
	 * follows when one replaces the other. */
	focusRef: (el: HTMLElement) => void;
}

class TooLargeError extends Error {}

/**
 * Playback for unencrypted media that survives a homeserver without HTTP Range
 * support (Continuwuity answers every media request with a plain 200). A file
 * whose index sits at the end - any MP4/M4A not written "faststart" - can't be
 * streamed from such a server, so when the element errors we download the whole
 * file and play that instead.
 *
 * The caller's element must use `preload="none"`: an error then only follows a
 * press of play, so nothing is downloaded that the user didn't ask for.
 */
export function useMediaFallback(props: {
	/** Plaintext media URL; null disables the fallback entirely. */
	httpUrl: Accessor<string | null>;
	mimetype: Accessor<string | null>;
	size: Accessor<number | null>;
}): MediaFallback {
	const fetchMedia = createMediaFetcher(useClient().client);
	const [phase, setPhase] = createSignal<MediaFallbackPhase>("streaming");
	const [blobUrl, setBlobUrl] = createSignal<string | null>(null);
	const [percent, setPercent] = createSignal<number | null>(null);
	const [autoplay, setAutoplay] = createSignal(false);
	let abort: AbortController | null = null;
	/** The element got far enough to show that this file does stream. */
	let streamed = false;
	/** Position to restore when streaming broke partway through playback. */
	let resumeAt = 0;

	// A detached element can still raise its error, which must not start a
	// download that nothing is left to cancel.
	let disposed = false;

	/** The player or failure card currently shown. */
	let shown: HTMLElement | null = null;
	let carryFocus = false;
	const goTo = (next: MediaFallbackPhase): void => {
		// A player's wrapper also holds the download overlay and its button.
		const owner =
			shown instanceof HTMLMediaElement ? shown.parentElement : shown;
		if (owner?.contains(document.activeElement)) {
			if (isPlaybackFailure(next) !== isPlaybackFailure(phase())) {
				carryFocus = true;
			} else if (phase() === "downloading") {
				shown?.focus({ preventScroll: true });
			}
		}
		setPhase(next);
	};

	const reset = (): void => {
		abort?.abort();
		abort = null;
		const url = blobUrl();
		if (url) URL.revokeObjectURL(url);
		setBlobUrl(null);
		setPercent(null);
		setAutoplay(false);
		resumeAt = 0;
		streamed = false;
		goTo("streaming");
	};
	// Only a different file ends the download; an unrelated re-projection of the
	// same event yields the same key.
	createEffect(
		on(() => `${props.httpUrl()}|${props.mimetype()}`, reset, { defer: true }),
	);
	onCleanup(() => {
		disposed = true;
		reset();
	});

	const download = async (): Promise<void> => {
		const url = props.httpUrl();
		if (disposed || !url || phase() === "downloading") return;
		const mimetype = props.mimetype();
		const claimedSize = props.size();
		if (claimedSize !== null && claimedSize > MAX_FALLBACK_BYTES) {
			goTo(streamed ? "interrupted" : "too-large");
			return;
		}
		const controller = new AbortController();
		abort = controller;
		const { signal } = controller;
		setPercent(null);
		goTo("downloading");
		try {
			const res = await fetchMedia(url, signal);
			const declared = Number(res.headers.get("Content-Length"));
			if (declared > MAX_FALLBACK_BYTES) throw new TooLargeError();
			const total = declared || claimedSize;
			const chunks: Uint8Array<ArrayBuffer>[] = [];
			let received = 0;
			const reader = res.body?.getReader();
			while (reader) {
				const { done, value } = await reader.read();
				if (done) break;
				received += value.byteLength;
				if (received > MAX_FALLBACK_BYTES) throw new TooLargeError();
				chunks.push(value);
				if (total && !signal.aborted) {
					setPercent(Math.min(100, Math.floor((received / total) * 100)));
				}
			}
			signal.throwIfAborted();
			const type = mediaBlobType(mimetype, res.headers.get("Content-Type"));
			setBlobUrl(URL.createObjectURL(new Blob(chunks, { type })));
			goTo("ready");
		} catch (e) {
			// A cancelled download must not touch the state of its successor.
			if (signal.aborted) return;
			// Stops the transfer when we bailed out on size.
			controller.abort();
			if (!(e instanceof TooLargeError)) goTo("download-failed");
			else goTo(streamed ? "interrupted" : "too-large");
		}
	};

	return {
		phase,
		// No source while downloading: a mounted element would fetch the same bytes
		// again behind the overlay. Setting one afterwards is also what revives an
		// element that has errored.
		src: () =>
			phase() === "downloading" ? null : (blobUrl() ?? props.httpUrl()),
		autoplay: () => phase() !== "downloading" && autoplay(),
		percent,
		onError: (e) => {
			const el = e.currentTarget;
			// An element we already replaced has no say in what happens next.
			if (!el.isConnected) return;
			if (phase() === "ready") {
				if (el.currentTime > 0) {
					// One bad spot in a file that otherwise plays: rewind and leave the
					// player usable rather than taking the good part away.
					setAutoplay(false);
					resumeAt = 0;
					el.load();
					return;
				}
				goTo("unplayable");
				const url = blobUrl();
				if (url) URL.revokeObjectURL(url);
				setBlobUrl(null);
			} else if (phase() === "streaming") {
				// A retry that fails before loading anything must not erase what the
				// earlier attempt established about this file.
				resumeAt = el.currentTime || resumeAt;
				streamed ||=
					!Number.isNaN(el.duration) ||
					el.error?.code === MediaError.MEDIA_ERR_NETWORK;
				setAutoplay(!el.paused);
				void download();
			}
		},
		onLoadedMetadata: (e) => {
			if (resumeAt <= 0) return;
			e.currentTarget.currentTime = resumeAt;
			resumeAt = 0;
		},
		retry: () => {
			setAutoplay(true);
			// Too large to download, so streaming is the only thing to retry.
			if (phase() === "interrupted" || phase() === "too-large")
				goTo("streaming");
			else void download();
		},
		cancel: reset,
		focusRef: (el) => {
			shown = el;
			if (!carryFocus) return;
			carryFocus = false;
			// Refs run before the element is in the document.
			queueMicrotask(() => el.focus({ preventScroll: true }));
		},
	};
}
