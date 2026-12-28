# Friendly File Explorer

[![](https://github.com/wzy-777/vscode-friendly-explorer/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/wzy-777/vscode-friendly-explorer/actions/workflows/test.yml)

A Windows Explorer-style file manager for VS Code. Every file in the folder is listed — images get thumbnails, everything else gets a file-type icon — and you can sort, multi-select, move, delete, and create folders without leaving the editor. Built for remote / SSH and cloud development.

![Grid view](docs/screenshots/grid.png)

## Why use it?

VS Code's built-in Explorer is optimized for source code, and the built-in image preview shows one image at a time. Friendly File Explorer turns a folder into a real file browser:

- **See everything**: thumbnails for images; file-type icons for code, PDFs, archives, media, text, binaries, and generic files.
- **Hover properties**: hover a file, folder card, or recursive folder bar for its full name and type, plus size/dimensions and modified/created dates. Folders also show their absolute location.
- **Manage files in place**: single-click or use the arrow keys to move the selection (Grid follows columns, List follows rows, Recursive moves across expanded groups), `Ctrl/Cmd+Click`, `Shift+Click`, a drag selection rectangle, `Ctrl/Cmd+A`; drag items onto a folder to move them; rename with `F2`, a double-click on the name, or the context menu; delete with confirmation; right-click to create a **New Folder**.
- **Cut / Copy / Paste**: use `Ctrl/Cmd+X` / `Ctrl/Cmd+C` / `Ctrl/Cmd+V`, or right-click a file, folder, or multi-selection → **Cut** / **Copy**, then right-click the destination folder (or a recursive group header) → **Paste**. The keyboard paste targets the folder currently open in the gallery. Folder copies and moves are recursive. Conflicts abort with a message, and a folder cannot be pasted into itself. Cut items are dimmed until pasted. By default the clipboard is shared across all Friendly Explorer tabs in the window, so you can cut or copy in one tab and paste in another (`fexp.clipboard.shareAcrossTabs`; turn it off to keep each tab's clipboard separate).
- **Move to Folder…**: right-click a file, folder, or selection and choose **Move to Folder…** to move it outside the current gallery listing. The folder picker lets you browse subfolders level by level (like VS Code's Open Folder), return to the parent, jump to the gallery root or a workspace folder, select the folder currently shown, or enter any absolute path / `file://` URI / path relative to the current folder. VS Code does not let a webview start a file drag that the built-in Explorer accepts, so this menu is the supported way to move into a folder shown on the left.
- **Reveal in Explorer**: right-click an item and choose **Reveal in VS Code Explorer** to select it in VS Code's built-in Explorer.
- **Copy paths**: right-click an item or selection → **Copy Path** for native absolute paths ready to paste into a terminal (including remote / SSH hosts), or **Copy Relative Path** for paths relative to the folder currently open in the gallery. Multi-selections copy one path per line in view order.
- **Copy file names**: drag across a displayed file or folder name to select the text, then press `Ctrl/Cmd+C`.
- **Three views**: Grid and List show the current folder; Recursive groups every file under the current folder by sub-folder, with collapsible sections and toolbar **Expand All** / **Collapse All** buttons (clear list-chevron icons plus visible labels). Empty folders are hidden by default; enable `fexp.recursive.showEmptyFolders` to list folders with no direct files as 0-file groups.
- **Sortable list**: Name, Size, Type, Date modified, and Date created, ascending or descending.
- **Search**: press `Ctrl/Cmd+F` (or use the toolbar search box) to filter the complete listing by file name. `Esc` clears the search.
- **Remote-first**: works over SSH, Dev Containers, WSL, and other remote file systems. There is no separate download step: images are read through VS Code's file system API and displayed in place. Small thumbnails are generated on the extension host (next to the bytes on a remote) and cached, so only the thumbnail crosses the connection.
- **Fast on huge folders**: the gallery is virtualized — a folder with 100,000 files mounts only the cards on screen plus a small overscan, and requests the rest as you scroll. Thumbnails are generated lazily for visible images, cached on disk, and metadata is read for visible items only (a full size/date scan runs only when you sort by those columns).
- **Self-contained**: no external service; thumbnails are decoded locally with `sharp` and cached under the extension's global storage. The cache is bounded by size and age (`fexp.thumbnails.*`), can be disabled entirely, and can be removed immediately with the **Clear Thumbnail Cache** command or rebuilt from the **Regenerate thumbnails** toolbar button (right of the Recursive view button) — handy after an image was edited outside VS Code. How far outside the viewport images start loading is configurable with `fexp.imagePrefetchPx` (default 100). Thumbnail generation requires VS Code 1.90+; older versions keep loading original images.
- **Jump anywhere**: click the full path in the toolbar to type an absolute path, a `file://` URI, a `//server/share` UNC path, or a path relative to the current folder.

## List and recursive views

### List

![List view](docs/screenshots/list.png)

### Recursive

![Recursive view](docs/screenshots/recursive.png)

## Quick start

1. Install from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=wzy-777.friendly-explorer).
2. Right-click a folder in the Explorer and choose **Open Friendly Explorer**, or press `Alt+G` while the Explorer has focus.
3. Click to select; double-click an image to open it in the viewer, a folder to enter it, or any other file in its normal editor. Double-clicking the *name* (or pressing `F2`) renames the item instead. Once an image is open in the viewer, moving the selection with the arrow keys (or clicking another image) swaps the large image in that same tab; focus stays in the gallery so you can keep browsing.

The gallery opens the workspace folder; use the path bar or the Up button to move around. `Backspace` / `Alt+Up` (`Cmd+Up` on macOS) goes to the parent folder, up to the file-system root.

## File management

- **Select**: `Ctrl/Cmd+Click` toggles, `Shift+Click` selects a range, drag on empty space for a selection rectangle (auto-scrolls near the top/bottom edge, and keeps selecting while you scroll the mouse wheel). Hold `Ctrl/Cmd` while dragging to toggle the swept items — already-selected ones are deselected. `Ctrl/Cmd+A` selects all items without selecting file names or the path text, `Esc` clears. The toolbar keeps showing the folder/file totals next to the selected count.
- **Move**: drag a thumbnail or file/folder icon onto a sub-folder card, or anywhere over a folder's group in Recursive view (its header or file area). Dragging a grid card's blank space starts a selection rectangle instead, like Windows Explorer. Name conflicts are checked before anything moves.
- **Cut / Copy / Paste**: press `Ctrl/Cmd+X` / `Ctrl/Cmd+C` to cut or copy the selection and `Ctrl/Cmd+V` to paste into the folder currently open in the gallery. To paste into a specific subfolder, right-click it (or a group header in Recursive view) → **Paste**; right-clicking empty space pastes into the current folder. Existing names are never overwritten; paste aborts with a message instead. By default one clipboard is shared by every Friendly Explorer tab in the window, so you can cut or copy in one tab and paste in another; disable `fexp.clipboard.shareAcrossTabs` to keep each tab's clipboard separate. Clipboard contents survive navigation and refresh, and closing the last tab clears the shared clipboard.
- **Reveal**: right-click an item → **Reveal in VS Code Explorer** to select it in VS Code's Explorer.
- **Copy paths**: right-click an item (or a selection) → **Copy Path** for the native absolute path, or **Copy Relative Path** for a path relative to the current gallery folder (`.` for the folder itself). On Windows, relative paths use backslashes; absolute paths work directly in a terminal on the machine hosting the files. Multiple items are copied one per line in view order.
- **Copy a name**: drag across a displayed file or folder name and use `Ctrl/Cmd+C`. (Dragging from a name selects text; drag from the thumbnail or icon to move the item. With no text selected, `Ctrl/Cmd+C` copies the selected items instead.)
- **Rename**: select one item and press `F2`, double-click its name, or right-click it (or a group header in Recursive view) → **Rename**. Files keep their extension out of the initial selection, existing names are never overwritten, and case-only renames are supported. The renamed item stays selected.
- **Delete**: use the toolbar button, right-click → **Delete**, or the `Delete` key, with a confirmation dialog. Local file systems use the system Trash / Recycle Bin where supported; remote and virtual file systems delete permanently. The folder currently open in the panel itself cannot be deleted from here.
- **New Folder**: right-click the content area (or a folder / group header) and choose **New Folder**. The name is validated against the target file system.
- **Refresh**: the current folder is watched and updates automatically; the toolbar button forces a rescan. If the open folder is deleted externally, the panel replaces the listing with a “folder no longer exists” message (Up still opens the parent) and recovers when the folder is re-created.

## Remote / SSH

Open a folder over [Remote - SSH](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-ssh), Dev Containers, WSL, or any other file system provider, then run **Open Friendly Explorer**. Remote deletes are permanent (after confirmation) because remote file systems do not expose a Trash API.

## Supported image formats

`jpg`, `jpe`, `jpeg`, `jif`, `jfif`, `jfi`, `png`, `bmp`, `gif`, `ico`, `webp`, `avif`, `svg`.

All other files are still listed and open in their normal editor. Recursive view respects VS Code's `files.exclude` and `search.exclude` settings (not `.gitignore`); empty folders are hidden there unless `fexp.recursive.showEmptyFolders` is enabled.

## Settings

- `fexp.fileOperationConcurrency` — maximum parallel file operations for delete, move, and paste (default 16, clamped to 1–32; the OS Trash and non-local file systems are capped at 8). Raise it for many small files on high-latency file systems.
- `fexp.clipboard.shareAcrossTabs` — share the Cut/Copy clipboard across Friendly File Explorer tabs in the same window (default `true`): cut or copy in one tab and paste in another. Turn off to keep each tab's clipboard separate. Changing this setting resets the clipboard.
- `fexp.recursive.showEmptyFolders` — show folders that contain no files directly (including empty folders) as 0-file groups in Recursive view (default `false`; empty folders are hidden).
- `sorting.byPathOptions.*` — locale matching, case, numeric, and punctuation rules used by name sorting.
- `telemetry.fexp.isTelemetryEnabled` — opt out of telemetry. See [`telemetry.json`](telemetry.json) for the events.

## Display language

The extension follows VS Code's display language. A Chinese (`zh-cn`) translation is bundled for the gallery, context menus, dialogs, status messages, the image viewer title, and every settings description. Install the Chinese (Simplified) language pack and switch with **Configure Display Language**; other display languages fall back to English. There is no extension-specific language setting.

## Like this work?

- ⭐ Star the project on [GitHub](https://github.com/wzy-777/vscode-friendly-explorer) or rate it on the [Marketplace](https://marketplace.visualstudio.com/items?itemName=wzy-777.friendly-explorer&ssr=false#review-details).
- 🐛 Report bugs or request features in [GitHub Issues](https://github.com/wzy-777/vscode-friendly-explorer/issues).
- 🖥️ Contribute code: fork the repository and open a pull request.
