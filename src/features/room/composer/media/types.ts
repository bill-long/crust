import type { TimelineEvent } from "../../timeline/useTimeline";
import type { EncryptedFile } from "./attachmentCrypto";

/** Broad media category derived from a file's MIME type. */
export type AttachmentKind = "image" | "video" | "audio" | "file";

/** MSC3245 voice-note metadata captured by the voice recorder; presence
 *  marks an audio attachment as a voice message on the wire. */
export interface VoiceMetadata {
	/** Playback length in milliseconds. */
	durationMs: number;
	/** MSC3246 amplitude samples, integers 0..1024 (about 100 samples). */
	waveform: number[];
}

/** Lifecycle of a queued attachment as it moves toward being sent. */
export type AttachmentStatus = "ready" | "uploading" | "error";

/**
 * A file the user has queued in the composer but not yet sent. Drives the
 * attachment tray UI and is consumed by {@link uploadAndSend}.
 */
export interface PendingAttachment {
	/** Stable id for keying UI rows and targeting removal. */
	id: string;
	file: File;
	kind: AttachmentKind;
	/** Object URL for image previews; `null` for non-image kinds. Revoked on removal. */
	previewUrl: string | null;
	/** Optional per-attachment caption. */
	caption: string;
	/**
	 * Optional caller-provided intrinsic dimensions. The upload path probes
	 * images and videos itself, so these are only a fallback and are not populated by the
	 * queue today.
	 */
	width?: number;
	height?: number;
	status: AttachmentStatus;
	/** Upload progress in the range 0..1. */
	progress: number;
	error?: string;
	/** Set for recorder-produced voice notes; threads through to
	 *  buildMediaContent's MSC3245 markers. */
	voice?: VoiceMetadata;
}

/** Matrix `info` block for an image/video event, including optional thumbnail. */
export interface MediaInfo {
	w?: number;
	h?: number;
	/** Playback length in ms (video/voice). */
	duration?: number;
	mimetype: string;
	size: number;
	/** mxc:// of a cleartext thumbnail (unencrypted rooms). */
	thumbnail_url?: string;
	/** EncryptedFile for the thumbnail ciphertext (encrypted rooms). */
	thumbnail_file?: EncryptedFile;
	thumbnail_info?: {
		w: number;
		h: number;
		mimetype: string;
		size: number;
	};
}

/** Arguments for {@link buildMediaContent}. */
export interface BuildMediaContentArgs {
	kind: AttachmentKind;
	/**
	 * mxc:// URI of the uploaded cleartext file (unencrypted rooms). Mutually
	 * exclusive with `file`; supply exactly one.
	 */
	contentUri?: string;
	/**
	 * EncryptedFile for the uploaded ciphertext (encrypted rooms), emitted as
	 * `content.file` in place of `content.url`. Mutually exclusive with
	 * `contentUri`.
	 */
	file?: EncryptedFile;
	filename: string;
	mimetype: string;
	size: number;
	caption?: string;
	width?: number;
	height?: number;
	/** Playback length of a video; voice notes carry theirs in `voice`. */
	durationMs?: number;
	thumbnail?: {
		/** mxc:// of the cleartext thumbnail; mutually exclusive with `file`. */
		contentUri?: string;
		/** EncryptedFile for the thumbnail ciphertext (encrypted rooms). */
		file?: EncryptedFile;
		mimetype: string;
		size: number;
		w: number;
		h: number;
	};
	/** Event being replied to, if any — attaches the reply relation. */
	replyTo?: TimelineEvent | null;
	/** MSC3245 voice-note metadata; emits the voice marker blocks. */
	voice?: VoiceMetadata;
}
