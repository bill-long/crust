import { type Component, createSignal, onCleanup, Show } from "solid-js";
import { useClient } from "../../../client/client";
import { createMediaFetcher } from "../../../client/media";
import { formatBytes } from "../../../lib/formatBytes";
import { saveBlobToDisk } from "../../../lib/saveBlob";
import {
	decryptAttachment,
	type EncryptedFileInfo,
} from "../composer/media/attachmentCrypto";

/** Download attachments through the owning account before saving. Encrypted
 * files are verified and decrypted first; failures stay beside the chip. */
export const MediaFile: Component<{
	/** Full (unscaled) http URL — plaintext for plain files, ciphertext for encrypted. */
	httpUrl: string | null;
	/** Validated EncryptedFile descriptor; null for plain files (and for a malformed encrypted descriptor — fail closed). */
	file: EncryptedFileInfo | null;
	mimetype: string | null;
	/** Plaintext mimetype for the decrypted blob; null falls back to the browser default. */
	filename: string;
	size: number | null;
	/** Authoritative: when true, `httpUrl` is ciphertext and must be decrypted, never linked directly. */
	isEncrypted: boolean;
	/** Told when a download starts and ends, for a parent that could unmount it. */
	onBusyChange?: (busy: boolean) => void;
}> = (props) => {
	const fetchMedia = createMediaFetcher(useClient().client);
	const abort = new AbortController();
	onCleanup(() => abort.abort());
	const [busy, setBusy] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);

	const sizeLabel = (): string =>
		props.size !== null ? formatBytes(props.size) : "";

	// `filename` comes from untrusted event content; saveBlobToDisk
	// sanitizes it before use.
	const triggerSave = (blob: Blob, filename: string): void =>
		saveBlobToDisk(blob, filename);

	// Encrypted download: fetch ciphertext → verify+decrypt → save the
	// plaintext blob. Fail closed (inline error) on a missing descriptor,
	// download failure, hash mismatch, or decrypt error.
	const download = async (): Promise<void> => {
		if (busy()) return;
		setError(null);
		// Snapshot every input before the first await: the descriptor, URL,
		// mimetype, and name must stay consistent for the whole download even if
		// an edit rewrites this event's content mid-flight (otherwise we could
		// decrypt old ciphertext with a new key, or save with a mismatched
		// type/name).
		const url = props.httpUrl;
		const file = props.file;
		const encrypted = props.isEncrypted;
		const mimetype = props.mimetype;
		const filename = props.filename;
		// `isEncrypted` is authoritative, so a null descriptor means a malformed
		// `content.file` — there is nothing safe to download.
		if (!url || (encrypted && !file)) {
			setError("This file can't be decrypted.");
			return;
		}
		setBusy(true);
		props.onBusyChange?.(true);
		try {
			const res = await fetchMedia(url, abort.signal);
			let blob: Blob;
			if (encrypted && file) {
				const plaintext = await decryptAttachment(
					await res.arrayBuffer(),
					file,
				);
				blob = new Blob([plaintext], mimetype ? { type: mimetype } : undefined);
			} else {
				blob = await res.blob();
			}
			abort.signal.throwIfAborted();
			triggerSave(blob, filename);
		} catch {
			if (!abort.signal.aborted) setError("Couldn't download file.");
		} finally {
			setBusy(false);
			props.onBusyChange?.(false);
		}
	};

	const DownloadIcon = () => (
		<svg
			class="h-4 w-4 shrink-0 text-text-muted"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="2"
			aria-hidden="true"
		>
			<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
			<polyline points="7 10 12 15 17 10" />
			<line x1="12" y1="15" x2="12" y2="3" />
		</svg>
	);

	const FileMeta = () => (
		<span class="flex min-w-0 flex-col text-left">
			<span class="truncate text-sm text-text-secondary">{props.filename}</span>
			<Show when={sizeLabel()}>
				<span class="text-xs text-text-disabled tabular-nums">
					{sizeLabel()}
				</span>
			</Show>
		</span>
	);

	const chipClass =
		"mt-1 flex h-12 max-w-[min(100%,24rem)] items-center gap-2 rounded bg-surface-2 px-3 text-text-secondary transition-colors hover:bg-surface-3 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-hover";

	return (
		<Show
			when={props.httpUrl || props.isEncrypted}
			fallback={
				<div class={`${chipClass} cursor-default hover:bg-surface-2`}>
					<DownloadIcon />
					<FileMeta />
					<span class="ml-auto text-xs text-text-disabled">Unavailable</span>
				</div>
			}
		>
			<div class="mt-1 flex max-w-[min(100%,24rem)] flex-col gap-1">
				<button
					type="button"
					class={`${chipClass} mt-0 disabled:cursor-progress disabled:opacity-70`}
					onClick={download}
					disabled={busy()}
					aria-label={`Download ${props.filename}${sizeLabel() ? `, ${sizeLabel()}` : ""}`}
				>
					<DownloadIcon />
					<FileMeta />
					<Show when={busy()}>
						<span class="ml-auto text-xs text-text-disabled" aria-busy="true">
							Downloading…
						</span>
					</Show>
				</button>
				<Show when={error()}>
					<p class="text-xs text-danger-text" role="alert">
						{error()}
					</p>
				</Show>
			</div>
		</Show>
	);
};
