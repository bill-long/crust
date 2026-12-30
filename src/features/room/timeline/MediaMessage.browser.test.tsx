import type { MatrixClient } from "matrix-js-sdk";
import { createSignal } from "solid-js";
import "../../../styles/global.css";
import { videoFixture } from "../../../test/videoFixture";

vi.mock("../../../client/client", () => ({
	useClient: () => ({
		client: {
			baseUrl: "https://example.com",
			getAccessToken: () => "test-token",
			isVersionSupported: async () => true,
		} as unknown as MatrixClient,
	}),
}));

/**
 * Browser-mode round-trip for the encrypted non-image media renderers
 * (Media Phase 5, #279): download ciphertext → verify → decrypt → play /
 * download the plaintext, with a closed failure on tamper. Uses real WebCrypto
 * and a stubbed `fetch` serving ciphertext produced exactly like the Phase 4
 * send path (AES-256-CTR + SHA-256 of the ciphertext).
 */

import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EncryptedFileInfo } from "../composer/media/attachmentCrypto";
import { createDecryptedObjectUrl } from "../composer/media/useDecryptedMedia";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";
import { MediaAudio } from "./MediaAudio";
import { MediaFile } from "./MediaFile";
import { MediaVideo } from "./MediaVideo";
import { MAX_FALLBACK_BYTES } from "./useMediaFallback";

function bytesToBase64Unpadded(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/=+$/, "");
}
function bytesToBase64Url(bytes: Uint8Array): string {
	return bytesToBase64Unpadded(bytes).replace(/\+/g, "-").replace(/\//g, "_");
}

async function encryptAttachment(
	plaintext: Uint8Array,
): Promise<{ file: EncryptedFileInfo; ciphertext: ArrayBuffer }> {
	const keyBytes = crypto.getRandomValues(new Uint8Array(32));
	const counter = new Uint8Array(16);
	counter.set(crypto.getRandomValues(new Uint8Array(8)), 0);
	const key = await crypto.subtle.importKey(
		"raw",
		keyBytes,
		{ name: "AES-CTR" },
		false,
		["encrypt"],
	);
	const data = new Uint8Array(new ArrayBuffer(plaintext.byteLength));
	data.set(plaintext);
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-CTR", counter, length: 64 },
		key,
		data,
	);
	const digest = await crypto.subtle.digest("SHA-256", ciphertext);
	return {
		ciphertext,
		file: {
			url: "mxc://example.com/ciphertext",
			key: { k: bytesToBase64Url(keyBytes) },
			iv: bytesToBase64Unpadded(counter),
			hashes: { sha256: bytesToBase64Unpadded(new Uint8Array(digest)) },
			v: "v2",
		},
	};
}

function stubFetch(body: ArrayBuffer): void {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(body, { status: 200 })),
	);
}

function tamperFirstByte(buffer: ArrayBuffer): void {
	const bytes = new Uint8Array(buffer);
	const first = bytes[0];
	if (first === undefined)
		throw new Error("cannot tamper with an empty buffer");
	bytes[0] = first ^ 0xff;
}

