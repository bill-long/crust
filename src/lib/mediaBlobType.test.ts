import { describe, expect, it } from "vitest";
import { mediaBlobType } from "./mediaBlobType";

describe("mediaBlobType", () => {
	it.each([
		[["video/mp4"], "video/mp4"],
		[["audio/ogg; codecs=opus"], "audio/ogg"],
		[["IMAGE/PNG"], "image/png"],
		[[null, "video/webm"], "video/webm"],
		[["text/html", "video/webm"], "video/webm"],
		[["image/svg+xml"], "application/octet-stream"],
		[["video/x+xml"], "application/octet-stream"],
		[["text/html"], "application/octet-stream"],
		[["video/mp4,text/html"], "application/octet-stream"],
		[[null, undefined], "application/octet-stream"],
	])("%j -> %s", (candidates, expected) => {
		expect(mediaBlobType(...candidates)).toBe(expected);
	});
});
