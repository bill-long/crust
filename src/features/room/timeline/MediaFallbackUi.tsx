import { type Component, createSignal, Show } from "solid-js";
import { MediaFile } from "./MediaFile";
import type { MediaFallback } from "./useMediaFallback";

const actionClass =
	"shrink-0 rounded underline hover:text-text-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-hover disabled:cursor-not-allowed disabled:opacity-50";

/** Covers a plain video/audio player, which stays mounted underneath, while the
 * whole file downloads. The parent must be positioned. */
export const MediaDownloadOverlay: Component<{
	kind: "video" | "audio";
	fallback: MediaFallback;
}> = (props) => (
	<Show when={props.fallback.phase() === "downloading"}>
		<div class="absolute inset-0 flex flex-wrap items-center justify-center gap-x-2 rounded bg-surface-0/80 text-xs text-text-primary">
			<span role="status">
				Loading {props.kind}…
				<Show when={props.fallback.percent() !== null}>
					<span class="ml-1 tabular-nums" aria-hidden="true">
						{props.fallback.percent()}%
					</span>
				</Show>
			</span>
			<button type="button" class={actionClass} onClick={props.fallback.cancel}>
				Cancel
			</button>
		</div>
	</Show>
);

/** Replaces a plain video/audio player that can't play: says why, and always
 * leaves the user a way to get the file. */
export const MediaPlaybackFailure: Component<{
	kind: "video" | "audio";
	fallback: MediaFallback;
	httpUrl: string | null;
	mimetype: string | null;
	filename: string;
	size: number | null;
}> = (props) => {
	const message = (): string => {
		switch (props.fallback.phase()) {
			case "too-large":
				return `This ${props.kind} is too large to play here. Download it to play it.`;
			case "unplayable":
				return `This ${props.kind} can't be played here. Download it to play it.`;
			default:
				return `Couldn't load this ${props.kind}.`;
		}
	};
	const canRetry = (): boolean => props.fallback.phase() !== "unplayable";
	// Retrying unmounts this card, which would cancel a save in progress.
	const [saving, setSaving] = createSignal(false);
	return (
		<div
			ref={props.fallback.focusRef}
			tabIndex={-1}
			class="mt-1 max-w-[min(100%,24rem)] rounded"
		>
			<div class="flex items-center gap-2 text-xs text-text-muted">
				<p role="alert">{message()}</p>
				<Show when={canRetry()}>
					<button
						type="button"
						disabled={saving()}
						class={`${actionClass} text-text-secondary`}
						onClick={props.fallback.retry}
					>
						Try again
					</button>
				</Show>
			</div>
			<MediaFile
				httpUrl={props.httpUrl}
				file={null}
				mimetype={props.mimetype}
				filename={props.filename}
				size={props.size}
				isEncrypted={false}
				onBusyChange={setSaving}
			/>
		</div>
	);
};