function EncryptedImageProbe(props: {
	file: EncryptedFileInfo;
	mimetype: string;
}) {
	const media = createDecryptedObjectUrl(
		() => "https://hs.example/cipher",
		() => props.file,
		() => props.mimetype,
	);
	return <img src={media.url() ?? undefined} alt="" />;
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("encrypted MediaVideo", () => {
	it("decrypts on play and renders the plaintext as a blob URL", async () => {
		const { file, ciphertext } = await encryptAttachment(
			new TextEncoder().encode("decrypted-video-bytes"),
		);
		stubFetch(ciphertext);

		const { findByLabelText } = render(() => (
			<MediaVideo
				httpUrl="https://hs.example/cipher"
				file={file}
				mimetype="video/mp4"
				size={null}
				posterUrl={null}
				label="clip.mp4"
				isEncrypted={true}
				reserveWidth={320}
				reserveHeight={240}
			/>
		));

		// Click-to-load: nothing is fetched until the user activates the player.
		expect(fetch).not.toHaveBeenCalled();
		const play = await findByLabelText("Play video: clip.mp4");
		fireEvent.click(play);

		const video = (await findByLabelText("clip.mp4")) as HTMLVideoElement;
		expect(video.getAttribute("src")).toMatch(/^blob:/);
	});

	it("fails closed (no <video>) when the ciphertext is tampered", async () => {
		const { file, ciphertext } = await encryptAttachment(
			new Uint8Array([1, 2, 3, 4]),
		);
		const corrupted = ciphertext.slice(0);
		tamperFirstByte(corrupted);
		stubFetch(corrupted);

		const { findByLabelText, findByText, queryByLabelText } = render(() => (
			<MediaVideo
				httpUrl="https://hs.example/cipher"
				file={file}
				mimetype="video/mp4"
				size={null}
				posterUrl={null}
				label="clip.mp4"
				isEncrypted={true}
				reserveWidth={320}
				reserveHeight={240}
			/>
		));

		fireEvent.click(await findByLabelText("Play video: clip.mp4"));
		await findByText(/couldn't decrypt video/i);
		expect(queryByLabelText("clip.mp4")).toBeNull();
	});

	it("decrypts info.thumbnail_file eagerly and shows it as a poster before play", async () => {
		// Distinct keys/ciphertexts for the video and its thumbnail, served by
		// URL so the eager poster decrypt and the click-gated video decrypt each
		// resolve their own bytes.
		const video = await encryptAttachment(
			new TextEncoder().encode("video-bytes"),
		);
		const thumb = await encryptAttachment(
			// A real PNG header so the decrypted blob is a plausible image.
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				url.includes("thumb")
					? new Response(thumb.ciphertext, { status: 200 })
					: new Response(video.ciphertext, { status: 200 }),
			),
		);

		const { container, findByLabelText } = render(() => (
			<MediaVideo
				httpUrl="https://hs.example/cipher-video"
				file={video.file}
				mimetype="video/mp4"
				size={null}
				posterUrl={null}
				thumbnailUrl="https://hs.example/cipher-thumb"
				thumbnailFile={thumb.file}
				thumbnailMimetype="image/png"
				label="clip.mp4"
				isEncrypted={true}
				reserveWidth={320}
				reserveHeight={240}
			/>
		));

		// The poster image appears on the idle placeholder before any play click,
		// sourced from the decrypted blob (not the ciphertext URL).
		await waitFor(() => {
			const posterImg = container.querySelector("img");
			expect(posterImg?.getAttribute("src")).toMatch(/^blob:/);
		});

		// And it carries through to the playing <video> as the poster attribute.
		fireEvent.click(await findByLabelText("Play video: clip.mp4"));
		const playing = (await findByLabelText("clip.mp4")) as HTMLVideoElement;
		expect(playing.getAttribute("src")).toMatch(/^blob:/);
		await waitFor(() =>
			expect(playing.getAttribute("poster")).toMatch(/^blob:/),
		);
	});

	it("fails open (no poster, play affordance intact) when the thumbnail is tampered", async () => {
		const video = await encryptAttachment(
			new TextEncoder().encode("video-bytes"),
		);
		const thumb = await encryptAttachment(new Uint8Array([1, 2, 3, 4]));
		const corruptedThumb = thumb.ciphertext.slice(0);
		tamperFirstByte(corruptedThumb);
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				url.includes("thumb")
					? new Response(corruptedThumb, { status: 200 })
					: new Response(video.ciphertext, { status: 200 }),
			),
		);

		const { container, findByLabelText } = render(() => (
			<MediaVideo
				httpUrl="https://hs.example/cipher-video"
				file={video.file}
				mimetype="video/mp4"
				size={null}
				posterUrl={null}
				thumbnailUrl="https://hs.example/cipher-thumb"
				thumbnailFile={thumb.file}
				thumbnailMimetype="image/png"
				label="clip.mp4"
				isEncrypted={true}
				reserveWidth={320}
				reserveHeight={240}
			/>
		));

		// The tampered thumbnail decrypt fails (fail-open): no poster <img> on the
		// placeholder, and the video still plays — with no poster attribute — once
		// activated. By the time the playing <video> appears the poster decrypt has
		// settled, so a missing poster reflects the fail-open, not a race.
		const play = await findByLabelText("Play video: clip.mp4");
		expect(container.querySelector("img")).toBeNull();
		fireEvent.click(play);
		const playing = (await findByLabelText("clip.mp4")) as HTMLVideoElement;
		expect(playing.getAttribute("src")).toMatch(/^blob:/);
		expect(playing.getAttribute("poster")).toBeNull();
	});
});

