//! The editor: one drawing with its cursor, selection, colours, undo, Insert mode, text styles and the
//! connection to a Moebius server. The logic is the Linux version's (ammoebius/src/editor.rs), without GTK:
//! the web page sends keys, mouse and file data in, and gets messages to send to the server and events out.

use crate::keys::{self, AltOutput, DeadKey};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use textmode::protocol::{self, Action, Message};
use textmode::{Cell, CellBlock, CellRect, Change, FileFormat, FontLibrary, SauceInfo, TextDocument};

/// F1-F12 characters (Moebius's default F-key set).
const FUNCTION_KEY_CODES: [u8; 12] = [176, 177, 178, 219, 223, 220, 221, 222, 254, 250, 32, 32];

pub const STATUS_NAMES: [&str; 4] = ["active", "idle", "away", "web viewer"];

/// A colour per user id, for their cursor and their name in the chat.
pub fn user_color(id: i64) -> &'static str {
    const COLORS: [&str; 6] = ["#ff55cc", "#40d9ff", "#ffd933", "#66ff73", "#ff8c33", "#a680ff"];
    COLORS[id.rem_euclid(COLORS.len() as i64) as usize]
}

/// Another person on the server.
#[derive(Clone, Debug)]
pub struct RemoteUser {
    pub nick: String,
    pub status: i64,
    /// Where their cursor is, or None when hidden.
    pub cursor: Option<(usize, usize)>,
}

enum UndoStep {
    Cells { changes: Vec<(usize, Cell, Cell)>, before: (usize, usize), after: (usize, usize) },
    Document { before: Box<TextDocument>, after: Box<TextDocument>, cursor_before: (usize, usize), cursor_after: (usize, usize) },
}

/// The connection to a Moebius server. The page owns the WebSocket; this is the protocol side.
pub struct Server {
    pub host: String,
    pub path: String,
    pub nick: String,
    pub group: String,
    password: String,
    /// Our id, from the server's welcome.
    pub id: Option<i64>,
    /// The drawing has arrived.
    pub ready: bool,
    /// Messages that arrived before the drawing (Moebius queues these too).
    queued: Vec<Message>,
    status: i64,
}

pub struct Editor {
    pub doc: TextDocument,
    pub dirty: bool,
    pub cursor: (usize, usize),
    pub fg: u32,
    pub bg: u32,
    pub selection: Option<CellRect>,
    anchor: Option<(i64, i64)>,
    undo: Vec<UndoStep>,
    redo: Vec<UndoStep>,
    pub insert_mode: bool,
    /// Bold / italic / underline for typing (textmode::style bits).
    pub typing_style: u8,
    /// The waiting Amiga dead key (right ⌘ / AltGr with F...K).
    pub pending_accent: Option<DeadKey>,
    pub server: Option<Server>,
    pub users: BTreeMap<i64, RemoteUser>,
    /// Messages for the page to send over the WebSocket.
    pub outbox: Vec<String>,
    /// Things the page shows: chat lines, notices, connected / disconnected...
    pub events: Vec<Value>,
}

impl Editor {
    pub fn new(doc: TextDocument) -> Editor {
        Editor {
            doc,
            dirty: false,
            cursor: (0, 0),
            fg: 7,
            bg: 0,
            selection: None,
            anchor: None,
            undo: Vec::new(),
            redo: Vec::new(),
            insert_mode: false,
            typing_style: 0,
            pending_accent: None,
            server: None,
            users: BTreeMap::new(),
            outbox: Vec::new(),
            events: Vec::new(),
        }
    }

    /// A new drawing (or an opened file) in this editor. Insert mode and the typing style stay.
    pub fn replace_all(&mut self, doc: TextDocument) {
        let (insert, style) = (self.insert_mode, self.typing_style);
        *self = Editor::new(doc);
        self.insert_mode = insert;
        self.typing_style = style;
    }

