import * as vscode from 'vscode';
import { isEqualOrParentUri, itemUriKey } from '../utils';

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

/**
 * Record of a Cut paste that finished and cleared or shrank its snapshot
 * (all items moved, or only the failed subset left on the clipboard).
 */
export type TClipboardConsumption = {
	snapshot: TClipboardState,
	remaining: TClipboardState | undefined,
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

/** Content identity for comparing clipboard states (order-independent). */
function clipboardStateKey(state: TClipboardState | undefined) {
	if (!state) { return "none"; }
	return `${state.isCut ? "cut" : "copy"}|${state.items
		.map(item => `${item.id}\u0000${itemUriKey(item.uri)}`)
		.sort()
		.join("\u0001")}`;
}

/**
 * Whether `current` shows that an earlier paste already consumed `snapshot`
 * (cleared it, or reduced it to the items that failed), so another paste that
 * was waiting for that operation must not run against the stale snapshot.
 *
 * Consumption must be recorded by the paste that actually shrank the
 * clipboard (`GalleryClipboard.markPasteConsumed`) and followed through
 * retries/pruning (`noteClipboardShrunk`). Inferring it from "any strict
 * subset" misclassifies unrelated changes that also shrink the Cut clipboard
 * — watcher pruning of missing sources, a preflight that dropped missing items
 * before aborting on a conflict, or a new Cut of just some of the same items —
 * and silently cancels a pending paste that could run.
 *
 * A clipboard replaced by an unrelated Cut/Copy is not "consumed": a paste
 * that waited for a navigation still applies the snapshot the user pressed
 * Paste on, as documented.
 */
export function clipboardConsumedByPaste(
	current: TClipboardState | undefined,
	snapshot: TClipboardState,
	consumed: readonly TClipboardConsumption[] = [],
): boolean {
	if (!snapshot.isCut) { return false; }
	if (!current) { return true; }
	if (!current.isCut) { return false; }
	if (clipboardMatches(current, snapshot)) { return false; }
	// Follow every recorded consumption lineage that starts at `snapshot`: the
	// same Cut may be pasted again (retry of failed items) or shrink further
	// after a prune while another paste is still waiting.
	let frontier = consumed
		.filter(entry => clipboardMatches(entry.snapshot, snapshot))
		.map(entry => entry.remaining);
	const visited = new Set<string>();
	for (let depth = 0; depth <= consumed.length && frontier.length > 0; depth++) {
		for (const state of frontier) {
			if (state && clipboardMatches(current, state)) { return true; }
		}
		const next: Array<TClipboardState | undefined> = [];
		for (const state of frontier) {
			if (!state) { continue; }
			const key = clipboardStateKey(state);
			if (visited.has(key)) { continue; }
			visited.add(key);
			for (const entry of consumed) {
				if (clipboardMatches(entry.snapshot, state)) { next.push(entry.remaining); }
			}
		}
		frontier = next;
	}
	return false;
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
	/** Whether the panel that owns the paste guard has been closed since. */
	private pasteOwnerDetached = false;
	/** Source entries of the paste in flight, used to block overlapping edits. */
	private pastingEntries: TClipboardEntry[] = [];
	/** Destination folder of the paste in flight, if resolved. */
	private pasteTargetUri: vscode.Uri | undefined;
	private readonly pasteStateListeners = new Set<(busy: boolean) => void>();
	/** Recent Cut pastes that cleared or shrank their snapshot. */
	private readonly consumed: TClipboardConsumption[] = [];
	/** URIs touched by delete/move/rename operations currently in flight. */
	private readonly activeMutations = new Map<TPanel, vscode.Uri[]>();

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
		if (this.pasteOwner === panel) {
			// Keep the guard until the background file operations settle, but
			// remember that its tab is gone so other panels can explain why a
			// paste is rejected.
			this.pasteOwnerDetached = true;
		}
		// Match the per-panel lifecycle: once the last panel is gone there is
		// nothing left to paste into, so drop the shared clipboard too.
		if (this.listeners.size === 0) {
			this.sharedState = undefined;
			this.consumed.length = 0;
		}
	}

	/** Listen for any panel entering or leaving the paste guard. */
	addPasteStateListener(listener: (busy: boolean) => void) {
		this.pasteStateListeners.add(listener);
		return () => { this.pasteStateListeners.delete(listener); };
	}

	private notifyPasteState(busy: boolean) {
		for (const listener of [...this.pasteStateListeners]) { listener(busy); }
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

	/** Forget recorded paste consumptions (a new user Cut/Copy replaces them). */
	clearConsumed() {
		this.consumed.length = 0;
	}

	/** Pastes that finished and cleared or shrank their snapshot. */
	consumedPastes(): readonly TClipboardConsumption[] {
		return this.consumed;
	}

	/** Record that `snapshot` was consumed by the paste that left `remaining`. */
	markPasteConsumed(
		snapshot: TClipboardState,
		remaining: TClipboardState | undefined,
	) {
		const snapshotKey = clipboardStateKey(snapshot);
		const remainingKey = clipboardStateKey(remaining);
		if (snapshotKey === remainingKey) { return; }
		if (this.consumed.some(entry =>
			clipboardStateKey(entry.snapshot) === snapshotKey
			&& clipboardStateKey(entry.remaining) === remainingKey)) {
			return;
		}
		this.consumed.push({ snapshot, remaining });
		if (this.consumed.length > 16) {
			this.consumed.splice(0, this.consumed.length - 16);
		}
	}

	/**
	 * Keep consumption lineage accurate when a non-user step (watcher prune or
	 * missing-item cleanup) shrank the clipboard from `previous` to `next`.
	 */
	noteClipboardShrunk(previous: TClipboardState, next: TClipboardState | undefined) {
		for (const entry of this.consumed) {
			if (entry.remaining && clipboardMatches(previous, entry.remaining)) {
				entry.remaining = next;
			}
		}
	}

	/**
	 * Register URIs touched by an in-flight delete/move/rename in `panel`.
	 * Returns false when they lexically overlap the active paste; callers must
	 * not start the operation in that case.
	 */
	beginMutation(panel: TPanel, uris: readonly vscode.Uri[]) {
		const active = this.pastingUris();
		if (active.length > 0 && uris.some(uri => active.some(other =>
			isEqualOrParentUri(uri, other) || isEqualOrParentUri(other, uri)))) {
			return false;
		}
		this.activeMutations.set(panel, [...uris]);
		return true;
	}

	/** Release a registered mutation (owner panel may already be closed). */
	endMutation(panel: TPanel) {
		this.activeMutations.delete(panel);
	}

	/** URIs touched by in-flight delete/move/rename operations in any panel. */
	mutationUris(): vscode.Uri[] {
		return [...this.activeMutations.values()].flat();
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
		this.consumed.length = 0;
		for (const listener of this.listeners.values()) { listener(undefined); }
	}

	/**
	 * Enter the window-wide paste guard. Returns false while another paste is
	 * still running, so the caller can reject the overlapping request.
	 * `items` (plus `setPasteTarget`) describe the sources and destination of
	 * the paste so other operations can refuse to touch them.
	 */
	tryBeginPaste(panel: TPanel, items?: readonly TClipboardEntry[]): boolean {
		if (this.pasteOwner !== undefined) { return false; }
		this.pasteOwner = panel;
		this.pasteOwnerDetached = false;
		this.pastingEntries = items ? [...items] : [];
		this.pasteTargetUri = undefined;
		this.notifyPasteState(true);
		return true;
	}

	/** Record the resolved destination of the active paste (owner only). */
	setPasteTarget(panel: TPanel, target: vscode.Uri | undefined) {
		if (this.pasteOwner === panel) { this.pasteTargetUri = target; }
	}

	/** Source and destination URIs touched by the paste in flight. */
	pastingUris(): vscode.Uri[] {
		const uris = this.pastingEntries.map(item => item.uri);
		if (this.pasteTargetUri) { uris.push(this.pasteTargetUri); }
		return uris;
	}

	/** Release the paste guard; a non-owner cannot release someone else's paste. */
	endPaste(panel: TPanel) {
		if (this.pasteOwner !== panel) { return; }
		this.pasteOwner = undefined;
		this.pasteOwnerDetached = false;
		this.pastingEntries = [];
		this.pasteTargetUri = undefined;
		this.notifyPasteState(false);
	}

	/** Whether any panel currently owns the paste guard. */
	isPasting() {
		return this.pasteOwner !== undefined;
	}

	/** Whether the pasting panel has been closed while its paste still runs. */
	isPastingFromDetached() {
		return this.pasteOwner !== undefined && this.pasteOwnerDetached;
	}

	/** Forget stored clipboard content (extension deactivation). */
	reset() {
		const wasPasting = this.pasteOwner !== undefined;
		this.sharedState = undefined;
		this.localStates.clear();
		this.consumed.length = 0;
		this.pasteOwner = undefined;
		this.pasteOwnerDetached = false;
		this.pastingEntries = [];
		this.pasteTargetUri = undefined;
		this.activeMutations.clear();
		if (wasPasting) { this.notifyPasteState(false); }
	}
}