describe("encrypted SVG", () => {
	it("renders without an app-origin URL", async () => {
		const { file, ciphertext } = await encryptAttachment(
			new TextEncoder().encode(
				'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>',
			),
		);
		stubFetch(ciphertext);
		const view = render(() => (
			<EncryptedImageProbe file={file} mimetype="image/svg+xml" />
		));
		await waitFor(() => {
			const img = view.container.querySelector("img");
			expect(img?.src).toMatch(/^data:image\/svg\+xml;base64,/);
			expect(img?.naturalWidth).toBe(16);
		});
	});
});

describe("encrypted MediaAudio", () => {
	it("decrypts on load and renders the plaintext as a blob URL", async () => {
		const { file, ciphertext } = await encryptAttachment(
			new TextEncoder().encode("decrypted-audio-bytes"),
		);
		stubFetch(ciphertext);

		const { findByLabelText } = render(() => (
			<MediaAudio
				httpUrl="https://hs.example/cipher"
				file={file}
				mimetype="audio/mpeg"
				size={null}
				label="song.mp3"
				isEncrypted={true}
			/>
		));

		expect(fetch).not.toHaveBeenCalled();
		fireEvent.click(await findByLabelText("Load audio: song.mp3"));

		const audio = (await findByLabelText("song.mp3")) as HTMLAudioElement;
		expect(audio.getAttribute("src")).toMatch(/^blob:/);
	});
});