    pub fn is_connected(&self) -> bool {
        self.server.as_ref().map_or(false, |s| s.ready)
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    fn cursor_i64(&self) -> (i64, i64) {
        (self.cursor.0 as i64, self.cursor.1 as i64)
    }

    fn notice(&mut self, text: String) {
        self.events.push(json!({"type": "notice", "text": text}));
    }

    // MARK: - Keys

    /// A key the page didn't turn into text. `page` is how many rows Page Up/Down move. Returns false if
    /// the key does nothing here.
    pub fn key(&mut self, key: &str, shift: bool, ctrl: bool, page: i64) -> bool {
        // A waiting Amiga dead key: Backspace, Escape and the movement keys cancel it (like a Mac).
        if self.pending_accent.is_some() && !key.starts_with('F') {
            self.pending_accent = None;
            if matches!(key, "Backspace" | "Escape") {
                return true;
            }
        }
        let (x, y) = self.cursor_i64();
        let (columns, rows) = (self.doc.columns as i64, self.doc.rows as i64);
        if let Some(n) = key.strip_prefix('F').and_then(|n| n.parse::<usize>().ok()).filter(|n| (1..=12).contains(n)) {
            if ctrl {
                return false;
            }
            self.put(FUNCTION_KEY_CODES[n - 1]);
            return true;
        }
        if shift && !ctrl {
            let extend = match key {
                "ArrowUp" => Some((0, -1)),
                "ArrowDown" => Some((0, 1)),
                "ArrowLeft" => Some((-1, 0)),
                "ArrowRight" => Some((1, 0)),
                _ => None,
            };
            if let Some((dx, dy)) = extend {
                self.extend_selection(dx, dy);
                return true;
            }
        }
        if ctrl {
            return match key {
                "Home" => {
                    self.clear_selection();
                    self.move_cursor(0, 0);
                    true
                }
                "End" => {
                    self.clear_selection();
                    self.move_cursor(x, rows - 1);
                    true
                }
                _ => false,
            };
        }
        let page = page.max(1);
        match key {
            "Escape" => self.clear_selection(),
            "Backspace" => self.backspace(),
            "Delete" => self.delete_forward(),
            "Insert" => self.insert_mode = !self.insert_mode,
            "Enter" => {
                self.clear_selection();
                self.new_line();
            }
            _ => {
                let target = match key {
                    "ArrowUp" => (x, y - 1),
                    "ArrowDown" => (x, y + 1),
                    "ArrowLeft" => (x - 1, y),
                    "ArrowRight" => (x + 1, y),
                    "Home" => (0, y),
                    "End" => (columns - 1, y),
                    "PageUp" => (x, y - page),
                    "PageDown" => (x, y + page),
                    _ => return false,
                };
                self.clear_selection();
                self.move_cursor(target.0, target.1);
            }
        }
        true
    }

    /// A key pressed with the Amiga Alt key (right ⌘ / AltGr), by position. Returns false if the key has
    /// nothing on the Amiga's Alt layer.
    pub fn amiga_key(&mut self, code: &str, shift: bool) -> bool {
        let Some(entry) = keys::entry(code) else { return false };
        let output = if shift { entry.shift_alt } else { entry.alt };
        match output {
            Some(AltOutput::Char(c)) => {
                self.pending_accent = None;
                self.type_char(c);
                true
            }
            Some(AltOutput::Dead(accent)) => {
                self.pending_accent = Some(accent);
                true
            }
            None => false,
        }
    }

    // MARK: - Changing the drawing

    /// Cell changes as one undo step. On a server they're sent as they happen.
    pub fn apply(&mut self, changes: Vec<Change>, cursor: Option<(i64, i64)>) {
        if changes.is_empty() && cursor.is_none() {
            return;
        }
        let before = self.cursor;
        let recorded: Vec<(usize, Cell, Cell)> = changes
            .iter()
            .map(|&(i, new)| {
                let old = self.doc.cells[i];
                self.doc.cells[i] = new;
                (i, old, new)
            })
            .collect();
        if let Some((cx, cy)) = cursor {
            self.move_cursor(cx, cy);
        }
        self.undo.push(UndoStep::Cells { changes: recorded, before, after: self.cursor });
        self.redo.clear();
        self.send_cells(&changes);
        if !self.is_connected() {
            self.dirty = true;
        }
    }

    fn send_cells(&mut self, changes: &[Change]) {
        if !self.is_connected() {
            return;
        }
        let columns = self.doc.columns;
        for &(i, cell) in changes {
            self.send(Action::Draw, json!({"x": i % columns, "y": i / columns, "block": protocol::cell_json(cell)}));
        }
    }

    /// Replace the whole document (resize, import, font change...) as one undoable step.
    /// On a server the changes are sent instead, and they can't be undone (like Moebius): undoing would
    /// bring back an old copy of the whole drawing over other people's work.
    pub fn replace_document(&mut self, new_doc: TextDocument, cursor: Option<(usize, usize)>) {
        let old = self.doc.clone();
        let cursor_before = self.cursor;
        self.show_document(new_doc.clone(), cursor);
        if self.is_connected() {
            self.undo.clear();
            self.redo.clear();
            self.send_changes(&old, &new_doc);
        } else {
            self.undo.push(UndoStep::Document {
                before: Box::new(old),
                after: Box::new(new_doc),
                cursor_before,
                cursor_after: self.cursor,
            });
            self.redo.clear();
            self.dirty = true;
        }
    }

    fn show_document(&mut self, new_doc: TextDocument, cursor: Option<(usize, usize)>) {
        let (cx, cy) = cursor.unwrap_or(self.cursor);
        self.cursor = (cx.min(new_doc.columns - 1), cy.min(new_doc.rows - 1));
        if let Some(sel) = self.selection {
            if sel.clipped(new_doc.columns, new_doc.rows) != Some(sel) {
                self.selection = None;
                self.anchor = None;
            }
        }
        self.doc = new_doc;
    }

    fn send_changes(&mut self, old: &TextDocument, new: &TextDocument) {
        let changes = protocol::changes(old, new);
        if let Some((columns, rows)) = changes.canvas_size {
            self.send(Action::SetCanvasSize, json!({"columns": columns, "rows": rows}));
        }
        if let Some(name) = changes.font_name {
            self.send(Action::ChangeFont, json!({"font_name": name}));
        }
        if let Some(ice) = changes.ice_colors {
            self.send(Action::IceColors, json!({"value": ice}));
        }
        if let Some(s) = changes.sauce {
            self.send(Action::Sauce, json!({"title": s.title, "author": s.author, "group": s.group, "comments": s.comments}));
        }
        for (x, y, cell) in changes.draws {
            self.send(Action::Draw, json!({"x": x, "y": y, "block": protocol::cell_json(cell)}));
        }
    }

    pub fn undo(&mut self) {
        let Some(step) = self.undo.pop() else { return };
        let redo = self.revert(step, true);
        self.redo.push(redo);
    }

    pub fn redo(&mut self) {
        let Some(step) = self.redo.pop() else { return };
        let undo = self.revert(step, false);
        self.undo.push(undo);
    }

    /// Applies an undo step backwards (or forwards for redo) and returns the step to go the other way.
    fn revert(&mut self, step: UndoStep, backwards: bool) -> UndoStep {
        match step {
            UndoStep::Cells { changes, before, after } => {
                let sent: Vec<Change> = changes
                    .iter()
                    .map(|&(i, old, new)| {
                        let value = if backwards { old } else { new };
                        self.doc.cells[i] = value;
                        (i, value)
                    })
                    .collect();
                let target = if backwards { before } else { after };
                self.move_cursor(target.0 as i64, target.1 as i64);
                self.send_cells(&sent);
                if !self.is_connected() {
                    self.dirty = true;
                }
                UndoStep::Cells { changes, before, after }
            }
            UndoStep::Document { before, after, cursor_before, cursor_after } => {
                let (doc, cursor) = if backwards { ((*before).clone(), cursor_before) } else { ((*after).clone(), cursor_after) };
                self.show_document(doc, Some(cursor));
                self.dirty = true;
                UndoStep::Document { before, after, cursor_before, cursor_after }
            }
        }
    }

    pub fn move_cursor(&mut self, x: i64, y: i64) {
        let (columns, rows) = (self.doc.columns as i64, self.doc.rows as i64);
        let n = (x.clamp(0, columns - 1) as usize, y.clamp(0, rows - 1) as usize);
        if self.cursor != n {
            self.cursor = n;
            if self.is_connected() {
                self.send(Action::Cursor, json!({"x": n.0, "y": n.1}));
            }
        }
    }

    // MARK: - Typing

    /// Typed text. A waiting Amiga dead key goes onto the first character.
    pub fn type_text(&mut self, text: &str) {
        for ch in text.chars() {
            if let Some(accent) = self.pending_accent.take() {
                match keys::compose(accent, ch) {
                    Some(c) => self.type_char(c),
                    None => {
                        // Not a letter that takes this accent: the accent on its own, then the character.
                        self.type_char(accent.spacing());
                        self.type_char(ch);
                    }
                }
            } else {
                self.type_char(ch);
            }
        }
    }

    fn type_char(&mut self, ch: char) {
        if let Some(code) = self.doc.font.layout.encode(ch) {
            self.put(code);
        }
    }

    fn put(&mut self, code: u8) {
        self.clear_selection();
        let (x, y) = self.cursor;
        let mut changes = Vec::new();
        let d = &self.doc;
        if self.insert_mode {
            // Push the rest of the line one to the right; the last character falls off the edge.
            for column in (x + 1..d.columns).rev() {
                let moved = d.get(column - 1, y);
                if d.get(column, y) != moved {
                    changes.push((d.index(column, y), moved));
                }
            }
        }
        // Styles only exist in local files: the Moebius protocol can't carry them.
        let style = if self.is_connected() { 0 } else { self.typing_style };
        changes.push((d.index(x, y), Cell::styled(code, self.fg, self.bg, style)));
        let columns = d.columns;
        self.apply(changes, Some(((x + 1).min(columns - 1) as i64, y as i64)));
    }

    fn new_line(&mut self) {
        let (y, rows, columns) = (self.cursor.1, self.doc.rows, self.doc.columns);
        if y == rows - 1 {
            let mut grown = self.doc.clone();
            grown.resize(columns, rows + 1);
            self.replace_document(grown, Some((0, y + 1)));
        } else {
            self.move_cursor(0, y as i64 + 1);
        }
    }

    fn backspace(&mut self) {
        if self.selection.is_some() {
            return self.delete_selection();
        }
        let (x, y) = self.cursor;
        if x == 0 {
            return;
        }
        let changes = if self.insert_mode { self.pull_line_left(x - 1) } else { vec![(self.doc.index(x - 1, y), Cell::BLANK)] };
        self.apply(changes, Some((x as i64 - 1, y as i64)));
    }

    fn delete_forward(&mut self) {
        if self.selection.is_some() {
            return self.delete_selection();
        }
        let (x, y) = self.cursor;
        let changes = if self.insert_mode { self.pull_line_left(x) } else { vec![(self.doc.index(x, y), Cell::BLANK)] };
        self.apply(changes, None);
    }

    /// Removes the character at column `x` of the cursor's line and moves the rest of the line one to the left,
    /// with a blank at the end (insert mode's Delete and Backspace).
    fn pull_line_left(&self, x: usize) -> Vec<Change> {
        let y = self.cursor.1;
        let d = &self.doc;
        (x..d.columns)
            .filter_map(|column| {
                let moved = if column + 1 < d.columns { d.get(column + 1, y) } else { Cell::BLANK };
                (d.get(column, y) != moved).then(|| (d.index(column, y), moved))
            })
            .collect()
    }

    // MARK: - Selection and clipboard

    pub fn clear_selection(&mut self) {
        self.anchor = None;
        self.selection = None;
    }

    /// Mouse down (or Shift-click to extend).
    pub fn begin_selection(&mut self, x: i64, y: i64, extending: bool) {
        if extending {
            if self.anchor.is_none() {
                self.anchor = Some(self.cursor_i64());
            }
            self.move_cursor(x, y);
            self.selection = Some(CellRect::from_corners(self.anchor.unwrap(), self.cursor_i64()));
        } else {
            self.clear_selection();
            self.move_cursor(x, y);
            self.anchor = Some(self.cursor_i64());
        }
    }

    /// Mouse dragged. A drag that stays inside the cell it started in is just a click: it selects nothing.
    pub fn drag_selection(&mut self, x: i64, y: i64) {
        if self.anchor.is_none() {
            self.anchor = Some(self.cursor_i64());
        }
        self.move_cursor(x, y);
        let anchor = self.anchor.unwrap();
        self.selection = if anchor == self.cursor_i64() { None } else { Some(CellRect::from_corners(anchor, self.cursor_i64())) };
    }

    fn extend_selection(&mut self, dx: i64, dy: i64) {
        if self.selection.is_none() || self.anchor.is_none() {
            self.anchor = Some(self.cursor_i64());
        }
        let (x, y) = self.cursor_i64();
        self.move_cursor(x + dx, y + dy);
        self.selection = Some(CellRect::from_corners(self.anchor.unwrap(), self.cursor_i64()));
    }

    /// Backspace / Delete with a selection: clears it, and the selection goes away, so the next
    /// Backspace works on the cursor again.
    pub fn delete_selection(&mut self) {
        let Some(sel) = self.selection else { return };
        let changes = self.doc.clear_changes(sel);
        self.clear_selection();
        self.apply(changes, None);
    }

    /// Bold / italic / underline on or off for every cell in the selection (Tools buttons).
    /// Does nothing without a selection, or on a server.
    pub fn set_style_on_selection(&mut self, bit: u8, on: bool) {
        if self.is_connected() {
            return;
        }
        let Some(sel) = self.selection else { return };
        let d = &self.doc;
        let Some(r) = sel.clipped(d.columns, d.rows) else { return };
        let mut changes = Vec::new();
        for y in r.y..=r.max_y() {
            for x in r.x..=r.max_x() {
                let (x, y) = (x as usize, y as usize);
                let mut cell = d.get(x, y);
                cell.style = if on { cell.style | bit } else { cell.style & !bit };
                if cell != d.get(x, y) {
                    changes.push((d.index(x, y), cell));
                }
            }
        }
        self.apply(changes, None);
    }

    pub fn select_all(&mut self) {
        let (columns, rows) = (self.doc.columns as i64, self.doc.rows as i64);
        self.anchor = Some((0, 0));
        self.move_cursor(columns - 1, rows - 1);
        self.selection = Some(CellRect::new(0, 0, columns, rows));
    }

    /// The selection as a block (with colours, for AmMoebius) and as text (for other apps).
    pub fn copy(&self) -> Option<(CellBlock, String)> {
        let sel = self.selection?;
        let block = self.doc.block(sel);
        let text = block.text(self.doc.font.layout);
        Some((block, text))
    }

    pub fn cut(&mut self) -> Option<(CellBlock, String)> {
        let copied = self.copy()?;
        let changes = self.doc.clear_changes(self.selection?);
        self.apply(changes, None);
        Some(copied)
    }

    pub fn paste_block(&mut self, block: &CellBlock) {
        let (x, y) = self.cursor_i64();
        let changes = self.doc.paste_changes(block, x, y);
        self.apply(changes, None);
        self.select_pasted(CellRect::new(x, y, block.columns as i64, block.rows as i64));
    }

    pub fn paste_text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let (x, y) = self.cursor_i64();
        let (changes, rect) = self.doc.text_changes(text, x, y, self.fg, self.bg);
        self.apply(changes, None);
        self.select_pasted(rect);
    }

