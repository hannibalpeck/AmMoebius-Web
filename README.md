# AmMoebius for the web

AmMoebius in a web browser: an ANSI, XBin and Amiga ASCII editor, with Amiga Topaz as the default font and
collaborative drawing on Moebius servers. It's the same editor as [AmMoebius for Mac](https://github.com/hannibalpeck/AmMoebius)
and [AmMoebius for Linux](https://github.com/hannibalpeck/AmMoebius-Linux); files and copied blocks go between them.

## Using it

The `web` folder is the whole app. Either:

- **Open `web/index.html`** straight from disk (double-click it), or
- **Put the `web` folder on any web server** (nginx, Apache, `python3 -m http.server` in the folder...). No server-side code.

Chrome, Edge, Firefox and Safari all work. Chrome and Edge can also save straight back to the file you opened;
the others download a copy on each Save.

**Moebius servers** use plain `ws://` connections. Browsers only allow those from a page that isn't loaded over
https, so use AmMoebius from disk or from an `http://` address to connect to them. From an https site (GitHub Pages,
say), only servers with TLS (`wss://`, type `wss://host` in the address) can be reached.

## What's here

| Menu | |
|---|---|
| File | New, New file_id (45×10), Open (or drop a file on the page), Open from aSCIIaRENA, Connect to Server, Disconnect, Import File Below Cursor, Save, Save As (PC ANSI, Amiga ANSI, XBin, Binary Text, Amiga ASCII, PNG image), Save Without SAUCE |
| Edit | Undo, Redo, Cut/Copy/Paste, Select All, Delete, Insert Mode (Insert key), Insert Row, Delete Row, Center, Amiga Keyboard, Settings |
| Canvas | Font, Ice Colours, Canvas Size, SAUCE Info |
| View | Amiga Mode (black text on Workbench 3.1 blue), Zoom In/Out, Actual Size |
| Window | Tools, Chat |

Shortcuts use ⌘ on a Mac and Ctrl elsewhere: Open O, Save S, Save As Shift+S, Connect Shift+K, Undo Z, Redo Shift+Z,
Select All A, Center E, Insert Row ↑, Delete Row ↓, Canvas Size Alt+R, SAUCE Info I, zoom = − 0, New Alt+N.
Some shortcuts of the other versions (new window, settings, chat) belong to the browser, so they're menu-only here.

- **Amiga keyboard**: the **right Option key** (Mac) or **right Alt / AltGr** (other systems) is the Amiga's Alt key:
  right Option + A types æ, + S ß, + L £ and so on, with Shift Æ § ...; with F G H J K it's the dead keys ´ ` ^ ~ ¨.
  Keys go by position, whatever the keyboard layout. (The Mac app uses right ⌘, but in a browser ⌘ with Q, W, N or T
  closes or opens windows, so the web version uses right Option.) Left Option keeps typing the Mac's own characters.
- **Dead keys**: a waiting accent shows in the cursor cell on yellow until you type the letter; Backspace cancels it.
- **Bold, italic, underline**: the B / I / U buttons in the Tools panel, for what you type next and for the selection.
  Amiga ANSI keeps them; PC ANSI saves bold as the bright colour. Not used on servers.
- **Selecting**: drag, Shift+arrows or Shift-click; Esc clears. Copied blocks keep their colours inside AmMoebius.
- **Colours**: click a colour for text, right-click (or Ctrl-click) for the background.
- **F1–F12** type the Moebius block characters.
- **Servers**: address, port and password; `host/name` for a named drawing. Your name and group are the author and
  group in Settings. The chat and the other people's cursors appear while connected. If the connection drops, the
  drawing stays as an unsaved copy and you can reconnect.
- **aSCIIaRENA**: File → Open from aSCIIaRENA searches the collections on [asciiarena.se](https://asciiarena.se) by
  title, artist or crew and opens one as a drawing, with its title, artist and crew in the SAUCE info. It uses the
  **Logos** in the same window finds single logos, with a preview, to open or to insert below the cursor. It uses the
  site's public API, which sends text only: ANSI collections open without colours, and LhA/zip archives can't be opened.
- **Settings** are kept in the browser (localStorage).

## How it's built

- `textmode/` — the file formats (ANSI with SAUCE, XBin, BIN, Amiga ASCII), fonts, rendering, styles, block
  clipboard and Moebius protocol. The same Rust library as the Linux version.
- `engine/` — the editor (drawing, cursor, selection, undo, typing, Insert mode, the server protocol), compiled to
  WebAssembly with a small C-style interface: JSON commands in, JSON answers out, pixels and file bytes in memory.
- `web/` — the page: menus, keyboard, mouse, canvas, files, Tools and Chat panels, the WebSocket.
  `web/engine-wasm.js` is the compiled engine, embedded as text so the page works from disk.

To rebuild the engine after changing `engine/` or `textmode/`:

    rustup target add wasm32-unknown-unknown
    ./build.sh

Tests: `cargo test`.

## License

Apache 2.0, like Moebius and MoebiusXBIN (`LICENSE-Moebius.txt`). Based on Moebius by Andy Herbert and MoebiusXBIN
by Heikki Lotvonen.