// The `src` isn't a video, so pressing play makes Chromium raise a genuine load
// error, as it does when a server without Range support can't stream the file.
describe("plain media that can't be streamed", () => {
	const url = "data:video/mp4,unplayable";
	const absoluteUrl = "https://example.com/_matrix/media/v3/download/x/clip";

	function renderVideo(
		overrides: {
			size?: number | null;
			mimetype?: string;
			dims?: [number, number];
		} = {},
	) {
		const [src, setSrc] = createSignal(url);
		const [label, setLabel] = createSignal("clip.webm");
		const [mimetype, setMimetype] = createSignal(
			overrides.mimetype ?? "video/webm",
		);
		const view = render(() => (
			<MediaVideo
				httpUrl={src()}
				file={null}
				mimetype={mimetype()}
				size={overrides.size ?? null}
				posterUrl={null}
				label={label()}
				isEncrypted={false}
				reserveWidth={overrides.dims?.[0] ?? 1280}
				reserveHeight={overrides.dims?.[1] ?? 720}
			/>
		));
		const video = () => view.container.querySelector("video");
		const pressPlay = (): void => {
			const el = video();
			if (!el) throw new Error("no player");
			el.muted = true;
			el.play().catch(() => {});
		};
		return { ...view, video, pressPlay, setSrc, setLabel, setMimetype };
	}

	/** A fetch that stays pending until aborted, recording its signals. */
	function stubPendingFetch(): AbortSignal[] {
		const signals: AbortSignal[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) => {
						const signal = init.signal;
						if (!signal) throw new Error("Missing cancellation signal");
						signals.push(signal);
						signal.addEventListener("abort", () => reject(signal.reason));
					}),
			),
		);
		return signals;
	}

	it("downloads and plays the whole file, only after play is pressed", async () => {
		const clip = videoFixture();
		const fetchMock = vi.fn(async () => new Response(clip));
		vi.stubGlobal("fetch", fetchMock);
		const view = renderVideo({ size: clip.size });
		const before = view.video()?.getBoundingClientRect();
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(fetchMock).not.toHaveBeenCalled();

		view.pressPlay();
		await waitFor(() => expect(view.video()?.src).toMatch(/^blob:/));
		await waitFor(() => expect(view.video()?.videoWidth).toBe(1280));
		await waitFor(() => expect(view.video()?.currentTime).toBeGreaterThan(0));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		// The player's box is the same before and after the swap.
		const after = view.video()?.getBoundingClientRect();
		expect(after?.width).toBe(before?.width);
		expect(after?.height).toBe(before?.height);
		expect(before && before.width / before.height).toBeCloseTo(16 / 9, 1);
	});

	it("never gives the blob a document type from the event", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(videoFixture())),
		);
		const mint = vi.spyOn(URL, "createObjectURL");
		const view = renderVideo({ mimetype: "text/html" });
		view.pressPlay();
		await waitFor(() => expect(mint).toHaveBeenCalled());
		const blob = mint.mock.calls[0]?.[0];
		expect(blob).toBeInstanceOf(Blob);
		// The response's own type stands in for the refused one.
		expect((blob as Blob).type).toBe("video/webm");
	});

	it("doesn't start playing something the user had paused", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(videoFixture())),
		);
		const view = renderVideo();
		const el = view.video();
		if (!el) throw new Error("no player");
		el.muted = true;
		expect(el.paused).toBe(true);
		fireEvent.error(el);
		await waitFor(() => expect(view.video()?.src).toMatch(/^blob:/));
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(view.video()?.paused).toBe(true);
	});

	it.each([
		["straight away", false],
		["after a failed download and a retry", true],
	])("resumes where streaming broke %s", async (_name, failFirst) => {
		const fetchMock = vi.fn(async () => new Response(videoFixture()));
		if (failFirst) {
			fetchMock.mockResolvedValueOnce(new Response(null, { status: 502 }));
		}
		vi.stubGlobal("fetch", fetchMock);
		const view = renderVideo();
		const el = view.video();
		if (!el) throw new Error("no player");
		// Paused, so that the position only moves if we restore it.
		Object.defineProperty(el, "currentTime", {
			value: 1.8,
			configurable: true,
		});
		fireEvent.error(el);
		// Hand the real property back before the blob loads.
		Reflect.deleteProperty(el, "currentTime");
		if (failFirst) {
			fireEvent.click(await view.findByRole("button", { name: "Try again" }));
		}
		await waitFor(() => expect(view.video()?.videoWidth).toBe(1280));
		await waitFor(() =>
			expect(view.video()?.currentTime).toBeGreaterThanOrEqual(1.8),
		);
		// A retry is a request to play; otherwise a paused video stays paused.
		if (!failFirst) expect(view.video()?.paused).toBe(true);
	});

	it("shows an unclipped focus outline on the player", () => {
		const view = renderVideo();
		const box = view.video()?.parentElement;
		if (!box) throw new Error("no player");
		expect(getComputedStyle(box).overflow).toBe("visible");
	});

	it.each<[number, number]>([
		[1, 1],
		[1, 1000],
		[300, 300],
	])(
		"stays usable and adopts the real size when the event claims %ix%i",
		async (w, h) => {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response(videoFixture())),
			);
			const view = renderVideo({ dims: [w, h] });
			const before = view.video()?.getBoundingClientRect();
			expect(before?.width).toBeGreaterThanOrEqual(64);
			expect(before?.height).toBeGreaterThanOrEqual(64);
			view.pressPlay();
			await waitFor(() => expect(view.video()?.videoWidth).toBe(1280));
			await waitFor(() => {
				const r = view.video()?.getBoundingClientRect();
				expect(r && r.width / r.height).toBeCloseTo(16 / 9, 1);
			});
		},
	);

	it("lets a file too large to download go back to streaming", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const view = renderVideo({ size: MAX_FALLBACK_BYTES + 1 });
		const el = view.video();
		if (!el) throw new Error("no player");
		// Metadata had loaded, so this file streams; the connection broke.
		Object.defineProperty(el, "duration", { value: 600 });
		fireEvent.error(el);
		await view.findByText("Couldn't load this video.");
		fireEvent.click(view.getByRole("button", { name: "Try again" }));
		expect(view.video()?.getAttribute("src")).toBe(url);
		// Still offline: the retry fails before metadata, which must not turn
		// into a dead end or a claim that the file can't be streamed.
		expect(await view.findByText("Couldn't load this video.")).toBeTruthy();
		expect(view.getByRole("button", { name: "Try again" })).toBeTruthy();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("refuses an oversized response before reading its body", async () => {
		const pull = vi.fn();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(new ReadableStream({ pull }, { highWaterMark: 0 }), {
						headers: { "Content-Length": String(MAX_FALLBACK_BYTES + 1) },
					}),
			),
		);
		const view = renderVideo();
		view.pressPlay();
		await view.findByText(/too large to play here/);
		expect(pull).not.toHaveBeenCalled();
	});

	it("offers a retry when the download fails, and the retry plays", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(null, { status: 502 }))
			.mockResolvedValue(new Response(videoFixture()));
		vi.stubGlobal("fetch", fetchMock);
		const view = renderVideo();
		view.pressPlay();
		const retry = await view.findByRole("button", { name: "Try again" });
		expect(view.getByText("Couldn't load this video.")).toBeTruthy();
		fireEvent.click(retry);
		await waitFor(() => expect(view.video()?.videoWidth).toBe(1280));
	});

	it("offers the file when the browser can't play even the whole download", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("not a video")),
		);
		const view = renderVideo();
		view.pressPlay();
		await view.findByText(/can't be played here/);
		expect(view.getByRole("button", { name: /Download clip/ })).toBeTruthy();
		expect(view.queryByRole("button", { name: "Try again" })).toBeNull();
	});

	it("doesn't start a download the event says is too large", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const view = renderVideo({ size: MAX_FALLBACK_BYTES + 1 });
		view.pressPlay();
		await view.findByText(/too large to play here/);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("stops a download that outgrows the limit despite a small claimed size", async () => {
		const chunk = new Uint8Array(MAX_FALLBACK_BYTES / 4);
		const cancelled = vi.fn();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async (_url: string, init: RequestInit) =>
					new Response(
						new ReadableStream({
							start: () =>
								init.signal?.addEventListener("abort", cancelled, {
									once: true,
								}),
							pull: (controller) => controller.enqueue(chunk),
						}),
					),
			),
		);
		const view = renderVideo({ size: 10 });
		view.pressPlay();
		await view.findByText(/too large to play here/);
		expect(cancelled).toHaveBeenCalled();
	});

	it("cancels on a new file or unmount, but not on an unrelated refresh", async () => {
		const signals = stubPendingFetch();
		const view = renderVideo();
		view.pressPlay();
		await waitFor(() => expect(signals).toHaveLength(1));
		expect(view.getByRole("status").textContent).toContain("Loading video");

		view.setLabel("renamed.webm");
		expect(signals[0]?.aborted).toBe(false);

		view.setSrc(`${url}2`);
		expect(signals[0]?.aborted).toBe(true);
		await waitFor(() => expect(view.queryByRole("status")).toBeNull());

		view.pressPlay();
		await waitFor(() => expect(signals).toHaveLength(2));
		const detached = view.video();
		view.unmount();
		expect(signals[1]?.aborted).toBe(true);
		if (!detached) throw new Error("no player");
		fireEvent.error(detached);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(signals).toHaveLength(2);
	});

	it("can play again after an edit changes only the type mid-download", async () => {
		const signals = stubPendingFetch();
		const view = renderVideo();
		view.pressPlay();
		await waitFor(() => expect(signals).toHaveLength(1));
		view.setMimetype("video/mp4");
		expect(signals[0]?.aborted).toBe(true);
		await waitFor(() => expect(view.queryByRole("status")).toBeNull());
		view.pressPlay();
		await waitFor(() => expect(signals).toHaveLength(2));
	});

	it("doesn't stream behind the overlay while a retry downloads", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 502 })),
		);
		const view = renderVideo();
		view.pressPlay();
		const retry = await view.findByRole("button", { name: "Try again" });
		stubPendingFetch();
		fireEvent.click(retry);
		await view.findByRole("status");
		expect(view.video()?.hasAttribute("src")).toBe(false);
		expect(view.video()?.autoplay).toBe(false);
	});

	it("ignores a replaced player when the file is edited after a failure", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 502 }));
		vi.stubGlobal("fetch", fetchMock);
		const view = renderVideo();
		const replaced = view.video();
		if (!replaced) throw new Error("no player");
		view.pressPlay();
		await view.findByRole("button", { name: "Try again" });
		view.setSrc(`${url}2`);
		await waitFor(() => expect(view.video()).not.toBeNull());
		fireEvent.error(replaced);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(view.video()?.autoplay).toBe(false);
	});

	it("cancels a download and lets play start it again", async () => {
		const signals = stubPendingFetch();
		const view = renderVideo();
		view.pressPlay();
		const cancel = await view.findByRole("button", { name: "Cancel" });
		cancel.focus();
		fireEvent.click(cancel);
		expect(signals[0]?.aborted).toBe(true);
		expect(view.queryByRole("status")).toBeNull();
		expect(document.activeElement).toBe(view.video());
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(signals).toHaveLength(1);
		view.pressPlay();
		await waitFor(() => expect(signals).toHaveLength(2));
	});

	it("keeps keyboard focus as the failure card and player trade places", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 502 })),
		);
		const view = renderVideo();
		view.video()?.focus();
		view.pressPlay();
		const retry = await view.findByRole("button", { name: "Try again" });
		await waitFor(() =>
			expect(document.activeElement?.contains(retry)).toBe(true),
		);
		expect(document.activeElement).not.toBe(document.body);
		stubPendingFetch();
		retry.focus();
		fireEvent.click(retry);
		await waitFor(() => expect(view.video()).not.toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(view.video()));
	});

	it.each([
		["finishes", 200],
		["fails", 502],
	])(
		"keeps focus when a download %s while Cancel is focused",
		async (_name, status) => {
			let release!: (r: Response) => void;
			vi.stubGlobal(
				"fetch",
				vi.fn(
					() =>
						new Promise<Response>((resolve) => {
							release = resolve;
						}),
				),
			);
			const view = renderVideo();
			view.pressPlay();
			(await view.findByRole("button", { name: "Cancel" })).focus();
			await waitFor(() => expect(release).toBeTruthy());
			release(new Response(status === 200 ? videoFixture() : null, { status }));
			await waitFor(() => expect(view.queryByRole("status")).toBeNull());
			await waitFor(() => {
				const active = document.activeElement;
				if (status === 200) expect(active).toBe(view.video());
				else
					expect(
						active?.contains(view.getByRole("button", { name: "Try again" })),
					).toBe(true);
				expect(active).not.toBe(document.body);
			});
		},
	);

	it("rewinds instead of removing a player that breaks partway", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(videoFixture())),
		);
		const view = renderVideo();
		view.pressPlay();
		await waitFor(() => expect(view.video()?.currentTime).toBeGreaterThan(0));
		const el = view.video();
		if (!el) throw new Error("no player");
		fireEvent.error(el);
		expect(view.video()).toBe(el);
		expect(el.src).toMatch(/^blob:/);
		expect(el.currentTime).toBe(0);
		view.pressPlay();
		await waitFor(() => expect(el.currentTime).toBeGreaterThan(0));
	});

	it("doesn't let a retry cancel a save in progress", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 502 })),
		);
		const view = renderVideo();
		view.pressPlay();
		const retry = await view.findByRole("button", { name: "Try again" });
		const signals = stubPendingFetch();
		fireEvent.click(view.getByRole("button", { name: /Download clip/ }));
		await waitFor(() => expect(signals).toHaveLength(1));
		expect(retry.hasAttribute("disabled")).toBe(true);
	});

	it("reserves the size it will play at for a very wide video", () => {
		const view = renderVideo({ dims: [1920, 300] });
		const r = view.video()?.getBoundingClientRect();
		expect(r?.width).toBeCloseTo(384, 0);
		expect(r?.height).toBeCloseTo(64, 0);
	});

	it("authenticates the download as the owning client", async () => {
		const fetchMock = vi.fn(
			async (_url: string, _init: RequestInit) => new Response(videoFixture()),
		);
		vi.stubGlobal("fetch", fetchMock);
		const view = renderVideo();
		view.setSrc(absoluteUrl);
		// The real host is irrelevant: raise the failure directly.
		const el = view.video();
		if (!el) throw new Error("no player");
		fireEvent.error(el);
		await waitFor(() => expect(fetchMock).toHaveBeenCalled());
		const [requested, init] = fetchMock.mock.calls[0] ?? [];
		expect(requested).toContain("/_matrix/client/v1/media/download/");
		expect(new Headers(init?.headers).get("Authorization")).toBe(
			"Bearer test-token",
		);
	});

	it("gives audio the same fallback", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(videoFixture())),
		);
		const view = render(() => (
			<MediaAudio
				httpUrl={url}
				file={null}
				mimetype="audio/mp4"
				size={null}
				label="song.m4a"
				isEncrypted={false}
			/>
		));
		const audio = view.container.querySelector("audio");
		if (!audio) throw new Error("no player");
		audio.focus();
		fireEvent.error(audio);
		await waitFor(() =>
			expect(view.container.querySelector("audio")?.src).toMatch(/^blob:/),
		);
		expect(document.activeElement).toBe(audio);
	});
});