    /// Show what was pasted as the selection, so it can be copied or deleted again straight away.
    fn select_pasted(&mut self, rect: CellRect) {
        let Some(clipped) = rect.clipped(self.doc.columns, self.doc.rows) else { return };
        self.anchor = Some((clipped.max_x(), clipped.max_y()));
        self.selection = Some(clipped);
    }

    // MARK: - Rows, lines, canvas

    pub fn insert_row(&mut self) {
        let mut doc = self.doc.clone();
        doc.insert_row(self.cursor.1);
        self.replace_document(doc, None);
    }

    pub fn delete_row(&mut self) {
        let mut doc = self.doc.clone();
        doc.delete_row(self.cursor.1);
        self.replace_document(doc, None);
    }

    /// Center: centres the selected block as a whole, or the cursor's line when nothing is selected.
    pub fn center(&mut self) {
        let Some(sel) = self.selection else {
            return self.center_line();
        };
        let Some((changes, offset)) = self.doc.centered_block(sel) else { return };
        // The selection moves along with the block.
        let columns = self.doc.columns as i64;
        let shift = |x: i64| (x + offset).clamp(0, columns - 1);
        let (cx, cy) = self.cursor_i64();
        let new_anchor = self.anchor.map(|(ax, ay)| (shift(ax), ay));
        self.apply(changes, Some((shift(cx), cy)));
        if let Some(a) = new_anchor {
            self.anchor = Some(a);
            self.selection = Some(CellRect::from_corners(a, self.cursor_i64()));
        }
    }

