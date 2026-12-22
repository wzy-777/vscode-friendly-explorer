import * as vscode from 'vscode';
import { itemUriKey } from '../utils';

export type TClipboardEntry = {
	id: string,
	kind: "folder" | "image" | "file",
	name: string,
	uri: vscode.Uri,
};

/** Entries remembered by Cut/Copy; URIs survive navigation, ids do not. */
export type TClipboardState = {
	items: TClipboardEntry[],
	isCut: boolean,
};

export type TClipboardStateMessage = {
	command: "POST.gallery.clipboardState",
	count: number,
	isCut: boolean,
	ids: string[],
};

/** Build the POST.gallery.clipboardState payload for one panel. */
export function clipboardStateMessage(
	state: TClipboardState | undefined,
): TClipboardStateMessage {
	const items = state?.items ?? [];
	return {
		command: "POST.gallery.clipboardState",
		count: items.length,
		isCut: state?.isCut === true,
		// Cut items are dimmed; copied items are not.
		ids: state?.isCut ? items.map(item => item.id) : [],
	};
}

/**
 * Whether `current` still holds the entries captured when a Paste was pressed.
 *
 * Compare contents by id/URI, not object identity or position: a Cut that
 * re-selected the same items while this paste waited creates a new clipboard
 * object, and re-sorting can change the resolved order. Either way those
 * source URIs were just moved, so the clipboard must be cleared.
 */
export function clipboardMatches(
	current: TClipboardState | undefined,
	snapshot: TClipboardState,
): boolean {
	if (!current || current.isCut !== snapshot.isCut) { return false; }
	if (current.items.length !== snapshot.items.length) { return false; }
	const snapshotUris = new Map(snapshot.items.map(item => [item.id, itemUriKey(item.uri)]));
	return current.items.every(item =>
		snapshotUris.get(item.id) === itemUriKey(item.uri));
}

/** Whether two clipboard entries identify the same source item. */
function clipboardEntryKey(item: TClipboardEntry) {
	return `${item.id}\u0000${itemUriKey(item.uri)}`;
}

/**
 * Whether `current` shows that an earlier paste already consumed `snapshot`
 * (cleared it, or reduced it to the items that failed), so another paste that
 * was waiting for that operation must not run against the stale snapshot.
 *
 * A clipboard replaced by an unrelated Cut/Copy is not "consumed": a paste
 * that waited for a navigation still applies the snapshot the user pressed
 * Paste on, as documented.
 */
export function clipboardConsumedByPaste(
	current: TClipboardState | undefined,
	snapshot: TClipboardState,
): boolean {
	if (!snapshot.isCut) { return false; }
	if (!current) { return true; }
	if (!current.isCut) { return false; }
	if (clipboardMatches(current, snapshot)) { return false; }
	if (current.items.length >= snapshot.items.length) { return false; }
	const snapshotKeys = new Set(snapshot.items.map(clipboardEntryKey));
	return current.items.every(item => snapshotKeys.has(clipboardEntryKey(item)));
}

/**
 * Owns the Cut/Copy clipboard for all gallery panels in this window.
 *
 * With sharing enabled (the default) every panel reads and writes one
 * clipboard, and a change is broadcast to every attached panel. With sharing
 * disabled each panel keeps its own clipboard.
 */
export class GalleryClipboard<TPanel extends object> {
	private sharedState: TClipboardState | undefined;
	private readonly localStates = new Map<TPanel, TClipboardState | undefined>();
	private readonly listeners = new Map<
		TPanel,
		(state: TClipboardState | undefined) => void
	>();
	private sharedEnabled: boolean;
	/**
	 * Panel currently running a paste. Paste operations are window-wide
	 * serialized so two tabs can never race renames/copies on the same source
	 * files or invalidate each other's clipboard cleanup.
	 */
	private pasteOwner: TPanel | undefined;

	constructor(sharedEnabled: boolean) {
		this.sharedEnabled = sharedEnabled;
	}

	/** Start notifying `listener` whenever this panel's clipboard changes. */
	attach(panel: TPanel, listener: (state: TClipboardState | undefined) => void) {
		this.listeners.set(panel, listener);
	}

	/** Stop tracking `panel`; the shared clipboard drops with the last panel. */
	detach(panel: TPanel) {
		this.listeners.delete(panel);
		this.localStates.delete(panel);
		// Match the per-panel lifecycle: once the last panel is gone there is
		// nothing left to paste into, so drop the shared clipboard too.
		if (this.listeners.size === 0) { this.sharedState = undefined; }
	}

	/** The clipboard `panel` should paste from. */
	get(panel: TPanel): TClipboardState | undefined {
		return this.sharedEnabled ? this.sharedState : this.localStates.get(panel);
	}

	/** Replace `panel`'s clipboard and notify the affected panels. */
	set(panel: TPanel, state: TClipboardState | undefined) {
		if (this.sharedEnabled) {
			// A paste can finish after its own panel closed: still broadcast to
			// the remaining panels, but never retain state once none are left.
			if (this.listeners.size === 0) {
				this.sharedState = undefined;
				return;
			}
			this.sharedState = state;
			for (const listener of this.listeners.values()) { listener(state); }
			return;
		}
		// Never store a clipboard for a panel that is no longer attached.
		if (!this.listeners.has(panel)) { return; }
		this.localStates.set(panel, state);
		this.listeners.get(panel)?.(state);
	}

	/**
	 * Switch between shared and per-panel clipboards. Both stores are cleared
	 * so content from the previous mode cannot reappear later; every attached
	 * panel is told its clipboard is now empty.
	 */
	setShared(enabled: boolean) {
		if (this.sharedEnabled === enabled) { return; }
		this.sharedEnabled = enabled;
		this.sharedState = undefined;
		this.localStates.clear();
		for (const listener of this.listeners.values()) { listener(undefined); }
	}

	/**
	 * Enter the window-wide paste guard. Returns false while another paste is
	 * still running, so the caller can reject the overlapping request.
	 */
	tryBeginPaste(panel: TPanel): boolean {
		if (this.pasteOwner !== undefined) { return false; }
		this.pasteOwner = panel;
		return true;
	}

	/** Release the paste guard; a non-owner cannot release someone else's paste. */
	endPaste(panel: TPanel) {
		if (this.pasteOwner === panel) { this.pasteOwner = undefined; }
	}

	/** Whether any panel currently owns the paste guard. */
	isPasting() {
		return this.pasteOwner !== undefined;
	}

	/** Forget stored clipboard content (extension deactivation). */
	reset() {
		this.sharedState = undefined;
		this.localStates.clear();
	}
}