it("starts a replacement encrypted audio file from the beginning", async () => {
	const { file, ciphertext } = await encryptAttachment(
		new Uint8Array(await videoFixture().arrayBuffer()),
	);
	stubFetch(ciphertext);
	const [src, setSrc] = createSignal("https://hs.example/one");
	const view = render(() => (
		<MediaAudio
			httpUrl={src()}
			file={file}
			mimetype="audio/webm"
			size={null}
			label="song"
			isEncrypted={true}
		/>
	));
	const load = async (): Promise<HTMLAudioElement> => {
		fireEvent.click(await view.findByLabelText("Load audio: song"));
		return (await view.findByLabelText("song")) as HTMLAudioElement;
	};
	const first = await load();
	Object.defineProperty(first, "currentTime", { value: 1.5 });
	fireEvent.error(first);
	setSrc("https://hs.example/two");
	const second = await load();
	const seek = vi.fn();
	Object.defineProperty(second, "currentTime", { get: () => 0, set: seek });
	fireEvent(second, new Event("loadedmetadata"));
	expect(seek).not.toHaveBeenCalled();
});

describe("encrypted MediaFile", () => {
	it("decrypts on click and saves the plaintext blob", async () => {
		const { file, ciphertext } = await encryptAttachment(
			new TextEncoder().encode("decrypted-file-bytes"),
		);
		stubFetch(ciphertext);

		// Capture the download without triggering a real navigation, and confirm
		// a Blob (not the ciphertext URL) is what gets saved.
		const createObjUrl = vi
			.spyOn(URL, "createObjectURL")
			.mockReturnValue("blob:fake");
		vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		const anchorClick = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});

		const { findByLabelText } = render(() => (
			<MediaFile
				httpUrl="https://hs.example/cipher"
				file={file}
				mimetype="application/pdf"
				filename="report.pdf"
				size={2048}
				isEncrypted={true}
			/>
		));

		fireEvent.click(await findByLabelText(/download report\.pdf/i));

		await waitFor(() => expect(anchorClick).toHaveBeenCalled());
		expect(createObjUrl).toHaveBeenCalledTimes(1);
		const firstObjectUrlCall = createObjUrl.mock.calls[0];
		if (firstObjectUrlCall === undefined) {
			throw new Error("download did not create an object URL");
		}
		expect(firstObjectUrlCall[0]).toBeInstanceOf(Blob);
	});

	it("fails closed (shows an error, no download) when the ciphertext is tampered", async () => {
		const { file, ciphertext } = await encryptAttachment(
			new Uint8Array([5, 6, 7, 8]),
		);
		const corrupted = ciphertext.slice(0);
		tamperFirstByte(corrupted);
		stubFetch(corrupted);

		const anchorClick = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});

		const { findByLabelText, findByText } = render(() => (
			<MediaFile
				httpUrl="https://hs.example/cipher"
				file={file}
				mimetype="application/pdf"
				filename="report.pdf"
				size={2048}
				isEncrypted={true}
			/>
		));

		fireEvent.click(await findByLabelText(/download report\.pdf/i));
		await findByText(/couldn't download file/i);
		expect(anchorClick).not.toHaveBeenCalled();
	});
});