    fn center_line(&mut self) {
        let y = self.cursor.1;
        let d = &self.doc;
        let Some(row) = d.centered_row(y) else { return };
        let base = y * d.columns;
        let changes: Vec<Change> =
            row.iter().enumerate().filter(|(x, c)| d.cells[base + x] != **c).map(|(x, c)| (base + x, *c)).collect();
        self.apply(changes, None);
    }

    pub fn set_font(&mut self, name: &str) {
        let Some(font) = FontLibrary::font(name) else { return };
        if self.doc.font == font {
            return;
        }
        let mut doc = self.doc.clone();
        doc.font = font;
        self.replace_document(doc, None);
    }

    pub fn toggle_ice_colors(&mut self) {
        let mut doc = self.doc.clone();
        doc.ice_colors = !doc.ice_colors;
        self.replace_document(doc, None);
    }

    pub fn resize_canvas(&mut self, columns: usize, rows: usize) {
        if self.doc.columns == columns && self.doc.rows == rows {
            return;
        }
        let mut doc = self.doc.clone();
        doc.resize(columns, rows);
        self.replace_document(doc, None);
    }

    pub fn set_sauce(&mut self, sauce: SauceInfo) {
        if self.doc.sauce == sauce {
            return;
        }
        let mut doc = self.doc.clone();
        doc.sauce = sauce;
        self.replace_document(doc, None);
    }

