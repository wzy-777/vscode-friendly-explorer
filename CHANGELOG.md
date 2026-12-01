# Change Log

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

## [1.2.3] - 2026-12-01
### Changed
- Removed retired Marketplace badges from README and switched the CI badge to the test workflow.

## [1.2.2] - 2026-11-30
### Changed
- Rebranded as Friendly Image Explorer (`wzy-777.friendly-explorer`), with new command IDs (`fexp.*`), view types, and telemetry configuration keys.
- Replaced unsupported Marketplace badges with shields.io badges and updated the extension icon.

## [1.2.1] - 2022-09-28
### Fixed
- Supported file extensions are now consistent between [`package.json`](package.json) and [`src/utils.ts`](src/utils.ts).

## [1.2.0] - 2022-09-21
### Added
- Telemetry for feature insights. We strive to be transparent at what we collect. See [`telemetry.json`](telemetry.json) for all the events we collect. Following the [Microsoft Privacy Statement](https://privacy.microsoft.com/en-us/privacystatement), we do not collect any Personally Identifiable Information (PII). Check out the open-source repository at [here](https://github.com/geriyoco/vscode-image-gallery) to inspect the code. You can always opt-out of telemetry by setting `telemetry.fexp.isTelemetryEnabled` to `false` in your VS Code settings. Visit [here](https://code.visualstudio.com/docs/getstarted/telemetry) to learn more about VS Code telemetry.

### Fixed
- Image sort preference was not respected when file watcher is involved, e.g. after an image is added, deleted, or modified.

## [1.0.0] - 2022-09-12
### Added
- Support sorting by name, type, size, created time, and modified time
- Support supporting in both ascending order and descending order
- Folders are only sorted by name in ascending order

### Changed
- Separated the "collapse all" and "expand all" buttons
- Dropped support for web extension to improve performance (web support will be added back in the future)

### Fixed
- Icons are now consistent with the VS Code's codicons.
- Gallery view is automatically updated when an image is added, modified, or deleted. However, when changes are made to the folder structure, the user needs to manually refresh the view by reopening the gallery.

## [0.4.1] - 2022-08-01
### Fixed
- Buttons to expand/collapse all sub-folders were not showing up (temporary fix without using [@vscode/codicons](https://github.com/microsoft/vscode-codicons))

## [0.4.0] - 2022-07-30
### Added
- Buttons to expand/collapse all sub-folders in the gallery view
- Tooltip containing metadata appears with a delay when hovering over an image in the gallery view

### Changed
- Clicking (both single and double) an image on the gallery will focus the image on the Explorer side bar (see [here](https://github.com/geriyoco/vscode-image-gallery/pull/75#issue-1284403392)); a separate viewer will still be opened up

## [0.2.7] - 2022-06-26
### Changed
- Single clicking an image in Gallery view opens up the image in Preview Mode
- Double clicking an image in Gallery view opens up the image (not in Preview Mode)

### Fixed
- Files within sub-folders were not being sorted correctly

## [0.2.6] - 2022-06-23
### Added
- Gallery supports collapsible sub-folders
- Sort sub-folders and files by alphanumeric order

## [0.2.5] - 2022-05-14
### Added
- Sort filenames by alphanumeric order by default
- Added additional configuration for sorting in settings

## [0.2.4] - 2022-05-12

## [0.2.3] - 2022-05-01
### Added
- Display filename as tab title in the viewer
- Display filename underneath each image in gallery

## [0.2.2] - 2022-04-27
### Added
- Content persistence when switching between tabs

## [0.2.1] - 2022-04-20
### Added
- Auto refresh

## [0.2.0] - 2022-04-18
### Added
- Image viewer can be opened by left clicking images on the side bar (File Explorer)
- Print message when no image is found in the selected folder
- Support for web extension

### Changed
- Zoom center is set to cursor position
- Tab contents are now persistent until closed

## _[0.1.0 prerelease]_ - 2022-04-17
### Added
- Image viewer can be opened by left clicking images on the side bar (File Explorer)
- Print message when no image is found in the selected folder
- Support for web extension

### Changed
- Zoom center is set to cursor position
- Tab contents are now persistent until closed

## [0.0.2] - 2022-04-11
### Added
- Gallery can be opened by right clicking folders in the Explorer sidebar

## [0.0.1] - 2022-04-10
- Initial release