describe("authenticated plain MediaFile", () => {
	it("downloads through client/v1 when legacy access is disabled and prevents duplicate clicks", async () => {
		let release!: () => void;
		const requested: string[] = [];
		const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
			requested.push(url);
			if (
				!url.includes("/_matrix/client/v1/media/") ||
				new Headers(init.headers).get("Authorization") !== "Bearer test-token"
			)
				return new Response(null, { status: 404 });
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return new Response("file bytes");
		});
		vi.stubGlobal("fetch", fetchMock);
		const urls = vi.spyOn(URL, "createObjectURL");
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		const view = render(() => (
			<MediaFile
				httpUrl="https://example.com/_matrix/media/v3/download/example.com/file"
				file={null}
				mimetype="text/plain"
				filename="notes.txt"
				size={10}
				isEncrypted={false}
			/>
		));
		const button = view.getByRole("button", { name: /Download notes/ });
		fireEvent.click(button);
		await waitFor(() => expect(requested).toHaveLength(1));
		fireEvent.click(button);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		release();
		await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
		const blob = urls.mock.calls[0]?.[0];
		expect(blob).toBeInstanceOf(Blob);
		expect(await (blob as Blob).text()).toBe("file bytes");
		expect(requested[0]).toContain("/_matrix/client/v1/media/download/");
	});

	it("cancels a pending download when its owning component is removed", async () => {
		let signal: AbortSignal | null | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) => {
						signal = init.signal;
						signal?.addEventListener("abort", () => reject(signal?.reason));
					}),
			),
		);
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		const view = render(() => (
			<MediaFile
				httpUrl="https://example.com/_matrix/media/v3/download/example.com/file"
				file={null}
				mimetype={null}
				filename="file"
				size={null}
				isEncrypted={false}
			/>
		));
		fireEvent.click(view.getByRole("button"));
		await waitFor(() => expect(signal).toBeTruthy());
		view.unmount();
		expect(signal?.aborted).toBe(true);
		expect(click).not.toHaveBeenCalled();
	});
});