    /// Inserts a whole drawing below the cursor's line. Returns how many columns were cut off (0 if none).
    pub fn import_block(&mut self, block: CellBlock) -> usize {
        if block.rows == 0 {
            return 0;
        }
        let mut doc = self.doc.clone();
        let start = doc.insert_rows(&block, self.cursor.1 as i64);
        let columns = doc.columns;
        self.replace_document(doc, Some((0, start)));
        block.columns.saturating_sub(columns)
    }

    // MARK: - Server

    /// Sends a message to the server (with our id, like Moebius). Anything we do makes us active again.
    fn send(&mut self, action: Action, data: Value) {
        let Some(server) = self.server.as_mut() else { return };
        let mut data = data;
        if let (Some(id), Some(obj)) = (server.id, data.as_object_mut()) {
            obj.insert("id".into(), id.into());
        }
        self.outbox.push(protocol::encode(action, data));
        if server.ready && action != Action::Connected && action != Action::Status {
            self.events.push(json!({"type": "activity"}));
            self.set_status(0);
        }
    }

    /// Active (0), idle (1) or away (2). The page's timers set idle and away.
    pub fn set_status(&mut self, status: i64) {
        let Some(server) = self.server.as_mut() else { return };
        let Some(id) = server.id else { return };
        if !server.ready || server.status == status {
            return;
        }
        server.status = status;
        self.outbox.push(protocol::encode(Action::Status, json!({"id": id, "status": status})));
    }

