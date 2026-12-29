# Change Log

## [1.6.13] - 2026-12-29
### Fixed
- Pasting no longer risks silent overwrites when two clipboard items land on the same destination name under the target file system's rules: duplicate detection now compares decoded names (Windows Unicode case folding; macOS NFC + case folding) instead of lowercasing percent-encoded URI text, so concurrent fast renames (e.g. `Übersicht.txt` / `übersicht.txt` on Windows, `Report.txt` / `report.txt` on default macOS volumes) are rejected as a conflict instead of one file replacing the other.
- Copying/moving a folder into itself is now detected through symlink/junction aliases as well: the paste preflight resolves source, target and (for Cut) the item's own parent via `fs.realpath` when the Node fs fast path is confirmed (a symlink entry is moved as a link, not by its target's location). This closes a recursive self-copy loop through an aliased target path.
- Pasting into a deleted or non-directory target is refused with the target-gone message instead of letting `workspace.fs` recreate missing parent folders (including a deleted gallery root).
- Cutting and pasting an item back into the folder that already contains it is treated as a no-op (all already there reports "already in ..." and clears the Cut clipboard) instead of failing the whole batch with a name conflict — notably when two tabs show the same folder.
- A paste that waited for navigation now only skips a Cut snapshot when an earlier paste actually consumed it, and the consumption lineage covers the pre-trim snapshot, retries and later pruning of failed items. Watcher pruning, conflict-aborted preflights or a new subset Cut no longer masquerade as consumption and silently cancel the pending paste, and a consumed snapshot shrunk further by pruning no longer re-runs.
- Clipboard pruning is more robust: each delete restarts the 500 ms window (including deletes that arrive during a paste, which restart the window when the paste ends), pruning waits for an active paste to finish (via the paste-state listener) instead of polling, deleting a cut item still clears it from the clipboard, interrupted checks re-queue their URIs, results are applied only to the clipboard state they were computed for, and deleting the open root also schedules a prune.
- Delete, Move, Rename, Move to Folder and New Folder refuse items/paths that overlap the source tree or destination of an active paste (checked before and after dialogs, including symlink/case aliases via `realpath`; New Folder checks the new folder's own path), and while those operations are actually running they register their paths so a paste cannot start underneath them (reported as "another file operation is still in progress"). The window-wide paste guard is released before the post-paste rescan, and a closed tab's lingering paste now reports a distinct "paste in background" message.
- Post-paste refresh failures now always schedule one retry (also for Copy and cross-tab Cut, whose source IDs are not in the target listing).
- Webview: all pastes keep the busy/pending state across unrelated `responseView` messages (explicit-target paste no longer clears the spinner early); a new `pasteState` broadcast shows window-wide paste progress and blocks Ctrl/Cmd+V while a paste runs in the window (matching the disabled Paste menu); local destructive actions (toolbar Delete, Delete key, F2, drag/drop) and menu Move/Delete/Rename/New Folder are disabled while an operation/paste is pending; open context menus recompute disabled states dynamically and re-check on click (a Paste item enabled by another tab's clipboard broadcast now works); recursive placeholder group bars carry `data-path`, keeping root-folder protections active before their HTML arrives.
- Windows listing IDs and clipboard keys fold non-ASCII case in the decoded path (`Ü`/`ü`) rather than only lowercasing percent-encoded URI text.
- Tests: fixed `npm test` to run `dist/test/runTest.js` with `src/test/samples` as the workspace, added `fastRealpath` and clipboard consumption/paste-state/Unicode-key coverage, and made CI actually run the test suite under `xvfb-run`.

## [1.6.12] - 2026-12-28
### Added
- Thumbnail size settings: `fexp.thumbnails.gridPx` for Grid and Recursive views (default `256`; options `160`, `192`, `224`, `256`, `288`, `320`) and `fexp.thumbnails.listPx` for List view (default `48`; options `24`, `32`, `48`, `64`). Changing either setting refreshes open gallery tabs immediately.
- `fexp.thumbnails.concurrency` setting (default `4`, range `1–12`) controls how many thumbnails are generated in parallel.

### Changed
- Grid and Recursive thumbnails now default to **256px** (down from 448px), and List thumbnails to **48px** (down from 64px), cutting thumbnail bytes, decode work and cache usage substantially.
- List thumbnails now keep the complete image aspect ratio instead of center-cropping to a square; the list cell displays them with `object-fit: contain`.

### Performance
- Thumbnails cached on disk are reused across sessions instead of being regenerated every time the extension starts. Cache filenames embed the output size, decoder/output-spec revision and the source's exact mtime and size, so a modified or replaced source always gets a fresh thumbnail. Reused entries refresh their last-used time for age/size cleanup.
- Thumbnail generation defaults to 4 parallel workers (configurable), roughly halving cold generation time on multi-core machines compared with the previous fixed 2.

### Fixed
- Cached thumbnails can no longer be served stale after a source is replaced by a file with an older timestamp, or when a file system reports mtime 0.

## [1.6.11] - 2026-12-28
### Added
- Toolbar **Regenerate thumbnails** button (right of the Recursive view button, shown when thumbnails are enabled). Clicking it clears the thumbnail cache and rescans every open gallery so visible images rebuild fresh thumbnails — useful when an image was edited or replaced outside VS Code and the old thumbnail is still shown.

### Fixed
- A thumbnail decode that was already running when its source changed or the cache was cleared can no longer write the stale result back to disk, and a request arriving right after a cache clear no longer joins the cancelled decode (which made those images fall back to the original).

## [1.6.10] - 2026-12-22
### Changed
- Grid/Recursive drag selection no longer turns into a file move by accident: thumbnails now report their rendered dimensions so the `scale-down` letterbox around an image counts as blank card space (plain drag starts a marquee), `Ctrl/Cmd + drag` from anywhere on a card except its name (including the thumbnail or icon) starts toggle marquee selection instead of moving the item, and holding `Shift` disables the card drag for that press so Shift+Click range selection is not lost to pointer jitter.

### Fixed
- Concurrent pastes from different tabs no longer race on the same cut/copy sources: one paste runs window-wide at a time and an overlapping request gets a "paste still in progress" message. A paste that waited for a navigation skips a Cut clipboard already consumed by an earlier paste instead of moving a stale snapshot again.
- Pasting skips clipboard sources that no longer exist (only `FileNotFound`/`EntryNotFound`), reports how many were skipped, and removes them from the clipboard while it still matches the pasted snapshot. Delete events on the watcher schedule a short debounced re-check so vanished Cut/Copy sources disappear from the clipboard automatically without breaking atomic saves.
- On Windows, listing IDs and clipboard matching use one canonical lowercase URI, so the same file/folder gets the same ID in Grid/List and Recursive views (e.g. workspace root `/D:/...` vs `findFiles` `/d:/...`), keeping cut dimming, paste matching and post-rename selection consistent across views and tabs.
- The folder open in the gallery (recursive root group bar) can no longer be cut/copied or moved: the context menu disables Cut/Copy/Move for the root group and keyboard shortcuts skip it, and the extension rejects such requests with a message. An open context menu now refreshes its Paste item immediately when the shared clipboard changes from another tab.
- Empty folders shown in Recursive view (`fexp.recursive.showEmptyFolders`) no longer inherit the empty-state message padding and opacity.

## [1.6.9] - 2026-12-16
### Added
- Cut/Copy/Paste now works across Friendly File Explorer tabs: cut or copy in one tab and paste in another (including into a specific subfolder via the context menu). The clipboard is shared across all tabs in the window by default; disable the new `fexp.clipboard.shareAcrossTabs` setting (default `true`) to keep each tab's clipboard separate. Changing the setting resets clipboard contents, and closing the last tab clears the shared clipboard.
- Recursive view toolbar: **Expand All** / **Collapse All** buttons now use clearly drawn list-with-chevron icons and visible text labels ("Expand all" / "Collapse all", 全部展开 / 全部折叠), so they no longer rely on an ambiguous icon alone.
- New setting `fexp.recursive.showEmptyFolders` (default `false`) lists folders that contain no files directly, including empty folders, as 0-file groups in Recursive view. The opt-in folder walk uses bounded concurrency and respects `files.exclude` / `search.exclude`.
- Context menu **Delete** removes the right-clicked file, folder, or recursive folder bar (or the whole selection when right-clicked on a selected item or empty space), with the same confirmation and Trash behavior as the toolbar button and `Delete` key. Pressing `Delete` while the menu is open follows the menu's targets. The folder currently open in the panel (including the recursive root group bar) is never deleted. The context menu now scrolls in short panels so all actions stay reachable.
- **Move to Folder…** now opens a browsable folder picker: enter subfolders level by level, go to the parent folder, jump to the gallery root or a workspace folder, choose the folder currently shown, or still type a path directly.

### Changed
- Creating a folder in Recursive view no longer shows the "empty folders are hidden" hint when `fexp.recursive.showEmptyFolders` is enabled; the new folder appears immediately as a 0-file group.

## [1.6.8] - 2026-12-11
### Added
- Folder hover cards in Grid view and folder bars in Recursive view now show how many subfolders and files the folder directly contains (`Contains 2 folders, 5 files`). The count is read lazily the first time the card is hovered, so scrolling and stat batches keep their previous cost.
- The gallery now generates real thumbnails (448px WebP for Grid/Recursive, 64px for List) with `sharp` and caches them under the extension's global storage instead of decoding full-resolution originals. Thumbnails are created lazily for the visible window and served from disk on later visits. Remote/SSH workspaces benefit most: only the small thumbnail crosses the connection. SVG, animated GIF, BMP, ICO, oversized files and hosts where the decoder cannot load keep using the original image. New settings: `fexp.thumbnails.enabled`, `fexp.thumbnails.maxCacheMB` (default 200), `fexp.thumbnails.maxAgeDays` (default 30) and `fexp.imagePrefetchPx` (default 100); the **Clear Thumbnail Cache** command removes the cache immediately. Thumbnail generation requires VS Code 1.90+ (Node 20.9); older hosts keep loading originals.
- Releases are now built per platform in GitHub Actions (`win32-x64`, `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`), so each VSIX ships the matching `sharp` binary. All five packages are published to the Marketplace and Open VSX and attached to the GitHub Release.

### Performance
- At most six images load at a time and prefetch starts only 100px outside the viewport instead of 400px. First paint and fast scrolling no longer burst dozens of image requests; cards scrolled out of view cancel queued or in-flight loads.

## [1.6.7] - 2026-12-10
### Added
- Arrow keys move the selection through the gallery (Grid, List and Recursive views), scrolling the new item into view below the sticky toolbar. With nothing selected, an arrow selects the first/last item.
- An image viewer opened from the gallery now follows the selection: clicking another image or moving with the arrow keys swaps the large image in the existing viewer tab instead of opening another tab. Focus stays in the gallery after an image opens, so arrow browsing works immediately.
- The extension UI now follows VS Code's display language. A Chinese (`zh-cn`) translation is bundled for the gallery, context menus, dialogs, status messages, the image viewer title, and every settings description (`package.nls.json` / `package.nls.zh-cn.json`). Runtime strings use `src/i18n.ts`; the active message table is injected into the webviews so `script.js` can translate its menus, hover cards and empty states. Other display languages fall back to English.

### Performance
- Moving, pasting and renaming no longer re-stat every unchanged file. After a write operation the gallery reuses loaded size/modified/created metadata for files whose path survived the scan and skips anything the watcher reported; large folders no longer pay a full-tree restat after a single move when sorting by size or date.
- The fast-path probe now runs in parallel with conflict preflight for moves and pastes, and renames reuse the probe instead of issuing it twice; case-only renames skip it entirely.
- Full metadata passes use Node's `fs.stat` when the fast-path probe already confirmed it sees the same files as `workspace.fs`, falling back per entry. The created date now matches VS Code's `FileStat.ctime` (birth time), not the inode change time.
- Recursive scans build each folder's URI/id once per directory instead of per file, cache URI hashes, skip group sorting when the order is already correct, and reuse computed watcher telemetry counts.
- Cutting a large selection pastes without the previous O(n²) clipboard comparison.
- Opening search or jumping to a path renders the virtual list once at the top instead of mounting the old window first.

## [1.6.6] - 2026-12-09
### Added
- Hover a folder card in Grid view or a folder bar in Recursive view to see its properties: full name, `Type: Folder`, absolute location, modified date, and created date. Folder timestamps load with the visible-item metadata and fill into an already-open hover card.

### Changed
- The toolbar search box now sits on the right, immediately before the selected/folder/file count.
- Long folder paths in the toolbar keep their tail visible: when the path does not fit, the leading characters are replaced with `…` instead of the trailing ones. Editing the path still uses the normal left-to-right view.

## [1.6.5] - 2026-12-09
### Added
- Rename files and folders: select one item and press `F2`, double-click its name, or use **Rename** in the context menu. The name is validated, existing names are never overwritten, files keep their extension out of the initial selection, and case-only renames (`photo.JPG` → `photo.jpg`) work. The renamed item stays selected afterwards.
- **Move to Folder…** in the context menu moves the selection outside the current listing. Choose the gallery root or one of the workspace folders shown in VS Code's Explorer, or enter any absolute path (`/home/...`, `D:\...`, `file://` URI, UNC share, or a path relative to the current folder). VS Code does not allow a webview to start a drag that the built-in Explorer accepts, so cross-panel moves use this menu instead of dragging.

### Changed
- In Recursive view, the whole folder group — its header and the files below it — is now a drop target. Dragging an item anywhere over a group moves it into that folder, instead of requiring a precise drop on the folder bar.

## [1.6.4] - 2026-12-07
### Performance
- Pasting and moving are faster on local and remote `file:` workspaces: regular-file copies now use Node's `fs.copyFile`, and moves/cut-paste use `fs.rename`, removing one file-service round-trip per item. A probe confirms Node fs and `workspace.fs` see the same resource first; folders, symlinks, cross-device moves, existing destinations, permission errors and virtual file systems keep the `workspace.fs` path.

## [1.6.3] - 2026-12-07
### Performance
- Deleting, moving and pasting many items is faster: file operations now run at a higher default parallelism (16), configurable with `fexp.fileOperationConcurrency`; the OS Trash and non-local file systems stay capped at 8.
- Large paste/move batches (64+ items on a local Windows or Linux file system) now detect destination conflicts with a single directory read instead of one `stat` per item, removing an entire round-trip wave. macOS and virtual file systems keep the per-item check.

## [1.6.2] - 2026-12-04
### Added
- Keyboard clipboard shortcuts in the gallery: `Ctrl/Cmd+X` cuts and `Ctrl/Cmd+C` copies the current selection, and `Ctrl/Cmd+V` pastes into the folder currently open. They match the context-menu **Cut / Copy / Paste** actions and work when focus is on a toolbar button or the idle path box. The search box and an edited path keep the browser's native clipboard behavior, and `Ctrl/Cmd+C` still copies selected file-name text while a text selection exists.
- Cut items dim immediately, and a keyboard paste waits for an in-flight navigation to commit before it picks the target folder. The shortcuts also work on macOS (`Cmd`) and on non-Latin keyboard layouts.

## [1.6.1] - 2026-12-03
### Added
- **Copy Path** and **Copy Relative Path** in the context menu. **Copy Path** copies the native absolute path (`C:\…`, `\\server\share\…`, or the remote host's POSIX path), ready to paste into a terminal. **Copy Relative Path** copies the path relative to the folder currently open in the gallery (`.` for the folder itself), using backslashes on Windows. Multi-selections copy one path per line in view order.
- `Ctrl/Cmd + drag` marquee toggling: sweeping over selected items deselects them while unselected items are added, matching `Ctrl/Cmd + Click`. A plain drag still starts a fresh selection.
- Grid cards now behave like Windows Explorer: dragging the thumbnail or file/folder icon moves the item, while dragging the card's blank space — including the letterbox around a scaled-down image — starts a selection rectangle. List rows keep their whole-row drag.

### Fixed
- `Ctrl/Cmd+A` now selects all items even when focus is on a toolbar button or the path box, and no longer leaves file names or the path text highlighted by the browser's native select-all. Text fields (the search box and an edited path) keep their normal select-all behavior.
- The toolbar keeps the folder and file totals visible while items are selected, e.g. `3 selected, 5 folders, 120 files`.
- Drag selection now anchors its origin in the page, so scrolling the mouse wheel (or auto-scrolling near the top/bottom edge) extends the swept area and keeps earlier items selected instead of moving the hit rectangle away from them.
- When the folder open in the gallery is deleted externally, the panel clears the stale placeholder images and file names and shows “This folder no longer exists. Use Up to open its parent, or Refresh to try again.” instead of keeping the old listing. Refresh now detects this in Grid, List and Recursive views, a parent-folder watcher notices the deletion without a manual refresh, and the view recovers when the folder is re-created.

## [1.6.0] - 2026-12-02
### Added
- A search box in the toolbar (`Ctrl/Cmd+F` to focus). It filters the complete listing by file name — including files that are offscreen — and shows the match count. `Esc` clears it. In Recursive view, a matching folder label keeps that group's files; otherwise only matching file names remain. Search is cleared when navigating to another folder and preserved across sort/refresh/view switches.
- **Cut / Copy / Paste** in the context menu. Files and folders (including recursive group headers) can be copied or moved between folders; folder operations are recursive. Existing names are never overwritten, duplicate names and pasting a folder into itself/its descendants are rejected before the file system is touched. Cut items are dimmed until pasted, and the clipboard survives navigation within the panel.
- **Reveal in VS Code Explorer** in the context menu selects the item in VS Code's built-in Explorer.
- Displayed file and folder names are now selectable text, so a name can be copied with `Ctrl/Cmd+C`. Dragging from a name selects text; dragging from the thumbnail/icon still moves the item.

### Performance
- Grid, List and Recursive views are now virtualized. The webview keeps the full id model but mounts only the rows in (and just around) the viewport; item HTML is requested in pages as you scroll. A folder with 100,000 files no longer creates 100,000 DOM nodes, sends a 50–80 MB HTML payload, or blocks the first paint.
- Metadata is read only for items in the current window. A full stat pass now runs only when sorting by size/modified/created; ordinary browsing never walks every file.
- Item HTML, metadata and group-header caches are bounded (LRU-style), so scrolling through a huge folder does not accumulate unbounded memory.

### Changed
- New `POST.gallery.requestView` / `responseView`, `requestItems` / `responseItems` and `setSearch` messages; `responseContentDOMs` and `responseOrder` were removed. See `src/gallery/AGENTS.md`.
- Fixed heights are now part of the virtual-scroll contract: grid rows 210px, list rows 36px, recursive group bars 34px. Keep them in sync with `src/gallery/style.css`.

## [1.5.0] - 2026-12-01
### Added
- The gallery now lists every file, not only images. Supported images keep their thumbnails; other files show a file-type icon (code, PDF, archive, media, text, binary, or generic). Double-clicking a non-image opens it in its normal editor. Recursive view includes non-image files too (`findFiles('**/*')`), honoring both `files.exclude` and `search.exclude` (so `node_modules` / build output are not flooded into the tree) and ignoring watcher events under those excluded paths.
- Right-click the content area (or a folder / recursive group header) to open a context menu with **New Folder**. The folder is created in the current folder or inside the clicked one; the name is validated and a free default ("New Folder", "New Folder 2", …) is suggested. Empty folders are hidden in recursive view, so a hint is shown to switch to Grid/List.
- The toolbar path box now shows the full path of the current folder instead of only its name.
- Click the path box to edit it and press `Enter` to jump to the typed folder (absolute paths, `file://` URIs, `//server/share` UNC paths, paths relative to the current folder, and quoted Windows "Copy as path" values are accepted). On Windows a leading `/` is relative to the current drive (`/Users` → `C:\Users`), and a server without a share (`\\server`) is rejected. `Esc` cancels editing. Jumps outside the workspace are supported: the webview's resource roots are anchored to the drive / UNC share root (non-file schemes stay exact for old VS Code versions) so normal navigation does not reload the panel.
- Up navigation can now continue above the workspace folder, up to the file-system root.

### Performance
- Deleting or moving several items now runs the file operations in parallel (bounded concurrency) instead of one after another, removing one file-service round-trip per item.
- Watcher events caused by the extension's own delete/move no longer trigger a second full rescan and metadata pass. Suppression is limited to the matching change type, so restoring a deleted file or editing a moved file still refreshes the view.
- Delete and move operations show the loading indicator immediately, including while the confirmation dialog is open; background metadata batches no longer hide it.

### Fixed
- Recursive group headers now show `train`, `val`, … instead of `../../../d:/…` paths when VS Code reports the workspace drive letter with different casing from `findFiles` results.
- Grid and recursive cards no longer squeeze and vertically clip file names when a portrait image is tall; names wrap to two lines, and hovering a card shows the complete file name in the metadata tooltip (long unbroken names now wrap instead of being clipped).
- Typing non-ASCII folder paths with a CJK IME no longer commits the partially composed text when `Enter` selects an IME candidate.
- If the automatic rescan after a delete/move fails (e.g. a remote connection blip), the gallery now schedules one retry instead of leaving the deleted entries on screen until a manual refresh.
- Windows path-box input no longer collapses to a drive-less root when typing `..` at a drive root or a leading `/` path; navigation stays on the current drive and the webview resource roots are preserved.
- New Folder now resolves the right-clicked folder even if it was clicked while a grid/recursive switch was still scanning, reports when the folder disappeared instead of silently doing nothing, validates names against the target file system, and no longer triggers a redundant second rescan.
- Recursive view excludes `files.exclude` / `search.exclude` paths from the scan and ignores watcher events under them (e.g. `.git/index`, `node_modules`, build output), so git/build activity no longer causes whole-tree rescans.
- The path box has a visible keyboard focus indicator.
- Replaced the refresh icon with a clean Codicon refresh glyph.

## [1.4.1] - 2026-12-01
### Performance
- Opening a large folder no longer blocks the panel on a per-entry `stat` scan: the panel opens immediately, the listing appears after a single `readDirectory`, and size/date metadata is loaded in the background in bounded-concurrency batches.
- Sorting now only reorders existing elements instead of regenerating and re-sending all item HTML; switching between grid and list no longer rescans the folder; recursive navigation no longer scans the folder twice.
- The webview renders large listings with a single batched HTML parse, reuses folder/group elements, updates selection by diffing, and caches marquee geometry instead of forcing layout on every mouse move.
- Added a loading indicator while folders are scanned.

### Changed
- New `POST.gallery.responseMetadata` / `POST.gallery.responseOrder` messages; item payloads no longer carry `status`, and content responses carry a `generation`. See `src/gallery/AGENTS.md`.

### Fixed
- A failed folder scan no longer leaves the loading indicator running or makes sorting and grid/list switching stop working; a user navigation is no longer cancelled by a concurrent watcher or manual refresh.
- Deleting files in SSH / remote workspaces no longer fails with "…via trash because provider does not support it": remote workspaces now always delete permanently (after confirmation) instead of requesting the remote file system's trash.

## [1.4.0] - 2026-12-01
### Added
- Windows Explorer-style single-folder browsing: the gallery now shows the current folder's sub-folders and images; double-click a sub-folder to enter it and use the Up button (or `Backspace` / `Alt+Up`; `Cmd+Up` on macOS) to return to the parent folder. Up stops at the workspace folder root.
- Grid and list views. The list view has clickable Name / Size / Type / Date modified / Date created columns with ascending and descending sorting; sub-folders follow name/date sorting and otherwise stay name-ascending.
- Recursive view: all supported images under the current folder, grouped by sub-folder with collapsible sections and Expand All / Collapse All. Double-click a folder header to enter it; sorting, multi-selection, delete, and drag-and-drop onto another folder header also work in this view.
- Multi-selection with `Ctrl/Cmd+Click`, `Shift+Click` ranges, a drag selection rectangle, `Ctrl/Cmd+A`, and `Esc`.
- Delete selected images or folders through the toolbar or `Delete` key, with a confirmation dialog. Items go to the system Trash / Recycle Bin where supported, otherwise they are permanently deleted.
- Drag and drop selected images/folders onto a sub-folder to move them there.
- Refresh button for re-reading the current folder.
- `Alt+G` shortcut (with Explorer focus) and the `Open Gallery` command is now at the top of the Explorer context menu.

### Changed
- Renamed to **Friendly File Explorer** to reflect that the extension also helps organize image files, not only view them.
- Single-click now selects an item; double-click opens an image or enters a folder. Previously, a single click previewed an image.
- Replaced the recursive grouped gallery with the current-folder view.

### Fixed
- Remote workspace image paths are now handled through full URIs, so opening images works in remote / SSH workspaces.