it("opens a lightbox image through authenticated media when legacy downloads fail", async () => {
	const windows: Window[] = [];
	const realOpen = window.open.bind(window);
	const open = vi.spyOn(window, "open").mockImplementation((...args) => {
		const tab = realOpen(...args);
		if (tab) windows.push(tab);
		return tab;
	});
	const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
		if (
			url !==
				"https://example.com/_matrix/client/v1/media/download/remote.example/image" ||
			new Headers(init?.headers).get("Authorization") !== "Bearer test-token"
		) {
			return new Response(null, { status: 404 });
		}
		return new Response(
			'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>',
			{ headers: { "Content-Type": "image/svg+xml" } },
		);
	});
	vi.stubGlobal("fetch", fetchMock);
	const image: LightboxImage = {
		eventId: "$image",
		fullUrl:
			"https://example.com/_matrix/media/v3/download/remote.example/image",
		filename: "image.svg",
		mimetype: "image/svg+xml",
		size: 100,
		width: 16,
		height: 16,
		senderName: "Alice",
		timestamp: 1700000000000,
		isEncrypted: false,
		encryptedFile: null,
	};
	try {
		const view = render(() => (
			<ImageLightbox open={() => true} image={() => image} onClose={() => {}} />
		));
		fireEvent.click(
			view.getByRole("button", { name: "Open image in new window" }),
		);
		await waitFor(() =>
			expect(windows[0]?.document.querySelector("img")?.naturalWidth).toBe(16),
		);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(open.mock.calls[0]?.[0]).toBe("about:blank");
		expect(windows[0]?.location.href).toBe("about:blank");
		expect(windows[0]?.document.querySelector("img")?.src).toMatch(
			/^data:image\/svg\+xml;base64,/,
		);
		fetchMock.mockImplementation(
			async () => new Response(null, { status: 404 }),
		);
		fireEvent.click(
			view.getByRole("button", { name: "Open image in new window" }),
		);
		await waitFor(() =>
			expect(view.getByText("Couldn't open this image.")).toBeTruthy(),
		);
		expect(windows[1]?.closed).toBe(true);
	} finally {
		for (const tab of windows) tab.close();
	}
});