    /// Starts talking to a server; the page opens the WebSocket and calls `server_open` when it's open.
    pub fn connect(&mut self, host: &str, path: &str, password: &str, nick: &str, group: &str) {
        self.server = Some(Server {
            host: host.to_string(),
            path: path.to_string(),
            nick: nick.to_string(),
            group: group.to_string(),
            password: password.to_string(),
            id: None,
            ready: false,
            queued: Vec::new(),
            status: 0,
        });
        self.users.clear();
    }

    /// The WebSocket is open: introduce ourselves, the same as Moebius's Connection.open().
    /// Without a nick the server would treat us as a web viewer.
    pub fn server_open(&mut self) {
        let Some(s) = self.server.as_ref() else { return };
        let data = json!({"nick": s.nick, "group": s.group, "pass": s.password});
        self.send(Action::Connected, data);
    }

    pub fn server_text(&mut self, text: &str) {
        let Some(message) = protocol::parse(text) else { return };
        match self.server.as_ref() {
            None => return,
            Some(s) if s.ready => return self.server_message(message),
            Some(_) => {}
        }
        match message.action() {
            Some(Action::Connected) => {
                let doc = match message.data.get("doc").and_then(Value::as_object) {
                    Some(d) => protocol::document_from(d).map_err(|e| e.to_string()),
                    None => Err("The server didn't send a drawing.".to_string()),
                };
                match doc {
                    Ok(doc) => {
                        let server = self.server.take();
                        self.replace_all(doc);
                        self.server = server;
                        let server = self.server.as_mut().unwrap();
                        server.id = message.int("id");
                        server.ready = true;
                        let own = server.id;
                        let (host, path) = (server.host.clone(), server.path.clone());
                        for item in message.data.get("users").and_then(Value::as_array).into_iter().flatten() {
                            let Some(data) = item.as_object() else { continue };
                            let Some(id) = protocol::int(data.get("id")) else { continue };
                            if Some(id) != own {
                                if let Some(user) = remote_user(data) {
                                    self.users.insert(id, user);
                                }
                            }
                        }
                        let history: Vec<Value> = message
                            .data
                            .get("chat_history")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(|item| {
                                let data = item.as_object()?;
                                let text = data.get("text")?.as_str()?;
                                Some(json!({
                                    "nick": data.get("nick").and_then(Value::as_str).unwrap_or("?"),
                                    "text": text,
                                    "color": user_color(protocol::int(data.get("id")).unwrap_or(-1)),
                                    "time": protocol::int(data.get("time")),
                                }))
                            })
                            .collect();
                        let name = if path.is_empty() { host } else { format!("{host}/{path}") };
                        self.events.push(json!({"type": "connected", "name": name, "chat_history": history}));
                        let queued: Vec<Message> = std::mem::take(&mut self.server.as_mut().unwrap().queued);
                        for m in queued {
                            self.server_message(m);
                        }
                    }
                    Err(e) => {
                        self.server = None;
                        self.events.push(json!({"type": "failed", "reason": e}));
                    }
                }
            }
            Some(Action::Refused) => {
                self.server = None;
                self.events.push(json!({"type": "refused"}));
            }
            _ => {
                if let Some(s) = self.server.as_mut() {
                    s.queued.push(message);
                }
            }
        }
    }

