import { describe, expect, it, vi } from "vitest";
import { videoFixture } from "../../../../test/videoFixture";
import { inspectImage, inspectVideo } from "./imageProcessing";

/** Render a solid-colour image of the given size to a PNG blob. */
async function makeImageBlob(w: number, h: number): Promise<Blob> {
	const canvas = document.createElement("canvas");
	canvas.width = w;
	canvas.height = h;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.fillStyle = "#3366cc";
	ctx.fillRect(0, 0, w, h);
	return await new Promise<Blob>((resolve, reject) =>
		canvas.toBlob(
			(b) => (b ? resolve(b) : reject(new Error("toBlob failed"))),
			"image/png",
		),
	);
}

describe("inspectImage", () => {
	it("returns intrinsic dimensions and no thumbnail when it fits the box", async () => {
		const blob = await makeImageBlob(640, 480);
		const result = await inspectImage(blob, { w: 800, h: 600 });
		expect(result.width).toBe(640);
		expect(result.height).toBe(480);
		expect(result.thumbnail).toBeNull();
	});

	it("downscales a large image while preserving aspect ratio", async () => {
		const blob = await makeImageBlob(1600, 1200);
		const result = await inspectImage(blob, { w: 800, h: 600 });
		// Source dimensions are reported even when a thumbnail is produced.
		expect(result.width).toBe(1600);
		expect(result.height).toBe(1200);
		const thumb = result.thumbnail;
		expect(thumb).not.toBeNull();
		if (!thumb) return;
		expect(thumb.width).toBe(800);
		expect(thumb.height).toBe(600);
		expect(thumb.blob.size).toBeGreaterThan(0);
		// Source was PNG → thumbnail keeps PNG to preserve any alpha.
		expect(thumb.mimetype).toBe("image/png");
	});
});

describe("inspectVideo", () => {
	it("reads dimensions and duration and captures a real frame", async () => {
		const result = await inspectVideo(videoFixture(), { w: 800, h: 600 });
		expect(result).toMatchObject({ width: 1280, height: 720 });
		expect(result.durationMs).toBeGreaterThan(1500);
		expect(result.durationMs).toBeLessThan(2500);
		const thumb = result.thumbnail;
		if (!thumb) throw new Error("no poster captured");
		expect(thumb).toMatchObject({
			width: 800,
			height: 450,
			mimetype: "image/jpeg",
		});
		// Decode the poster: a black frame would mean we captured too early.
		const bitmap = await createImageBitmap(thumb.blob);
		const canvas = document.createElement("canvas");
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("no 2d context");
		ctx.drawImage(bitmap, 0, 0);
		const [r = 0, , b = 0] = ctx.getImageData(10, 10, 1, 1).data;
		expect(b).toBeGreaterThan(150);
		expect(b).toBeGreaterThan(r);
	});

	it("rejects bytes that aren't a video and releases the object URL", async () => {
		const revoke = vi.spyOn(URL, "revokeObjectURL");
		await expect(
			inspectVideo(new Blob(["nope"], { type: "video/mp4" })),
		).rejects.toThrow();
		expect(revoke).toHaveBeenCalledTimes(1);
		revoke.mockRestore();
	});
});
