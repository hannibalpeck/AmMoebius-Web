// AmMoebius for the web: the page around the WebAssembly engine (menus, keyboard, mouse, drawing, files,
// panels, the WebSocket). The drawing, undo, typing and the server protocol live in the engine.
"use strict";

(async function () {
  const VERSION = "0.1.0";
  const CELL_MIME = "application/x-ammoebius-cellblock";
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const $ = (id) => document.getElementById(id);

  // MARK: - Engine

  const wasmBytes = Uint8Array.from(atob(window.AMMOEBIUS_WASM), (c) => c.charCodeAt(0));
  const { instance, module: engineModule } = await WebAssembly.instantiate(wasmBytes, {});
  const w = instance.exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  /** Runs an engine command; `bytes` (a Uint8Array) is passed as ptr/len. Sends and shows what comes back. */
  function cmd(command, bytes) {
    let ptr = 0;
    if (bytes && bytes.length) {
      ptr = w.alloc(bytes.length);
      new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes);
      command = Object.assign({}, command, { ptr, len: bytes.length });
    }
    const json = encoder.encode(JSON.stringify(command));
    const p = w.alloc(json.length);
    new Uint8Array(w.memory.buffer, p, json.length).set(json);
    const n = w.command(p, json.length);
    w.dealloc(p, json.length);
    if (ptr) w.dealloc(ptr, bytes.length);
    const answer = JSON.parse(decoder.decode(new Uint8Array(w.memory.buffer, w.json_ptr(), n)));
    for (const text of answer.send || []) sendToServer(text);
    for (const e of answer.events || []) serverEvent(e);
    return answer;
  }

  function outputBytes() {
    return new Uint8Array(w.memory.buffer, w.bytes_ptr(), w.bytes_len()).slice();
  }

  /** Runs a command that changes the drawing, then shows the result. */
  function act(command, bytes) {
    const answer = cmd(command, bytes);
    refresh();
    return answer;
  }

  // MARK: - Settings (kept in the browser)

  const settings = Object.assign(
    { author: "", group: "", amigaKeyboard: true, amigaMode: false, zoom: 1, tools: true, host: "", port: 8000 },
    JSON.parse(localStorage.getItem("ammoebius.settings") || "{}")
  );
  function saveSettings() {
    localStorage.setItem("ammoebius.settings", JSON.stringify(settings));
  }
  const nick = () => settings.author.trim() || "Anonymous";

  // MARK: - Document state

  let st = cmd({ cmd: "state" });
  let fileName = null; // the file's name, or null for a new drawing
  let fileFormat = "ans"; // ans, xb, bin: what Save writes
  let fileHandle = null; // File System Access handle (Chrome, Edge) to save straight back
  let serverName = null;
  let socket = null;
  let preedit = ""; // a desktop dead key waiting for its letter
  let composing = false;

  function refresh() {
    st = cmd({ cmd: "state" });
    layout();
    draw();
    updatePalette();
    updateStatus();
    updateTools();
    updateUsers();
    updateTitle();
  }

  function displayName() {
    if (serverName) return serverName;
    return fileName || "Untitled";
  }

  function updateTitle() {
    document.title = `${displayName()}${st.dirty ? " (edited)" : ""} — AmMoebius`;
  }

  function newDrawing(columns = 80, rows = 25) {
    if (!confirmDiscard()) return;
    leaveServer();
    cmd({ cmd: "new", columns, rows, author: settings.author, group: settings.group });
    fileName = null;
    fileHandle = null;
    fileFormat = "ans";
    $("viewport").scrollTo(0, 0);
    refresh();
  }

  function confirmDiscard() {
    if (!st.dirty) return true;
    return confirm(`Do you want to discard the changes to ${displayName()}?`);
  }

  // MARK: - Drawing on screen

  const viewport = $("viewport");
  const sizer = $("sizer");
  const canvas = $("canvas");
  const ctx = canvas.getContext("2d");
  const offscreen = document.createElement("canvas");
  const octx = offscreen.getContext("2d");
  const PAD = 16;

  const cellW = () => st.font_width * settings.zoom;
  const cellH = () => st.font_height * settings.zoom;

  /** Where the drawing starts inside the scroll area (centred when it's smaller than the window). */
  function origin() {
    const docW = st.columns * cellW(), docH = st.rows * cellH();
    return {
      x: Math.max(PAD, Math.floor((viewport.clientWidth - docW) / 2)),
      y: Math.max(PAD, Math.floor((viewport.clientHeight - docH) / 2)),
    };
  }

  function layout() {
    const o = origin();
    sizer.style.width = `${st.columns * cellW() + 2 * o.x}px`;
    sizer.style.height = `${st.rows * cellH() + 2 * o.y}px`;
    const dpr = window.devicePixelRatio || 1;
    const cw = viewport.clientWidth, ch = viewport.clientHeight;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
      canvas.style.width = `${cw}px`;
      canvas.style.height = `${ch}px`;
    }
  }

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const cw = viewport.clientWidth, ch = viewport.clientHeight;
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
    ctx.fillRect(0, 0, cw, ch);
    const o = origin();
    const sx = viewport.scrollLeft, sy = viewport.scrollTop;
    const W = cellW(), H = cellH();
    // The visible cells.
    const c0 = Math.max(0, Math.floor((sx - o.x) / W));
    const r0 = Math.max(0, Math.floor((sy - o.y) / H));
    const c1 = Math.min(st.columns, Math.ceil((sx + cw - o.x) / W));
    const r1 = Math.min(st.rows, Math.ceil((sy + ch - o.y) / H));
    if (c1 > c0 && r1 > r0) {
      const cols = c1 - c0, rows = r1 - r0;
      const pw = cols * st.font_width, ph = rows * st.font_height;
      const ptr = w.render(c0, r0, cols, rows, settings.amigaMode ? 1 : 0);
      const image = new ImageData(new Uint8ClampedArray(w.memory.buffer, ptr, pw * ph * 4).slice(), pw, ph);
      offscreen.width = pw;
      offscreen.height = ph;
      octx.putImageData(image, 0, 0);
      ctx.drawImage(offscreen, o.x + c0 * W - sx, o.y + r0 * H - sy, cols * W, rows * H);
    }
    const cell = (x, y) => [o.x + x * W - sx, o.y + y * H - sy];

    // Selection.
    if (st.selection) {
      const [x, y, sw, sh] = st.selection;
      const [px, py] = cell(x, y);
      ctx.fillStyle = "rgba(80, 140, 255, 0.35)";
      ctx.fillRect(px, py, sw * W, sh * H);
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1;
      ctx.strokeRect(px + 0.5, py + 0.5, sw * W - 1, sh * H - 1);
      ctx.setLineDash([]);
    }

    // Other people's cursors, with their names.
    ctx.font = "11px system-ui, sans-serif";
    for (const u of st.users) {
      if (!u.cursor) continue;
      const [px, py] = cell(u.cursor[0], u.cursor[1]);
      ctx.strokeStyle = u.color;
      ctx.lineWidth = 2;
      ctx.strokeRect(px + 1, py + 1, W - 2, H - 2);
      const tw = ctx.measureText(u.nick).width + 8;
      ctx.fillStyle = u.color;
      ctx.fillRect(px, py - 15, tw, 15);
      ctx.fillStyle = "#000";
      ctx.fillText(u.nick, px + 4, py - 4);
    }

    // The cursor.
    const [cx, cy] = cell(st.cursor[0], st.cursor[1]);
    ctx.strokeStyle = "#000";
    ctx.lineWidth = 1;
    ctx.strokeRect(cx + 0.5, cy + 0.5, W - 1, H - 1);
    ctx.strokeStyle = "#fff";
    ctx.strokeRect(cx + 1.5, cy + 1.5, W - 3, H - 3);

    // A dead key waiting for its letter, on yellow (Backspace cancels it).
    const accent = preedit || st.pending_accent;
    if (accent) {
      ctx.fillStyle = "#ffcc00";
      ctx.fillRect(cx + 2, cy + 2, W - 4, H - 4);
      ctx.fillStyle = "#000";
      ctx.font = `bold ${Math.max(9, Math.round(H * 0.6))}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(accent, cx + W / 2, cy + H / 2 + 1);
      ctx.textAlign = "start";
      ctx.textBaseline = "alphabetic";
    }
    placeInput(cx, cy);
  }

  /** The hidden text box follows the cursor, so the system's accent and input popups appear there. */
  function placeInput(x, y) {
    const input = $("input");
    input.style.left = `${Math.max(0, x)}px`;
    input.style.top = `${Math.max(0, y)}px`;
  }

  function scrollToCursor() {
    const o = origin();
    const x = o.x + st.cursor[0] * cellW(), y = o.y + st.cursor[1] * cellH();
    const margin = 8;
    if (x < viewport.scrollLeft + margin) viewport.scrollLeft = x - margin;
    else if (x + cellW() > viewport.scrollLeft + viewport.clientWidth - margin) viewport.scrollLeft = x + cellW() - viewport.clientWidth + margin;
    if (y < viewport.scrollTop + margin) viewport.scrollTop = y - margin;
    else if (y + cellH() > viewport.scrollTop + viewport.clientHeight - margin) viewport.scrollTop = y + cellH() - viewport.clientHeight + margin;
  }

  viewport.addEventListener("scroll", () => draw());
  window.addEventListener("resize", () => {
    layout();
    draw();
  });

  function setZoom(z) {
    settings.zoom = Math.min(4, Math.max(1, z));
    saveSettings();
    layout();
    scrollToCursor();
    draw();
  }

  // MARK: - Mouse

  function cellAt(event) {
    const r = viewport.getBoundingClientRect();
    const o = origin();
    const x = event.clientX - r.left + viewport.scrollLeft - o.x;
    const y = event.clientY - r.top + viewport.scrollTop - o.y;
    return { x: Math.floor(x / cellW()), y: Math.floor(y / cellH()) };
  }

  let dragging = false;
  viewport.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    // Clicks on the scroll bars aren't clicks on the drawing.
    const r = viewport.getBoundingClientRect();
    if (e.clientX - r.left > viewport.clientWidth || e.clientY - r.top > viewport.clientHeight) return;
    e.preventDefault();
    focusDrawing();
    if (preedit) cancelPreedit();
    const c = cellAt(e);
    act({ cmd: "mouse_down", x: c.x, y: c.y, shift: e.shiftKey });
    dragging = true;
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const c = cellAt(e);
    act({ cmd: "mouse_drag", x: c.x, y: c.y });
    scrollToCursor();
  });
  window.addEventListener("mouseup", () => (dragging = false));

  // MARK: - Keyboard

  const input = $("input");
  const focusDrawing = () => input.focus({ preventScroll: true });
  /** After a dialog closes, Chrome shows the text box as focused but doesn't type into it until it's
   *  focused again, so take the focus away and give it back once the dialog has gone. */
  const refocusDrawing = () =>
    setTimeout(() => {
      if (document.querySelector("dialog[open]")) return;
      input.blur();
      focusDrawing();
    }, 0);
  let amigaAltDown = false; // right Option (Mac) / right Alt, AltGr (others)

  /** The menu shortcut key: ⌘ on a Mac, Ctrl elsewhere. */
  const mod = (e) => (isMac ? e.metaKey : e.ctrlKey);

  const NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
    "Escape", "Backspace", "Delete", "Insert", "Enter",
    "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12"]);

  input.addEventListener("keydown", (e) => {
    if (e.code === "AltRight" || e.key === "AltGraph") amigaAltDown = true;
    if (e.isComposing || e.keyCode === 229) return;
    // The Amiga's Alt key: by position, whatever the keyboard layout.
    if (settings.amigaKeyboard && amigaAltDown && !e.metaKey && e.code !== "AltRight") {
      const answer = cmd({ cmd: "amiga_key", code: e.code, shift: e.shiftKey });
      if (answer.handled) {
        e.preventDefault();
        refresh();
        scrollToCursor();
        return;
      }
    }
    if (shortcut(e)) {
      e.preventDefault();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault(); // keep the keyboard on the drawing
      return;
    }
    if (NAV_KEYS.has(e.key) && !(e.altKey && !amigaAltDown)) {
      const page = Math.max(1, Math.floor(viewport.clientHeight / cellH()) - 1);
      const answer = cmd({ cmd: "key", key: e.key, shift: e.shiftKey, ctrl: mod(e), page });
      if (answer.handled) {
        e.preventDefault();
        refresh();
        scrollToCursor();
      }
    }
  });
  input.addEventListener("keyup", (e) => {
    if (e.code === "AltRight" || e.key === "AltGraph") amigaAltDown = false;
  });
  window.addEventListener("blur", () => (amigaAltDown = false));

  input.addEventListener("compositionstart", () => (composing = true));
  input.addEventListener("compositionupdate", (e) => {
    preedit = e.data || "";
    draw();
  });
  input.addEventListener("compositionend", (e) => {
    composing = false;
    preedit = "";
    const text = e.data || input.value;
    input.value = "";
    if (text) typeText(text);
    else draw();
  });
  input.addEventListener("input", (e) => {
    if (composing || e.isComposing) return;
    const text = input.value;
    input.value = "";
    if (text) typeText(text.replace(/\r?\n/g, ""));
  });

  function typeText(text) {
    act({ cmd: "type", text });
    scrollToCursor();
  }

  function cancelPreedit() {
    preedit = "";
    composing = false;
    input.blur();
    input.value = "";
    focusDrawing();
  }

  // MARK: - Clipboard

  let lastCopy = null; // {text, block}: when the clipboard text is still ours, paste the block with colours

  input.addEventListener("copy", (e) => clipboardOut(e, "copy"));
  input.addEventListener("cut", (e) => clipboardOut(e, "cut"));
  input.addEventListener("paste", (e) => {
    e.preventDefault();
    const block = e.clipboardData.getData(CELL_MIME);
    const text = e.clipboardData.getData("text/plain");
    pasteData(block, text);
  });

  function clipboardOut(e, which) {
    e.preventDefault();
    const answer = act({ cmd: which });
    if (!answer.text && answer.text !== "") return;
    lastCopy = { text: answer.text, block: answer.block };
    e.clipboardData.setData("text/plain", answer.text);
    e.clipboardData.setData(CELL_MIME, answer.block);
  }

  function pasteData(block, text) {
    if (!block && lastCopy && text === lastCopy.text) block = lastCopy.block;
    if (block) act({ cmd: "paste", block });
    else if (text) act({ cmd: "paste", text });
  }

  /** Menu Copy / Cut / Paste (the keyboard uses the browser's own clipboard events). */
  async function menuClipboard(which) {
    if (which === "paste") {
      let text = "";
      try {
        text = await navigator.clipboard.readText();
      } catch (err) {
        if (lastCopy) text = lastCopy.text;
      }
      pasteData(null, text);
      return;
    }
    focusDrawing();
    if (!document.execCommand(which)) {
      const answer = act({ cmd: which });
      if (answer.text !== undefined) {
        lastCopy = { text: answer.text, block: answer.block };
        navigator.clipboard?.writeText(answer.text).catch(() => {});
      }
    }
  }

  // MARK: - Files

  function readFile(file) {
    return file.arrayBuffer().then((b) => new Uint8Array(b));
  }

  async function openFile(file, handle = null) {
    if (!confirmDiscard()) return;
    loadDrawing(file.name, await readFile(file), handle);
  }

  /** Shows a file's bytes as the drawing. The caller has asked about unsaved changes. */
  function loadDrawing(name, bytes, handle = null) {
    leaveServer();
    const answer = cmd({ cmd: "open", name }, bytes);
    if (answer.error) return message(`Couldn't open ${name}`, answer.error);
    fileName = name;
    fileHandle = handle;
    const ext = name.split(".").pop().toLowerCase();
    fileFormat = ext === "xb" ? "xb" : ext === "bin" ? "bin" : "ans";
    viewport.scrollTo(0, 0);
    refresh();
  }

  async function chooseOpen() {
    if (window.showOpenFilePicker) {
      try {
        const [handle] = await window.showOpenFilePicker({ id: "drawings" });
        return openFile(await handle.getFile(), handle);
      } catch (e) {
        if (e.name === "AbortError") return;
      }
    }
    $("file-open").click();
  }
  $("file-open").addEventListener("change", (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (f) openFile(f);
  });

  $("file-import").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    const answer = act({ cmd: "import", name: f.name }, await readFile(f));
    if (answer.error) return message(`Couldn't import ${f.name}`, answer.error);
    scrollToCursor();
    if (answer.cut_columns > 0) {
      message("Imported, with a warning",
        `The imported file is ${answer.columns + answer.cut_columns} columns wide; everything past column ${answer.columns} was cut off.`);
    }
  });

  // Drop a file on the page to open it.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f) openFile(f);
  });

  // MARK: - aSCIIaRENA (collections from asciiarena.se, through its public API)

  const ARENA = "https://asciiarena.se";
  const ARENA_PAGE = 50;
  // Shows collections, or single logos: the tagged ones from collections, or (wall) the site's own logo wall.
  const arena = { logos: false, wall: false, items: [], page: 0, pages: 0, total: 0, selected: -1, request: null, opening: null, timer: null };

  // The characters of CP437's upper half, for logos from PC collections (the API sends those as Unicode).
  const CP437_HIGH = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
  const CP437_CODES = new Map([...CP437_HIGH].map((c, i) => [c, 128 + i]));

  async function arenaGet(path, signal, type = "json") {
    let response;
    try {
      response = await fetch(`${ARENA}/api/v1${path}`, { signal });
    } catch (e) {
      if (e.name === "AbortError") throw e;
      throw new Error("aSCIIaRENA can't be reached. Check your internet connection, or try again later.");
    }
    if (response.status === 429) throw new Error("aSCIIaRENA is getting too many requests. Wait a minute and try again.");
    if (!response.ok) throw new Error(`aSCIIaRENA answered with an error (${response.status}).`);
    return type === "bytes" ? new Uint8Array(await response.arrayBuffer()) : response.json();
  }

  /** LhA and zip files: these would have to be unpacked first. */
  const isArchive = (c) => /^archive$/i.test(c.type) || /\.(lha|lzh|lzx|zip)$/i.test(c.filename);
  const canOpen = (c) => !!c && !isArchive(c) && (!arena.logos || c.text === null || !!c.text.trim());

  /** A logo from the API in the shape of a collection, with its text. */
  function arenaLogo(l) {
    return {
      id: l.id, name: l.label || "Logo", type: "", filename: l.filename, collection: l.colly_name, url: l.html_url,
      artists: l.artist ? [l.artist] : [], crews: l.crew ? [l.crew] : [], text: l.text || "",
    };
  }

  /** An entry of the logo wall. Its text or ANSI data is fetched when it's needed. */
  function arenaWallLogo(l) {
    const ansi = l.kind === "ansi";
    return {
      id: l.id, name: `Logo ${l.id}`, type: ansi ? "ANSI" : "ASCII", wall: true, url: l.html_url,
      artists: l.author ? [l.author] : [], crews: [], text: null, bytes: null,
    };
  }

  /** A logo as a file for the engine. */
  async function logoFile(logo) {
    if (!logo.wall) return arenaFile(logo, logo.text);
    if (!logo.bytes) {
      const { data } = await arenaGet(`/site-logos/${logo.id}`);
      if (data.ansi_b64) logo.bytes = rawFile(logo, Uint8Array.from(atob(data.ansi_b64), (c) => c.charCodeAt(0)));
      else if (data.text) logo.bytes = arenaFile(logo, data.text);
      else throw new Error("aSCIIaRENA has no text for this logo.");
    }
    return logo.bytes;
  }
  const isPC = (item, text) => /^cp437$/i.test(item.type) || /[\u0100-\uffff]/.test(text);

  // Logo previews are drawn by a second engine, so they look the same as in the editor and leave the drawing alone.
  let previewEngine = null;
  async function arenaPreview(logo) {
    const box = $("arena-preview"), view = $("arena-preview-canvas");
    view.hidden = true;
    if (!canOpen(logo)) return;
    let file;
    try {
      file = await logoFile(logo);
    } catch (e) {
      if (logo === arena.items[arena.selected]) $("arena-note").textContent = e.message;
      return;
    }
    const e = ((previewEngine ||= (await WebAssembly.instantiate(engineModule, {})).exports));
    if (logo !== arena.items[arena.selected]) return;
    const run = (command) => {
      const json = encoder.encode(JSON.stringify(command));
      const p = e.alloc(json.length);
      new Uint8Array(e.memory.buffer, p, json.length).set(json);
      const n = e.command(p, json.length);
      e.dealloc(p, json.length);
      return JSON.parse(decoder.decode(new Uint8Array(e.memory.buffer, e.json_ptr(), n)));
    };
    const ptr = e.alloc(file.length);
    new Uint8Array(e.memory.buffer, ptr, file.length).set(file);
    run({ cmd: "open", name: "logo.txt", ptr, len: file.length });
    e.dealloc(ptr, file.length);
    const d = run({ cmd: "state" });
    const rows = Math.min(d.rows, 400);
    const pw = d.columns * d.font_width, ph = rows * d.font_height;
    const pixels = e.render(0, 0, d.columns, rows, settings.amigaMode ? 1 : 0);
    view.width = pw;
    view.height = ph;
    view.hidden = false;
    view.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(e.memory.buffer, pixels, pw * ph * 4).slice(), pw, ph), 0, 0);
    box.scrollTo(0, 0);
  }

  /** The API's text as an 8-bit file with SAUCE info: the width, the font and who made it. */
  function arenaFile(colly, text) {
    const pc = isPC(colly, text);
    const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => {
      let out = "";
      for (const c of line) {
        if (c === "\t") out += " ".repeat(8 - (out.length % 8));
        else if (c >= " ") out += c;
      }
      return out.trimEnd();
    });
    if (arena.logos) while (lines.length > 1 && !lines[lines.length - 1]) lines.pop();
    // As wide as the art. Far longer lines are text or lost cursor codes, and wrap.
    const columns = lines.reduce((w, l) => (l.length <= 200 ? Math.max(w, l.length) : w), 80);
    const code = (c) => {
      const n = c.charCodeAt(0);
      if (n < 128) return n;
      if (pc) return CP437_CODES.get(c) ?? 63;
      return n < 256 ? n : 63;
    };
    const bytes = [];
    for (const line of lines) {
      for (let i = 0; i < line.length; i++) bytes.push(code(line[i]));
      // A full line already moved the cursor to the next one.
      if (!line.length || line.length % columns) bytes.push(10);
    }
    const rows = lines.reduce((n, l) => n + Math.max(1, Math.ceil(l.length / columns)), 0);
    return withSauce(colly, bytes, columns, rows, pc);
  }

  /** Adds SAUCE info to a file's content: the width, the font and who made it. */
  function withSauce(item, bytes, columns, rows, pc) {
    const sauce = new Uint8Array(129);
    const put = (offset, value, length) => {
      const field = sauce.subarray(1 + offset, 1 + offset + length).fill(32);
      encoder.encodeInto(value, field);
    };
    sauce[0] = 26;
    put(0, "SAUCE00", 7);
    put(7, item.name || "", 35);
    put(42, item.artists.join(", "), 20);
    put(62, item.crews.join(", "), 20);
    put(82, "", 8);
    const view = new DataView(sauce.buffer, 1);
    view.setUint32(90, bytes.length, true);
    sauce[1 + 94] = 1; // character data...
    sauce[1 + 95] = 1; // ...ANSI
    view.setUint16(96, columns, true);
    // A logo's canvas is as high as the logo.
    if (arena.logos && rows) view.setUint16(98, rows, true);
    sauce[1 + 105] = 2;
    if (pc) encoder.encodeInto("IBM VGA", sauce.subarray(1 + 106));
    const file = new Uint8Array(bytes.length + sauce.length);
    file.set(bytes);
    file.set(sauce, bytes.length);
    return file;
  }

  /** An original file from the site, made ready for the engine: it needs to know the width, and has no tabs. */
  function rawFile(item, raw) {
    const pc = /^cp437$/i.test(item.type);
    const end = raw.length - 128;
    if (end >= 0 && latin1(raw.subarray(end, end + 7)) === "SAUCE00") {
      const file = raw.slice();
      // Its own SAUCE info knows best. Only a PC file without a font name gets one.
      if (pc && !file[end + 106]) encoder.encodeInto("IBM VGA", file.subarray(end + 106));
      if (file[end + 96] || file[end + 97]) return file;
      raw = raw.subarray(0, end);
    }
    let text = latin1(raw);
    // The Amiga's one-byte CSI is the same as ESC [
    if (!pc) text = text.replace(/\x9b(?=[\d;]*m)/g, "\x1b[");
    // Moving the cursor around only works on the 80 columns it was made for.
    if (/\x1b\[[\d;]*[ABDHJfsu]/.test(text)) return withSauce(item, raw, 80, 0, pc);

    text = text.replace(/\r+\n/g, "\n");
    if (!text.includes("\n")) text = text.replace(/\r/g, "\n");
    // Spaces at the end of a line only show if there are background colours.
    const background = /\x1b\[[\d;]*(4[0-7]|10[0-7]|\b7)[;m]/.test(text);
    const unwanted = pc ? /[\x00\x07\x08\x0c\r\x1a]/g : /[\x00-\x08\x0b-\x1a\x1c-\x1f]/g;
    const lines = text.split("\n").map((line) => {
      let out = "", width = 0;
      line = line.replace(unwanted, "");
      if (!background) line = line.replace(/[ \t]+$/, "");
      for (const part of line.match(/\x1b\[[ -?]*[@-~]|\t|[^\x1b\t]+|\x1b/g) || []) {
        if (part === "\t") {
          const n = 8 - (width % 8);
          out += " ".repeat(n);
          width += n;
        } else if (part[0] === "\x1b") {
          if (part.length === 1) continue;
          out += part;
          if (part.endsWith("C")) width += Math.max(1, parseInt(part.slice(2), 10) || 1);
        } else {
          out += part;
          width += part.length;
        }
      }
      return { out, width };
    });
    while (lines.length > 1 && !lines[lines.length - 1].out) lines.pop();
    const columns = lines.reduce((w, l) => (l.width <= 200 ? Math.max(w, l.width) : w), 80);
    // A full line already moved the cursor to the next one.
    const content = lines.map((l) => l.out + (l.width && l.width % columns === 0 ? "" : "\n")).join("");
    const rows = lines.reduce((n, l) => n + Math.max(1, Math.ceil(l.width / columns)), 0);
    return withSauce(item, Uint8Array.from(content, (c) => c.charCodeAt(0)), columns, rows, pc);
  }

  /** Bytes as a string with one character per byte. */
  function latin1(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return out;
  }

  function arenaStatus(text) {
    $("arena-status").textContent = text;
  }

  function arenaSelect(index) {
    arena.selected = index;
    const rows = $("arena-list").children;
    for (let i = 0; i < rows.length; i++) rows[i].setAttribute("aria-selected", i === index);
    const colly = arena.items[index];
    if (colly) {
      rows[index].scrollIntoView({ block: "nearest" });
      $("arena-list").setAttribute("aria-activedescendant", rows[index].id);
    } else {
      $("arena-list").removeAttribute("aria-activedescendant");
    }
    $("arena-open").disabled = $("arena-insert").disabled = !canOpen(colly) || !!arena.opening;
    const link = $("arena-link");
    link.hidden = !colly;
    if (colly) {
      const place = arena.logos ? (colly.url || "").match(/#[\w-]+$/)?.[0] || "" : "";
      link.href = colly.wall ? `${ARENA}/logos` : `${ARENA}/release/${encodeURIComponent(colly.filename)}${place}`;
    }
    let note = "";
    if (colly && isArchive(colly)) note = "This one is an archive (LhA or zip), which can't be opened here. You can get it on the site.";
    else if (colly && arena.logos && !canOpen(colly)) note = "aSCIIaRENA has no text for this logo.";
    else if (colly && arena.logos && isPC(colly, colly.text || "") && !/^IBM/.test(st.font)) {
      note = "This logo uses PC characters. Inserted in this drawing it needs an IBM font (Canvas → Font).";
    }
    $("arena-note").textContent = note;
    if (arena.logos) arenaPreview(colly);
    $("arena-from").textContent = colly && arena.logos && colly.collection ? `From “${colly.collection}”` : "";
  }

  function arenaRow(colly, index) {
    const row = document.createElement("div");
    row.className = "arena-row";
    row.id = `arena-row-${index}`;
    row.setAttribute("role", "option");
    if (!canOpen(colly)) row.classList.add("archive");
    const size = colly.wall ? colly.type : arena.logos ? colly.text.split("\n").length : colly.filesize < 1024 ? `${colly.filesize} B` : `${Math.round(colly.filesize / 1024)} K`;
    for (const text of [colly.name || colly.filename, colly.artists.join(", "), colly.crews.join(", "), colly.year || "", isArchive(colly) ? "archive" : size]) {
      const cell = document.createElement("span");
      cell.textContent = text;
      cell.title = text;
      row.appendChild(cell);
    }
    row.addEventListener("click", () => arenaSelect(index));
    row.addEventListener("dblclick", () => arenaOpen());
    return row;
  }

  /** Gets the first page of a new search, or the next page of this one. */
  async function arenaLoad(more = false) {
    if (more && (arena.request || arena.page >= arena.pages)) return;
    clearTimeout(arena.timer);
    arena.request?.abort();
    const request = (arena.request = new AbortController());
    const list = $("arena-list");
    if (!more) {
      arena.items = [];
      arena.page = arena.pages = 0;
      list.innerHTML = "";
      list.scrollTop = 0;
      arenaSelect(-1);
    }
    arenaStatus("Loading…");
    const { logos, wall } = arena, what = logos ? "logos" : "collections";
    const params = new URLSearchParams({ page: arena.page + 1, per_page: ARENA_PAGE });
    if (!logos) {
      const [sort, order] = $("arena-sort").value.split(" ");
      params.set("sort", sort);
      params.set("order", order);
      const year = $("arena-year").value.trim();
      if (/^\d{4}$/.test(year)) params.set("year", year);
      if ($("arena-type").value) params.set("type", $("arena-type").value);
    }
    const text = $("arena-search").value.trim();
    if (text) params.set(wall ? "q" : $("arena-field").value, text);
    try {
      const { data, meta } = await arenaGet(`/${wall ? "site-logos" : logos ? "logos" : "collys"}?${params}`, request.signal);
      if (arena.request !== request) return;
      arena.page = meta.page;
      arena.pages = meta.total_pages;
      for (const item of data) {
        const colly = wall ? arenaWallLogo(item) : logos ? arenaLogo(item) : item;
        list.appendChild(arenaRow(colly, arena.items.length));
        arena.items.push(colly);
      }
      if (meta.total) arenaStatus(`${arena.items.length} of ${meta.total} ${what}`);
      else arenaStatus(params.has("year") ? `Nothing found from ${params.get("year")}. Try another search, or clear the year.` : "Nothing found. Try another search, or search by title, artist or crew.");
    } catch (e) {
      if (e.name !== "AbortError" && arena.request === request) arenaStatus(e.message);
    } finally {
      if (arena.request === request) arena.request = null;
    }
  }

  /** Switches between whole collections, single logos and the logo wall. */
  function arenaKind(logos, wall = false) {
    if (logos === arena.logos && wall === arena.wall) return;
    arenaSelect(-1);
    arena.logos = logos;
    arena.wall = wall;
    $("arena-collections").setAttribute("aria-pressed", !logos);
    $("arena-logos").setAttribute("aria-pressed", logos && !wall);
    $("arena-wall").setAttribute("aria-pressed", wall);
    $("dlg-arena").classList.toggle("logos", logos);
    $("dlg-arena").classList.toggle("wall", wall);
    $("arena-search").placeholder = logos ? "Search logos" : "Search collections";
    const heads = wall ? ["Logo", "Artist", "", "", "Type"] : logos ? ["Logo", "Artist", "Crew", "", "Rows"] : ["Title", "Artist", "Crew", "Year", "Size"];
    document.querySelectorAll(".arena-head span").forEach((h, i) => (h.textContent = heads[i]));
    arenaLoad();
  }

  /** A logo's file, or null if it couldn't be fetched or the window or selection changed in the meantime. */
  async function arenaLogoBytes(logo) {
    try {
      const bytes = await logoFile(logo);
      return $("dlg-arena").open && logo === arena.items[arena.selected] ? bytes : null;
    } catch (e) {
      arenaStatus(e.message);
      return null;
    }
  }

  /** Puts the selected logo in the current drawing, below the cursor's line. */
  async function arenaInsert() {
    const logo = arena.items[arena.selected];
    if (!arena.logos || !canOpen(logo)) return;
    const bytes = await arenaLogoBytes(logo);
    if (!bytes) return;
    $("dlg-arena").close();
    const answer = act({ cmd: "import", name: "logo.txt" }, bytes);
    if (answer.error) return message("Couldn't insert the logo", answer.error);
    scrollToCursor();
    if (answer.cut_columns > 0) {
      message("Inserted, with a warning",
        `The logo is ${answer.columns + answer.cut_columns} columns wide; everything past column ${answer.columns} was cut off.`);
    }
  }

  async function arenaOpen() {
    const colly = arena.items[arena.selected];
    if (!canOpen(colly) || arena.opening || !confirmDiscard()) return;
    if (arena.logos) {
      const bytes = await arenaLogoBytes(colly);
      if (!bytes) return;
      $("dlg-arena").close();
      const name = colly.name.replace(/[^\p{L}\p{N} ._-]+/gu, "").trim().slice(0, 40) || "logo";
      loadDrawing(`${name}.txt`, bytes);
      return;
    }
    const opening = (arena.opening = new AbortController());
    $("arena-open").disabled = true;
    arenaStatus(`Opening ${colly.name || colly.filename}…`);
    try {
      const raw = await arenaGet(`/collys/${colly.id}/raw`, opening.signal, "bytes");
      if (opening.signal.aborted) return;
      if (!raw.length) throw new Error("This collection's file is empty.");
      const bytes = rawFile(colly, raw);
      arena.opening = null;
      $("dlg-arena").close();
      // The name always reads as text, whatever the collection's file is called.
      loadDrawing(/\.(xb|bin)$/i.test(colly.filename) ? `${colly.filename}.txt` : colly.filename, bytes);
    } catch (e) {
      if (e.name !== "AbortError") arenaStatus(e.message);
    } finally {
      if (arena.opening === opening) arena.opening = null;
      if ($("dlg-arena").open) $("arena-open").disabled = false;
    }
  }

  function arenaDialog() {
    const dlg = $("dlg-arena");
    dlg.onclose = () => {
      arena.opening?.abort();
      arena.opening = null;
      arena.request?.abort();
      arena.request = null;
      clearTimeout(arena.timer);
      refocusDrawing();
    };
    dlg.showModal();
    $("arena-search").select();
    // The last search is still there the next time.
    if (!arena.items.length) arenaLoad();
    else {
      arenaSelect(arena.selected);
      arenaStatus(`${arena.items.length} ${arena.logos ? "logos" : "collections"} shown`);
    }
  }

  $("arena-search").addEventListener("input", () => {
    clearTimeout(arena.timer);
    arena.timer = setTimeout(() => arenaLoad(), 350);
  });
  $("arena-year").addEventListener("input", () => {
    if (!/^(\d{4})?$/.test($("arena-year").value.trim())) return;
    clearTimeout(arena.timer);
    arena.timer = setTimeout(() => arenaLoad(), 350);
  });
  $("arena-collections").addEventListener("click", () => arenaKind(false));
  $("arena-logos").addEventListener("click", () => arenaKind(true));
  $("arena-wall").addEventListener("click", () => arenaKind(true, true));
  $("arena-type").addEventListener("change", () => arenaLoad());
  $("arena-insert").addEventListener("click", arenaInsert);
  $("arena-field").addEventListener("change", () => $("arena-search").value.trim() && arenaLoad());
  $("arena-sort").addEventListener("change", () => arenaLoad());
  $("arena-list").addEventListener("scroll", (e) => {
    const l = e.target;
    if (l.scrollTop + l.clientHeight > l.scrollHeight - 120) arenaLoad(true);
  });
  $("dlg-arena").addEventListener("keydown", (e) => {
    const inList = e.target === $("arena-list");
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 12, PageUp: -12 }[e.key];
    if (step && (inList || e.target === $("arena-search"))) {
      e.preventDefault();
      const last = arena.items.length - 1;
      if (last >= 0) arenaSelect(Math.min(last, Math.max(0, arena.selected + step)));
    } else if (e.key === "Enter" && (inList || e.target === $("arena-search"))) {
      e.preventDefault();
      if (arena.selected >= 0) arenaOpen();
      else arenaLoad();
    }
  });
  $("arena-open").addEventListener("click", () => arenaOpen());
  $("arena-cancel").addEventListener("click", () => $("dlg-arena").close());

  function today() {
    const d = new Date();
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  }

  /** The file's bytes in a Save As choice; null for an error (already shown). */
  function encode(choice, includeSauce) {
    if (choice === "txt") {
      const answer = cmd({ cmd: "amiga_text" });
      return { bytes: outputBytes(), unprintable: answer.unprintable };
    }
    if (choice === "png") return { blob: pngBlob() };
    const format = choice === "amiga-ans" ? "ans" : choice;
    const command = { cmd: "save", format, include_sauce: includeSauce, date: today() };
    if (choice === "ans") command.amiga = false;
    if (choice === "amiga-ans") command.amiga = true;
    const answer = cmd(command);
    if (answer.error) {
      message("Couldn't save", answer.error);
      return null;
    }
    return { bytes: outputBytes() };
  }

  function pngBlob() {
    const pw = st.columns * st.font_width, ph = st.rows * st.font_height;
    const ptr = w.render(0, 0, st.columns, st.rows, settings.amigaMode ? 1 : 0);
    const c = document.createElement("canvas");
    c.width = pw;
    c.height = ph;
    c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(w.memory.buffer, ptr, pw * ph * 4).slice(), pw, ph), 0, 0);
    return new Promise((resolve) => c.toBlob(resolve, "image/png"));
  }

  /** Writes to a picked file where the browser allows it (Chrome, Edge), otherwise downloads. */
  async function writeOut(name, data, handle = null) {
    const blob = data.blob ? await data.blob : new Blob([data.bytes], { type: "application/octet-stream" });
    if (!handle && window.showSaveFilePicker) {
      try {
        handle = await window.showSaveFilePicker({ suggestedName: name, id: "drawings" });
      } catch (e) {
        if (e.name === "AbortError") return null;
        handle = null;
      }
    }
    if (handle) {
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return handle;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    return "download";
  }

  async function save() {
    if (fileName && fileHandle && !serverName) {
      const data = encode(fileFormat, true);
      if (!data) return;
      await writeOut(fileName, data, fileHandle);
      act({ cmd: "mark_saved" });
      return;
    }
    saveAs(true);
  }

  function baseName() {
    const n = fileName || (serverName ? serverName.replace(/[^\w.-]+/g, "_") : "untitled");
    return n.replace(/\.[^.]*$/, "");
  }

  const EXT = { ans: "ans", "amiga-ans": "ans", xb: "xb", bin: "bin", txt: "txt", png: "png" };

  function saveAs(includeSauce) {
    const dlg = $("dlg-saveas");
    dlg.querySelector("h2").textContent = includeSauce ? "Save As" : "Save Without SAUCE";
    const formatSel = $("saveas-format");
    formatSel.value = fileFormat === "ans" && st.amiga_ansi ? "amiga-ans" : fileFormat;
    $("saveas-name").value = `${baseName()}.${EXT[formatSel.value]}`;
    const note = () => {
      const v = formatSel.value;
      const notes = {
        txt: "Amiga ASCII keeps only the characters: colours and SAUCE info are not saved, and the drawing keeps its own file.",
        png: "A picture of the whole drawing as it looks on screen (Amiga Mode included). The drawing keeps its own file.",
        "amiga-ans": "Bold, italic and underline are kept as Amiga text styles.",
        ans: st.has_styles ? "PC ANSI has no bold: bold text is saved in the bright colour. Italic and underline are kept." : "",
        xb: st.has_styles ? "Bold, italic and underline are not saved in this format." : "",
        bin: st.has_styles ? "Bold, italic and underline are not saved in this format." : "",
      };
      $("saveas-note").textContent = notes[v];
      const name = $("saveas-name").value.replace(/\.(ans|xb|bin|txt|png)$/i, "");
      $("saveas-name").value = `${name}.${EXT[v]}`;
    };
    formatSel.onchange = note;
    note();
    showDialog(dlg, async () => {
      const choice = formatSel.value;
      let name = $("saveas-name").value.trim() || `untitled.${EXT[choice]}`;
      if (!/\.[a-z0-9]+$/i.test(name)) name += `.${EXT[choice]}`;
      const data = encode(choice, includeSauce);
      if (!data) return;
      const result = await writeOut(name, data);
      if (!result) return;
      if (choice === "txt" || choice === "png") {
        if (data.unprintable && data.unprintable.length) {
          message("Saved, with a warning",
            `Some characters don't print on the Amiga (codes ${data.unprintable.join(", ")}). They were saved as they are.`);
        }
        return; // an export: the drawing keeps its own file
      }
      if (serverName) return; // a copy of a server drawing
      fileName = name;
      fileFormat = EXT[choice];
      fileHandle = result === "download" ? null : result;
      act({ cmd: "mark_saved" });
    });
  }

  window.addEventListener("beforeunload", (e) => {
    if (st.dirty) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // MARK: - Dialogs

  function showDialog(dlg, onOK) {
    dlg.returnValue = "";
    dlg.onclose = () => {
      refocusDrawing();
      if (dlg.returnValue === "ok") onOK();
    };
    dlg.showModal();
  }

  function message(title, text, buttons = ["OK"]) {
    return new Promise((resolve) => {
      $("message-title").textContent = title;
      $("message-text").textContent = text;
      const menu = $("message-buttons");
      menu.innerHTML = "";
      // The main button (the last one) goes first, so Enter presses it; the CSS shows it on the right.
      [...buttons].reverse().forEach((label, i) => {
        const b = document.createElement("button");
        b.value = label;
        b.textContent = label;
        if (i === 0) b.className = "default";
        menu.appendChild(b);
      });
      const dlg = $("dlg-message");
      dlg.onclose = () => {
        refocusDrawing();
        resolve(dlg.returnValue);
      };
      dlg.showModal();
    });
  }

  function canvasSize() {
    $("size-columns").value = st.columns;
    $("size-rows").value = st.rows;
    showDialog($("dlg-size"), () => act({ cmd: "resize", columns: +$("size-columns").value, rows: +$("size-rows").value }));
  }

  function sauceInfo() {
    const s = cmd({ cmd: "sauce" });
    for (const k of ["title", "author", "group", "comments"]) $(`sauce-${k}`).value = s[k] || "";
    showDialog($("dlg-sauce"), () =>
      act({ cmd: "set_sauce", title: $("sauce-title").value, author: $("sauce-author").value, group: $("sauce-group").value, comments: $("sauce-comments").value })
    );
  }

  const fonts = cmd({ cmd: "fonts" }).fonts;
  function chooseFont() {
    const list = $("font-list");
    list.innerHTML = "";
    let group = null, og = null;
    for (const f of fonts) {
      if (f.group !== group) {
        group = f.group;
        og = document.createElement("optgroup");
        og.label = group;
        list.appendChild(og);
      }
      const o = document.createElement("option");
      o.textContent = f.name;
      o.value = f.name;
      og.appendChild(o);
    }
    list.value = st.font;
    list.ondblclick = () => $("dlg-font").close("ok");
    showDialog($("dlg-font"), () => list.value && act({ cmd: "font", name: list.value }));
  }

  function showSettings() {
    $("settings-author").value = settings.author;
    $("settings-group").value = settings.group;
    showDialog($("dlg-settings"), () => {
      settings.author = $("settings-author").value.trim();
      settings.group = $("settings-group").value.trim();
      saveSettings();
      // A blank new drawing that's still untouched gets the new author and group too.
      if (!fileName && !serverName && !st.dirty && !st.can_undo) cmd({ cmd: "identity", author: settings.author, group: settings.group });
    });
  }

  function about() {
    $("about-version").textContent = `Version ${VERSION}`;
    showDialog($("dlg-about"), () => {});
  }

  // MARK: - Server

  function parseAddress(text, port) {
    let t = text.trim(), secure = false;
    const scheme = t.match(/^(wss?):\/\//i);
    if (scheme) {
      secure = scheme[1].toLowerCase() === "wss";
      t = t.slice(scheme[0].length);
    }
    const slash = t.indexOf("/");
    let host = slash >= 0 ? t.slice(0, slash) : t;
    const path = slash >= 0 ? t.slice(slash + 1) : "";
    const colon = host.lastIndexOf(":");
    if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) {
      port = +host.slice(colon + 1);
      host = host.slice(0, colon);
    }
    return { host, port, path, secure };
  }

  function connectDialog() {
    $("connect-host").value = settings.host;
    $("connect-port").value = settings.port;
    $("connect-pass").value = "";
    const warn = $("connect-warning");
    warn.hidden = location.protocol !== "https:";
    warn.textContent = "This page is loaded over https, so the browser only allows secure servers (wss://). " +
      "Most Moebius servers use plain ws://; for those, open AmMoebius from an http:// address or from your own computer.";
    showDialog($("dlg-connect"), () => {
      settings.host = $("connect-host").value.trim();
      settings.port = +$("connect-port").value || 8000;
      saveSettings();
      if (!confirmDiscard()) return;
      connect(parseAddress(settings.host, settings.port), $("connect-pass").value);
    });
  }

  let lastAddress = null;

  function connect(address, password) {
    leaveServer();
    lastAddress = { address, password };
    const secure = address.secure || location.protocol === "https:";
    const url = `${secure ? "wss" : "ws"}://${address.host}:${address.port}/${address.path}`;
    cmd({ cmd: "connect", host: address.host, path: address.path, password, nick: nick(), group: settings.group });
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      cmd({ cmd: "server_closed", reason: e.message });
      return;
    }
    socket = ws;
    const timeout = setTimeout(() => {
      if (socket === ws && ws.readyState !== WebSocket.OPEN) {
        ws.close();
      }
    }, 15000);
    ws.onopen = () => {
      clearTimeout(timeout);
      if (socket === ws) cmd({ cmd: "server_open" });
    };
    ws.onmessage = (e) => {
      if (socket !== ws) return;
      if (typeof e.data === "string") act({ cmd: "server_text", text: e.data });
    };
    ws.onclose = (e) => {
      clearTimeout(timeout);
      if (socket !== ws) return;
      socket = null;
      const reason = e.code === 1006 ? `Couldn't reach ${address.host}:${address.port}, or the connection broke.` : e.reason || null;
      act({ cmd: "server_closed", reason });
    };
  }

  function sendToServer(text) {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(text);
  }

  /** Leave the server on purpose; the drawing stays as a local copy. */
  function leaveServer() {
    if (!socket && !st.server) return;
    const s = socket;
    socket = null;
    if (s) s.close(1000);
    cmd({ cmd: "disconnect" });
    serverName = null;
    stopIdleTimers();
    $("chat").hidden = true;
  }

  // Idle after a minute, away after five (like Moebius).
  let idleTimer = null, awayTimer = null;
  function stopIdleTimers() {
    clearTimeout(idleTimer);
    clearTimeout(awayTimer);
  }
  function startIdleTimers() {
    stopIdleTimers();
    idleTimer = setTimeout(() => {
      cmd({ cmd: "status", status: 1 });
      awayTimer = setTimeout(() => cmd({ cmd: "status", status: 2 }), 240000);
    }, 60000);
  }

  function serverEvent(e) {
    switch (e.type) {
      case "connected":
        serverName = e.name;
        fileName = null;
        fileHandle = null;
        startIdleTimers();
        $("chat-log").innerHTML = "";
        $("chat-title").textContent = `Chat — ${e.name}`;
        for (const m of e.chat_history) chatLine(m.nick, m.text, m.color, m.time);
        chatNotice(`Connected to ${e.name} as ${nick()}.`);
        $("chat").hidden = false;
        viewport.scrollTo(0, 0);
        break;
      case "refused":
        socket?.close();
        socket = null;
        message("The server refused the connection", "The password is probably wrong.");
        break;
      case "failed":
        socket?.close();
        socket = null;
        message("Couldn't connect", e.reason || "");
        break;
      case "disconnected":
        stopIdleTimers();
        chatNotice(`Disconnected${e.reason ? `: ${e.reason}` : "."}`);
        askToReconnect(e.reason);
        break;
      case "chat":
        chatLine(e.nick, e.text, e.color, e.time);
        break;
      case "notice":
        chatNotice(e.text);
        break;
      case "activity":
        startIdleTimers();
        break;
    }
  }

  async function askToReconnect(reason) {
    const name = serverName;
    serverName = null;
    const answer = await message("Disconnected from the server",
      `${reason ? reason + "\n\n" : ""}The drawing stays here as an unsaved copy. Reconnect to ${name}?`, ["Work Offline", "Reconnect"]);
    if (answer === "Reconnect" && lastAddress) {
      // The server's drawing replaces the local copy, which may have changes from while you were away.
      cmd({ cmd: "mark_saved" });
      connect(lastAddress.address, lastAddress.password);
    } else {
      $("chat").hidden = true;
    }
    refresh();
  }

  // MARK: - Chat

  function chatTime(t) {
    const d = t ? new Date(t) : new Date();
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function chatLine(nickName, text, color, time) {
    const log = $("chat-log");
    const p = document.createElement("div");
    const t = document.createElement("span");
    t.className = "time";
    t.textContent = chatTime(time);
    const n = document.createElement("span");
    n.className = "nick";
    n.style.color = shade(color);
    n.textContent = `${nickName}: `;
    p.append(t, n, document.createTextNode(text));
    log.appendChild(p);
    log.scrollTop = log.scrollHeight;
  }

  function chatNotice(text) {
    const log = $("chat-log");
    const p = document.createElement("div");
    p.className = "notice";
    p.textContent = text;
    log.appendChild(p);
    log.scrollTop = log.scrollHeight;
  }

  /** User colours are bright for the dark drawing; a darker shade reads better on the white chat. */
  function shade(hex) {
    const n = parseInt(hex.slice(1), 16);
    const f = (v) => Math.round(v * 0.62);
    return `rgb(${f(n >> 16)}, ${f((n >> 8) & 255)}, ${f(n & 255)})`;
  }

  function updateUsers() {
    const list = $("chat-users");
    if (!st.server || !st.server.ready) {
      list.innerHTML = "";
      return;
    }
    const items = [{ nick: `${st.server.nick} (you)`, status: "active", color: st.server.color }, ...st.users];
    const html = items.map((u) => `<li><span class="dot" style="background:${u.color}"></span><span></span><span class="status">${u.status}</span></li>`).join("");
    if (list.dataset.html !== JSON.stringify(items)) {
      list.innerHTML = html;
      list.querySelectorAll("li").forEach((li, i) => (li.children[1].textContent = items[i].nick));
      list.dataset.html = JSON.stringify(items);
    }
  }

  $("chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("chat-input").value.trim();
    if (!text) return;
    $("chat-input").value = "";
    act({ cmd: "chat", text, nick: nick(), group: settings.group });
  });

  // MARK: - Colours, status, tools

  function updatePalette() {
    const box = $("swatches");
    if (box.children.length !== st.palette.length) {
      box.innerHTML = "";
      st.palette.forEach((_, i) => {
        const s = document.createElement("div");
        s.className = "swatch";
        s.title = "Click: text colour. Right-click or Ctrl-click: background.";
        s.addEventListener("mousedown", (e) => {
          e.preventDefault();
          const bg = e.button === 2 || e.ctrlKey;
          act({ cmd: "colors", fg: bg ? st.fg : i, bg: bg ? i : st.bg });
          focusDrawing();
        });
        s.addEventListener("contextmenu", (e) => e.preventDefault());
        box.appendChild(s);
      });
    }
    [...box.children].forEach((s, i) => {
      s.style.background = st.palette[i];
      s.classList.toggle("fg", i === st.fg);
      s.classList.toggle("bg", i === st.bg);
    });
    $("preview-bg").style.background = st.palette[st.bg];
    $("preview-fg").style.background = st.palette[st.fg];
  }

  function updateStatus() {
    let format = "new";
    if (serverName) format = "on server";
    else if (fileName) format = fileFormat === "ans" ? (st.amiga_ansi ? "Amiga ANSI" : "PC ANSI") : fileFormat === "xb" ? "XBin" : "Binary Text";
    const parts = [
      `Col ${st.cursor[0] + 1}, Row ${st.cursor[1] + 1}`,
      `${st.columns}×${st.rows}`,
      st.font,
      st.ice_colors ? "ice colours" : "blink",
      st.insert_mode ? "insert" : "overwrite",
      format,
    ];
    $("status").innerHTML = parts.map(() => "<span></span>").join("");
    [...$("status").children].forEach((s, i) => (s.textContent = parts[i]));
  }

  function updateTools() {
    $("tools").hidden = !settings.tools;
    $("tool-insert").textContent = `Insert: ${st.insert_mode ? "On" : "Off"}`;
    $("tool-insert").classList.toggle("on", st.insert_mode);
    $("tool-amiga").textContent = `Amiga Mode: ${settings.amigaMode ? "On" : "Off"}`;
    $("tool-amiga").classList.toggle("on", settings.amigaMode);
    const s = st.styles;
    $("tool-bold").classList.toggle("on", (st.typing_style & s.bold) !== 0);
    $("tool-italic").classList.toggle("on", (st.typing_style & s.italic) !== 0);
    $("tool-underline").classList.toggle("on", (st.typing_style & s.underline) !== 0);
  }

  function toggleInsert() {
    act({ cmd: "insert_mode", on: !st.insert_mode });
  }

  function toggleAmigaMode() {
    settings.amigaMode = !settings.amigaMode;
    saveSettings();
    refresh();
  }

  /** Switches a style for typing, and sets it on the selection if there is one. */
  function toggleStyle(bit) {
    const on = (st.typing_style & bit) === 0;
    cmd({ cmd: "typing_style", style: on ? st.typing_style | bit : st.typing_style & ~bit });
    act({ cmd: "style_on_selection", bit, on });
  }

  $("tool-insert").addEventListener("click", toggleInsert);
  $("tool-amiga").addEventListener("click", toggleAmigaMode);
  $("tool-bold").addEventListener("click", () => toggleStyle(st.styles.bold));
  $("tool-italic").addEventListener("click", () => toggleStyle(st.styles.italic));
  $("tool-underline").addEventListener("click", () => toggleStyle(st.styles.underline));
  document.querySelectorAll("#tools [data-action]").forEach((b) => b.addEventListener("click", () => actions[b.dataset.action]()));
  // Panel buttons never keep the keyboard: it stays with the drawing.
  document.querySelectorAll("#tools button").forEach((b) => b.addEventListener("mousedown", (e) => e.preventDefault()));
  document.querySelectorAll(".panel .close").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.close === "tools") {
        settings.tools = false;
        saveSettings();
      }
      $(b.dataset.close).hidden = true;
      focusDrawing();
    })
  );

  // Panels can be moved by their title bar.
  document.querySelectorAll(".panel header").forEach((h) => {
    h.addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) return;
      e.preventDefault();
      const panel = h.parentElement;
      const main = $("main").getBoundingClientRect();
      const r = panel.getBoundingClientRect();
      const dx = e.clientX - r.left, dy = e.clientY - r.top;
      const move = (m) => {
        panel.style.left = `${Math.min(Math.max(0, m.clientX - main.left - dx), main.width - 40)}px`;
        panel.style.top = `${Math.min(Math.max(0, m.clientY - main.top - dy), main.height - 30)}px`;
        panel.style.right = "auto";
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        focusDrawing();
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
  });

  // MARK: - Actions, menus, shortcuts

  const actions = {
    newDrawing: () => newDrawing(80, 25),
    newFileId: () => newDrawing(45, 10),
    open: chooseOpen,
    openArena: arenaDialog,
    connect: connectDialog,
    disconnect: () => {
      leaveServer();
      refresh();
    },
    importFile: () => $("file-import").click(),
    save,
    saveAs: () => saveAs(true),
    saveWithoutSauce: () => saveAs(false),
    undo: () => act({ cmd: "undo" }),
    redo: () => act({ cmd: "redo" }),
    cut: () => menuClipboard("cut"),
    copy: () => menuClipboard("copy"),
    paste: () => menuClipboard("paste"),
    selectAll: () => act({ cmd: "select_all" }),
    delete: () => act({ cmd: "delete" }),
    insertMode: toggleInsert,
    insertRow: () => act({ cmd: "insert_row" }),
    deleteRow: () => act({ cmd: "delete_row" }),
    center: () => act({ cmd: "center" }),
    amigaKeyboard: () => {
      settings.amigaKeyboard = !settings.amigaKeyboard;
      saveSettings();
    },
    settings: showSettings,
    font: chooseFont,
    iceColors: () => act({ cmd: "ice_colors" }),
    canvasSize,
    sauce: sauceInfo,
    amigaMode: toggleAmigaMode,
    zoomIn: () => setZoom(settings.zoom + 1),
    zoomOut: () => setZoom(settings.zoom - 1),
    actualSize: () => setZoom(1),
    tools: () => {
      settings.tools = !settings.tools;
      saveSettings();
      updateTools();
    },
    chat: () => {
      if (st.connected) $("chat").hidden = !$("chat").hidden;
    },
    about,
  };

  // Shortcuts that the browser doesn't keep for itself. "M" is ⌘ on a Mac, Ctrl elsewhere.
  const SHORTCUTS = {
    newDrawing: "M-Alt-N",
    open: "M-O",
    connect: "M-Shift-K",
    save: "M-S",
    saveAs: "M-Shift-S",
    undo: "M-Z",
    redo: "M-Shift-Z",
    selectAll: "M-A",
    insertRow: "M-ArrowUp",
    deleteRow: "M-ArrowDown",
    center: "M-E",
    canvasSize: "M-Alt-R",
    sauce: "M-I",
    zoomIn: "M-=",
    zoomOut: "M--",
    actualSize: "M-0",
  };
  const DISPLAY_KEYS = { ArrowUp: "↑", ArrowDown: "↓" };

  function shortcutLabel(s) {
    if (!s) return "";
    const parts = s.split("-").filter((p) => p !== "");
    const key = s.endsWith("--") ? "-" : parts.pop();
    const k = DISPLAY_KEYS[key] || key;
    if (isMac) {
      const sym = { M: "⌘", Alt: "⌥", Shift: "⇧" };
      return parts.map((p) => sym[p]).join("") + k;
    }
    return [...parts.map((p) => (p === "M" ? "Ctrl" : p)), k].join("+");
  }

  function shortcut(e) {
    // AltGr arrives as Ctrl+Alt on Windows: it's the Amiga Alt key, not a shortcut.
    if (!mod(e) || amigaAltDown) return false;
    for (const [action, s] of Object.entries(SHORTCUTS)) {
      const parts = s.split("-");
      const key = s.endsWith("--") ? "-" : parts[parts.length - 1];
      const wantAlt = parts.includes("Alt"), wantShift = parts.includes("Shift");
      const matches = key.length === 1
        ? (e.code === `Key${key}` || e.code === `Digit${key}` || e.key.toUpperCase() === key || (key === "=" && e.code === "Equal") || (key === "-" && e.code === "Minus"))
        : e.key === key;
      if (matches && e.altKey === wantAlt && e.shiftKey === wantShift) {
        closeMenus();
        actions[action]();
        return true;
      }
    }
    return false;
  }

  const MENUS = [
    ["File", [
      ["New", "newDrawing"], ["New file_id", "newFileId"], ["Open…", "open"], ["Open from aSCIIaRENA…", "openArena"], "-",
      ["Connect to Server…", "connect"], ["Disconnect", "disconnect", () => !!st.server], "-",
      ["Import File Below Cursor…", "importFile"], "-",
      ["Save", "save"], ["Save As…", "saveAs"], ["Save Without SAUCE…", "saveWithoutSauce"],
    ]],
    ["Edit", [
      ["Undo", "undo", () => st.can_undo], ["Redo", "redo", () => st.can_redo], "-",
      ["Cut", "cut", () => !!st.selection, null, isMac ? "⌘X" : "Ctrl+X"],
      ["Copy", "copy", () => !!st.selection, null, isMac ? "⌘C" : "Ctrl+C"],
      ["Paste", "paste", null, null, isMac ? "⌘V" : "Ctrl+V"],
      ["Select All", "selectAll"], ["Delete", "delete", () => !!st.selection], "-",
      ["Insert Mode", "insertMode", null, () => st.insert_mode, "Insert"], ["Insert Row", "insertRow"], ["Delete Row", "deleteRow"],
      ["Center", "center"], "-",
      ["Amiga Keyboard", "amigaKeyboard", null, () => settings.amigaKeyboard], ["Settings…", "settings"],
    ]],
    ["Canvas", [
      ["Font…", "font"], ["Ice Colours", "iceColors", null, () => st.ice_colors], ["Canvas Size…", "canvasSize"], ["SAUCE Info…", "sauce"],
    ]],
    ["View", [
      ["Amiga Mode", "amigaMode", null, () => settings.amigaMode], "-",
      ["Zoom In", "zoomIn", () => settings.zoom < 4], ["Zoom Out", "zoomOut", () => settings.zoom > 1], ["Actual Size", "actualSize"],
    ]],
    ["Window", [
      ["Tools", "tools", null, () => settings.tools], ["Chat", "chat", () => st.connected, () => !$("chat").hidden],
    ]],
    ["Help", [["About AmMoebius", "about"]]],
  ];

  const menubar = $("menubar");
  let openMenu = null;

  function closeMenus() {
    menubar.querySelectorAll(".menu").forEach((m) => m.remove());
    menubar.querySelectorAll(".title").forEach((t) => t.classList.remove("open"));
    openMenu = null;
  }

  function showMenu(titleEl, items) {
    closeMenus();
    openMenu = titleEl;
    titleEl.classList.add("open");
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.style.left = `${titleEl.offsetLeft}px`;
    for (const item of items) {
      if (item === "-") {
        menu.appendChild(Object.assign(document.createElement("div"), { className: "sep" }));
        continue;
      }
      const [label, action, enabled, checked, keyLabel] = item;
      const el = document.createElement("div");
      el.className = "item";
      if (enabled && !enabled()) el.classList.add("disabled");
      if (checked && checked()) el.classList.add("checked");
      const l = document.createElement("span");
      l.textContent = label;
      const k = document.createElement("span");
      k.className = "key";
      k.textContent = keyLabel || shortcutLabel(SHORTCUTS[action]);
      el.append(l, k);
      el.addEventListener("mousedown", (e) => e.preventDefault());
      el.addEventListener("click", () => {
        if (el.classList.contains("disabled")) return;
        closeMenus();
        actions[action]();
        if (!document.querySelector("dialog[open]")) focusDrawing();
      });
      menu.appendChild(el);
    }
    menubar.appendChild(menu);
  }

  for (const [title, items] of MENUS) {
    const t = document.createElement("div");
    t.className = "title";
    t.textContent = title;
    t.addEventListener("mousedown", (e) => {
      e.preventDefault();
      if (openMenu === t) closeMenus();
      else showMenu(t, items);
    });
    t.addEventListener("mouseenter", () => {
      if (openMenu && openMenu !== t) showMenu(t, items);
    });
    menubar.appendChild(t);
  }
  window.addEventListener("mousedown", (e) => {
    if (openMenu && !e.target.closest("#menubar")) closeMenus();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openMenu) closeMenus();
    // Shortcuts also work when the keyboard isn't on the drawing (after clicking a panel, say).
    if (document.activeElement !== input && !document.querySelector("dialog[open]") && !e.target.closest("input, textarea, select")) {
      if (shortcut(e)) e.preventDefault();
    }
  });

  // MARK: - Start

  if (settings.author || settings.group) cmd({ cmd: "identity", author: settings.author, group: settings.group });
  refresh();
  focusDrawing();
  window.ammoebius = { cmd, act, refresh, settings }; // for the browser console
})().catch((e) => {
  document.body.innerHTML = `<p style="color:#fff;font:14px system-ui;padding:20px">AmMoebius couldn't start: ${e}</p>`;
  console.error(e);
});