it.each(["close", "switch", "descriptor"])(
	"cancels pending lightbox actions on %s without unmounting",
	async (action) => {
		const windows: Window[] = [];
		const realOpen = window.open.bind(window);
		vi.spyOn(window, "open").mockImplementation((...args) => {
			const tab = realOpen(...args);
			if (tab) windows.push(tab);
			return tab;
		});
		const signals: AbortSignal[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						const signal = init.signal;
						if (!signal) throw new Error("Missing cancellation signal");
						signals.push(signal);
						signal.addEventListener(
							"abort",
							() => reject(new DOMException("Cancelled", "AbortError")),
							{ once: true },
						);
					}),
			),
		);
		const [open, setOpen] = createSignal(true);
		const [image, setImage] = createSignal<LightboxImage>({
			eventId: "$image",
			fullUrl:
				"https://example.com/_matrix/media/v3/download/remote.example/image",
			filename: "image.svg",
			mimetype: "image/svg+xml",
			size: 100,
			width: 16,
			height: 16,
			senderName: "Alice",
			timestamp: 1700000000000,
			isEncrypted: false,
			encryptedFile: null,
		});
		try {
			const view = render(() => (
				<ImageLightbox
					open={open}
					image={image}
					onClose={() => setOpen(false)}
				/>
			));
			fireEvent.click(
				view.getByRole("button", { name: "Open image in new window" }),
			);
			fireEvent.click(view.getByRole("button", { name: "Download image" }));
			fireEvent.click(view.getByRole("button", { name: "Download image" }));
			await waitFor(() => expect(signals).toHaveLength(2));
			setImage({ ...image(), senderName: "Updated display name" });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(signals.every((signal) => !signal.aborted)).toBe(true);
			if (action === "close") setOpen(false);
			else if (action === "descriptor")
				setImage({
					...image(),
					mimetype: "image/png",
					filename: "updated.png",
				});
			else
				setImage({
					...image(),
					eventId: "$next",
					fullUrl: `${image().fullUrl}2`,
				});
			await waitFor(() =>
				expect(signals.every((signal) => signal.aborted)).toBe(true),
			);
			expect(windows[0]?.closed).toBe(true);
			setOpen(true);
			await waitFor(() =>
				expect(
					view
						.getByRole("button", { name: "Open image in new window" })
						.hasAttribute("disabled"),
				).toBe(false),
			);
			fireEvent.click(
				view.getByRole("button", { name: "Open image in new window" }),
			);
			await waitFor(() => expect(signals).toHaveLength(3));
			expect(signals[2]?.aborted).toBe(false);
		} finally {
			cleanup();
			for (const tab of windows) tab.close();
		}
	},
);
