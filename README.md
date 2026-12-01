# Friendly File Explorer

[![](https://github.com/wzy-777/vscode-friendly-explorer/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/wzy-777/vscode-friendly-explorer/actions/workflows/test.yml)

A light-weighted extension that brings you a Windows Explorer-style image browser and organizer in VS Code, especially for remote / cloud development.

> 📢 **Announcement** 📢 (March 12, 2024)
> 
> Hi Friendly File Explorer Users,
> 
> We're finally getting back on track with the extension development. Here’s what we really need from you:
> - 💻 Code Contributions: Dive into the codebase and help us by submitting pull requests. Whether it’s adding new features, or improving the existing ones, your contributions are crucial. We'll lay out a contribution guideline soon (you may contribute to this too).
> - 💡 Feature Suggestions: We welcome your ideas to make this tool more useful, especially for those in the computer vision field, where our extension has found a significant user base. But, suggestions for features that you think would be useful for all users are welcome too.
> - 💬 Spread the Word: Share your experience with the extension. A wider user and contributor base helps drive the project forward.
> 
> Looking ahead, our goal is to collaborate closely with all users, addressing your needs and incorporating valuable enhancements. However, we may have limitations on addressing all issues promptly as we have our full-time jobs during weekdays. Your patience and contributions will highly be appreciated. Lastly, thank you for your continued support.

## Highlights
- **Remote**: Excellent for browsing images on a cloud (e.g. via [SSH](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-ssh))
- **Windows Explorer-style navigation**: Opens one folder at a time, shows its sub-folders and images, and lets you go back with an Up button (or `Backspace` / `Alt+Up`, `Cmd+Up` on macOS). Up stops at the workspace folder root.
- **Three view modes**: Grid and List show the current folder's direct contents; Recursive shows every supported image under the current folder, grouped by sub-folder with collapsible sections and Expand All / Collapse All. The list columns sort by Name / Size / Type / Date modified / Date created in ascending or descending order; sub-folders follow the name/date columns and otherwise stay name-ascending.
- **Multi-selection**: `Ctrl/Cmd+Click` to toggle, `Shift+Click` for a range, drag on empty space for a selection rectangle, `Ctrl/Cmd+A` for everything, `Esc` to clear
- **Organize**: Delete selected images or folders with the toolbar button or `Delete` key; drag selected items onto a sub-folder to move them there
- **Performance**: Lazy loading of thumbnails
- **Refresh**: Automatically updates the current folder as files are modified, added, or deleted (a manual Refresh button is also available)
- **Light**: Extension size less than 1 MB, installation time is typically negligible

## Usage
> The demo below was recorded for v1.0.0; the current version uses the Windows Explorer-style single-folder view described above.

![demo](docs/demo-v1.0.0.gif)

- Right-click a folder in the Explorer and choose **Open Friendly Explorer**, or press `Alt+G` while the Explorer has focus. VS Code does not expose the Explorer selection to extension keybindings, so the shortcut opens the workspace folder (it asks which one in a multi-root workspace).
- Single-click an item to select it; double-click an image to open it in the viewer, or double-click a folder to enter it.
- Drag selected images/folders onto a sub-folder card or row to move them.
- Use the Grid/List buttons for the current folder, or the Recursive (tree) button to see all images under the current folder grouped by sub-folder. In recursive view, click a folder header to collapse/expand it, double-click it to enter that folder, use Expand All / Collapse All, and drag selected images onto another folder header to move them.
- The toolbar shows the current folder, an Up button, a Refresh button, view toggles, and sorting controls.

Only images matching the supported extensions are listed; sub-folders are shown so you can navigate and move files between them.

See [here](docs/photo_credits.md) for the photo credits.

## Like this work?
- ⭐ Star this project on [GitHub](https://github.com/wzy-777/vscode-friendly-explorer) or [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=wzy-777.friendly-explorer)
- ↪️ Share it with your friends: [Twitter](https://twitter.com/intent/tweet?text=Just%20discovered%20this%20on%20the%20%23VSMarketplace%3A%20https%3A%2F%2Fmarketplace.visualstudio.com%2Fitems%3FitemName%3Dwzy-777.friendly-explorer), [Facebook](https://www.facebook.com/sharer/sharer.php?u=https://marketplace.visualstudio.com/items?itemName=wzy-777.friendly-explorer)
- 🖥️ Contribute to the project: Start an [issue](https://github.com/wzy-777/vscode-friendly-explorer/issues/new) or [fork](https://github.com/wzy-777/vscode-friendly-explorer/fork) the repository.