    /// The WebSocket closed. The drawing stays, as an unsaved local copy.
    pub fn server_closed(&mut self, reason: Option<&str>) {
        let Some(server) = self.server.take() else { return };
        self.users.clear();
        if server.ready {
            self.dirty = true;
            self.undo.clear();
            self.redo.clear();
            self.events.push(json!({"type": "disconnected", "reason": reason}));
        } else {
            let reason = reason.map(str::to_string).unwrap_or_else(|| {
                "The server closed the connection. If it uses a path, type it after a slash in the address (host/path).".into()
            });
            self.events.push(json!({"type": "failed", "reason": reason}));
        }
    }

    /// Leave the server on purpose (Work Offline / closing the drawing).
    pub fn disconnect(&mut self) {
        if self.server.take().map_or(false, |s| s.ready) {
            self.dirty = true;
            self.undo.clear();
            self.redo.clear();
        }
        self.users.clear();
    }

    pub fn send_chat(&mut self, text: &str, nick: &str, group: &str) {
        let Some(server) = self.server.as_mut().filter(|s| s.ready) else { return };
        // Moebius sends the nick and group with every message, so a changed Settings author shows up here.
        server.nick = nick.to_string();
        server.group = group.to_string();
        let color = user_color(server.id.unwrap_or(-1));
        self.send(Action::Chat, json!({"nick": nick, "group": group, "text": text}));
        self.events.push(json!({"type": "chat", "nick": nick, "text": text, "color": color, "time": null}));
    }

    fn sender_name(&self, m: &Message) -> String {
        m.int("id").and_then(|id| self.users.get(&id).map(|u| u.nick.clone())).unwrap_or_else(|| "Someone".into())
    }

