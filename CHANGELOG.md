# Change Log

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