    /// Changes made by other people. They go straight into the drawing, without undo.
    fn server_message(&mut self, m: Message) {
        let own_id = self.server.as_ref().and_then(|s| s.id);
        match m.action() {
            Some(Action::Draw) => {
                let (Some(x), Some(y), Some(cell)) = (m.int("x"), m.int("y"), protocol::cell_from(m.data.get("block"))) else { return };
                if self.doc.contains(x, y) {
                    self.doc.set(x as usize, y as usize, cell);
                }
            }
            Some(Action::SetCanvasSize) => {
                let (Some(columns), Some(rows)) = (m.int("columns"), m.int("rows")) else { return };
                if !(1..=10_000).contains(&columns) || !(1..=100_000).contains(&rows) {
                    return;
                }
                let mut doc = self.doc.clone();
                doc.resize(columns as usize, rows as usize);
                // Undo steps point at cells by position, which no longer match (Moebius clears them too).
                self.undo.clear();
                self.redo.clear();
                self.show_document(doc, None);
                let who = self.sender_name(&m);
                self.notice(format!("{who} changed the canvas size to {columns}\u{00D7}{rows}."));
            }
            Some(Action::ChangeFont) => {
                let name = m.str("font_name").map(str::to_string);
                let font = protocol::font_named(name.as_deref());
                let mut doc = self.doc.clone();
                doc.font = font.clone();
                self.show_document(doc, None);
                let who = self.sender_name(&m);
                match name.filter(|n| !n.is_empty() && n != "Default" && FontLibrary::font(n).is_none()) {
                    Some(n) => self.notice(format!("{who} changed the font to {n}, which AmMoebius doesn't have; showing {}.", font.name)),
                    None => self.notice(format!("{who} changed the font to {}.", font.name)),
                }
            }
            Some(Action::IceColors) => {
                let Some(value) = m.bool("value") else { return };
                self.doc.ice_colors = value;
                let who = self.sender_name(&m);
                self.notice(format!("{who} turned ice colours {}.", if value { "on" } else { "off" }));
            }
            Some(Action::Sauce) => {
                let text = |k: &str| m.str(k).unwrap_or("").to_string();
                self.doc.sauce = SauceInfo { title: text("title"), author: text("author"), group: text("group"), comments: text("comments") };
                let who = self.sender_name(&m);
                self.notice(format!("{who} changed the SAUCE info."));
            }
            Some(Action::Join) => {
                let Some(id) = m.int("id") else { return };
                if Some(id) == own_id {
                    return;
                }
                let Some(user) = remote_user(&m.data) else { return }; // web viewers have no nick
                self.notice(format!("{} has joined.", user.nick));
                self.users.insert(id, user);
            }
            Some(Action::Leave) => {
                let Some(id) = m.int("id") else { return };
                if let Some(user) = self.users.remove(&id) {
                    self.notice(format!("{} has left.", user.nick));
                }
            }
            Some(Action::Status) => {
                let (Some(id), Some(status)) = (m.int("id"), m.int("status")) else { return };
                if let Some(u) = self.users.get_mut(&id) {
                    u.status = status;
                }
            }
            Some(Action::Cursor | Action::Selection | Action::Operation) => {
                let (Some(id), Some(x), Some(y)) = (m.int("id"), m.int("x"), m.int("y")) else { return };
                let (columns, rows) = (self.doc.columns as i64, self.doc.rows as i64);
                if let Some(u) = self.users.get_mut(&id) {
                    u.cursor = Some((x.clamp(0, columns - 1) as usize, y.clamp(0, rows - 1) as usize));
                }
            }
            Some(Action::HideCursor) => {
                let Some(id) = m.int("id") else { return };
                if let Some(u) = self.users.get_mut(&id) {
                    u.cursor = None;
                }
            }
            Some(Action::Chat) => {
                let Some(text) = m.str("text") else { return };
                let id = m.int("id").unwrap_or(-1);
                let nick = m
                    .str("nick")
                    .map(str::to_string)
                    .or_else(|| self.users.get(&id).map(|u| u.nick.clone()))
                    .unwrap_or_else(|| "?".into());
                self.events.push(json!({"type": "chat", "nick": nick, "text": text, "color": user_color(id), "time": null}));
            }
            _ => {}
        }
    }
}

fn remote_user(data: &Map<String, Value>) -> Option<RemoteUser> {
    let nick = data.get("nick")?.as_str()?.to_string();
    Some(RemoteUser { nick, status: protocol::int(data.get("status")).unwrap_or(0), cursor: None })
}

/// The format a file name's extension says (like Moebius: .xb XBin, .bin BIN, anything else ANSI).
pub fn format_for_name(name: &str) -> FileFormat {
    FileFormat::from_path(std::path::Path::new(name))
}
