//! AmMoebius for the web: the editor as WebAssembly, with a small C-style interface (no wasm-bindgen, so the
//! page needs nothing but the .wasm file).
//!
//! - `command(ptr, len)` takes a JSON command ({"cmd": "...", ...}) and returns the length of the JSON answer,
//!   which the page reads at `json_ptr()`. Every answer has "send" (messages for the WebSocket) and "events".
//! - Files go in as bytes: the page copies them into memory from `alloc(len)` and passes "ptr" and "len".
//!   Files come out at `bytes_ptr()` / `bytes_len()`.
//! - `render(x0, y0, columns, rows, amiga)` draws part of the drawing as RGBA pixels at `pixels_ptr()`,
//!   one pixel per font pixel.

pub mod editor;
pub mod keys;

use editor::{format_for_name, Editor, STATUS_NAMES};
use serde_json::{json, Value};
use std::cell::RefCell;
use textmode::{amiga_text, style, CellBlock, FileFormat, FontLibrary, Rgb, SauceInfo, TextDocument, WORKBENCH_BLUE};

struct State {
    editor: Editor,
    json_out: Vec<u8>,
    bytes_out: Vec<u8>,
    pixels: Vec<u8>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State {
        editor: Editor::new(TextDocument::new(80, 25)),
        json_out: Vec::new(),
        bytes_out: Vec::new(),
        pixels: Vec::new(),
    });
}

// MARK: - Memory for the page

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `ptr` and `len` must come from one `alloc` call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

#[unsafe(no_mangle)]
pub extern "C" fn json_ptr() -> *const u8 {
    STATE.with(|s| s.borrow().json_out.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn bytes_ptr() -> *const u8 {
    STATE.with(|s| s.borrow().bytes_out.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn bytes_len() -> usize {
    STATE.with(|s| s.borrow().bytes_out.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn pixels_ptr() -> *const u8 {
    STATE.with(|s| s.borrow().pixels.as_ptr())
}

/// # Safety
/// `ptr`/`len` must point at `len` readable bytes of UTF-8 JSON.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn command(ptr: *const u8, len: usize) -> usize {
    let input = std::slice::from_raw_parts(ptr, len);
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        let answer = match serde_json::from_slice::<Value>(input) {
            Ok(cmd) => run(&mut s, &cmd),
            Err(e) => json!({"error": format!("Bad command: {e}")}),
        };
        let mut answer = answer;
        if let Some(obj) = answer.as_object_mut() {
            obj.insert("send".into(), json!(std::mem::take(&mut s.editor.outbox)));
            obj.insert("events".into(), json!(std::mem::take(&mut s.editor.events)));
        }
        s.json_out = answer.to_string().into_bytes();
        s.json_out.len()
    })
}

/// Draws columns × rows cells starting at (x0, y0) as RGBA; cells outside the drawing are black.
/// In Amiga Mode everything is black text on Workbench blue.
#[unsafe(no_mangle)]
pub extern "C" fn render(x0: i32, y0: i32, columns: u32, rows: u32, amiga: u32) -> *const u8 {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        let (columns, rows) = (columns as usize, rows as usize);
        let image = if amiga != 0 {
            textmode::render_workbench(&s.editor.doc, WORKBENCH_BLUE, Rgb::BLACK, x0 as i64, y0 as i64, columns, rows)
        } else {
            textmode::render(&s.editor.doc, x0 as i64, y0 as i64, columns, rows)
        };
        let mut rgba = Vec::with_capacity(image.width * image.height * 4);
        for p in image.pixels.chunks_exact(3) {
            rgba.extend_from_slice(&[p[0], p[1], p[2], 255]);
        }
        s.pixels = rgba;
        s.pixels.as_ptr()
    })
}

// MARK: - Commands

fn text(cmd: &Value, key: &str) -> String {
    cmd.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

fn int(cmd: &Value, key: &str) -> i64 {
    cmd.get(key).and_then(Value::as_i64).unwrap_or(0)
}

fn flag(cmd: &Value, key: &str) -> bool {
    cmd.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// The bytes the page put in memory for this command.
fn input_bytes(cmd: &Value) -> &'static [u8] {
    let (ptr, len) = (int(cmd, "ptr") as usize, int(cmd, "len") as usize);
    if ptr == 0 || len == 0 {
        return &[];
    }
    // SAFETY: the page allocated and filled these bytes with `alloc` for this call.
    unsafe { std::slice::from_raw_parts(ptr as *const u8, len) }
}

fn sauce_json(s: &SauceInfo) -> Value {
    json!({"title": s.title, "author": s.author, "group": s.group, "comments": s.comments})
}

fn run(s: &mut State, cmd: &Value) -> Value {
    let ed = &mut s.editor;
    let name = cmd.get("cmd").and_then(Value::as_str).unwrap_or("");
    match name {
        "state" => return state(ed),
        "fonts" => {
            let fonts: Vec<Value> = FontLibrary::entries().iter().map(|e| json!({"name": e.name, "group": e.group})).collect();
            return json!({"fonts": fonts});
        }
        "new" => {
            let mut doc = TextDocument::new(int(cmd, "columns").clamp(1, 2000) as usize, int(cmd, "rows").clamp(1, 10000) as usize);
            doc.sauce.author = text(cmd, "author");
            doc.sauce.group = text(cmd, "group");
            ed.replace_all(doc);
        }
        "open" => {
            let file = text(cmd, "name");
            match format_for_name(&file).read_bytes(input_bytes(cmd)) {
                Ok(doc) => ed.replace_all(doc),
                Err(e) => return json!({"error": e.to_string()}),
            }
        }
        "import" => {
            let file = text(cmd, "name");
            match format_for_name(&file).read_bytes(input_bytes(cmd)) {
                Ok(doc) => {
                    let cut = ed.import_block(doc.trimmed_block());
                    return json!({"cut_columns": cut, "columns": ed.doc.columns});
                }
                Err(e) => return json!({"error": e.to_string()}),
            }
        }
        "save" => {
            let format = match text(cmd, "format").as_str() {
                "xb" => FileFormat::XBin,
                "bin" => FileFormat::Bin,
                _ => FileFormat::Ansi,
            };
            if format == FileFormat::Ansi {
                if let Some(amiga) = cmd.get("amiga").and_then(Value::as_bool) {
                    ed.doc.amiga_ansi = amiga;
                }
            }
            match format.encode(&ed.doc, flag(cmd, "include_sauce"), &text(cmd, "date")) {
                Ok(bytes) => s.bytes_out = bytes,
                Err(e) => return json!({"error": e.to_string()}),
            }
            return json!({"len": s.bytes_out.len()});
        }
        "amiga_text" => {
            let result = amiga_text(&ed.doc);
            s.bytes_out = result.bytes;
            return json!({"len": s.bytes_out.len(), "unprintable": result.unprintable_codes});
        }
        "mark_saved" => ed.dirty = false,
        "key" => {
            let handled = ed.key(&text(cmd, "key"), flag(cmd, "shift"), flag(cmd, "ctrl"), int(cmd, "page"));
            return json!({"handled": handled});
        }
        "amiga_key" => return json!({"handled": ed.amiga_key(&text(cmd, "code"), flag(cmd, "shift"))}),
        "type" => ed.type_text(&text(cmd, "text")),
        "mouse_down" => ed.begin_selection(int(cmd, "x"), int(cmd, "y"), flag(cmd, "shift")),
        "mouse_drag" => ed.drag_selection(int(cmd, "x"), int(cmd, "y")),
        "undo" => ed.undo(),
        "redo" => ed.redo(),
        "select_all" => ed.select_all(),
        "clear_selection" => ed.clear_selection(),
        "copy" | "cut" => {
            let copied = if name == "cut" { ed.cut() } else { ed.copy() };
            return match copied {
                Some((block, text)) => json!({"text": text, "block": String::from_utf8_lossy(&block.encoded())}),
                None => json!({}),
            };
        }
        "paste" => {
            let block = cmd.get("block").and_then(Value::as_str).and_then(|b| CellBlock::decode(b.as_bytes()));
            match block {
                Some(block) => ed.paste_block(&block),
                None => ed.paste_text(&text(cmd, "text")),
            }
        }
        "delete" => ed.delete_selection(),
        "insert_row" => ed.insert_row(),
        "delete_row" => ed.delete_row(),
        "center" => ed.center(),
        "insert_mode" => ed.insert_mode = flag(cmd, "on"),
        "typing_style" => ed.typing_style = int(cmd, "style") as u8,
        "style_on_selection" => ed.set_style_on_selection(int(cmd, "bit") as u8, flag(cmd, "on")),
        "colors" => {
            ed.fg = int(cmd, "fg").clamp(0, 15) as u32;
            ed.bg = int(cmd, "bg").clamp(0, 15) as u32;
        }
        "font" => ed.set_font(&text(cmd, "name")),
        "ice_colors" => ed.toggle_ice_colors(),
        "resize" => ed.resize_canvas(int(cmd, "columns").clamp(1, 2000) as usize, int(cmd, "rows").clamp(1, 10000) as usize),
        "sauce" => return sauce_json(&ed.doc.sauce),
        "set_sauce" => ed.set_sauce(SauceInfo {
            title: text(cmd, "title"),
            author: text(cmd, "author"),
            group: text(cmd, "group"),
            comments: text(cmd, "comments"),
        }),
        "identity" => {
            // A blank new drawing gets the author and group from Settings without becoming unsaved.
            ed.doc.sauce.author = text(cmd, "author");
            ed.doc.sauce.group = text(cmd, "group");
        }
        "connect" => ed.connect(&text(cmd, "host"), &text(cmd, "path"), &text(cmd, "password"), &text(cmd, "nick"), &text(cmd, "group")),
        "server_open" => ed.server_open(),
        "server_text" => ed.server_text(&text(cmd, "text")),
        "server_closed" => ed.server_closed(cmd.get("reason").and_then(Value::as_str)),
        "disconnect" => ed.disconnect(),
        "chat" => ed.send_chat(&text(cmd, "text"), &text(cmd, "nick"), &text(cmd, "group")),
        "status" => ed.set_status(int(cmd, "status")),
        "" => return json!({"error": "No command."}),
        other => return json!({"error": format!("Unknown command {other}.")}),
    }
    json!({})
}

/// Everything the page shows: size, cursor, selection, colours, modes, users...
fn state(ed: &Editor) -> Value {
    let d = &ed.doc;
    let users: Vec<Value> = ed
        .users
        .iter()
        .map(|(&id, u)| {
            json!({
                "id": id,
                "nick": u.nick,
                "status": STATUS_NAMES.get(u.status as usize).copied().unwrap_or("active"),
                "cursor": u.cursor.map(|(x, y)| json!([x, y])),
                "color": editor::user_color(id),
            })
        })
        .collect();
    let server = ed.server.as_ref().map(|s| {
        json!({"ready": s.ready, "nick": s.nick, "host": s.host, "path": s.path, "color": editor::user_color(s.id.unwrap_or(-1))})
    });
    let palette: Vec<String> = d.palette.iter().take(16).map(|c| format!("#{:02x}{:02x}{:02x}", c.r, c.g, c.b)).collect();
    json!({
        "columns": d.columns,
        "rows": d.rows,
        "font": d.font.name,
        "font_width": textmode::BitmapFont::WIDTH,
        "font_height": d.font.height,
        "ice_colors": d.ice_colors,
        "amiga_ansi": d.amiga_ansi,
        "has_styles": d.cells.iter().any(|c| c.style != 0),
        "palette": palette,
        "cursor": [ed.cursor.0, ed.cursor.1],
        "selection": ed.selection.map(|r| json!([r.x, r.y, r.width, r.height])),
        "fg": ed.fg,
        "bg": ed.bg,
        "dirty": ed.dirty,
        "can_undo": ed.can_undo(),
        "can_redo": ed.can_redo(),
        "insert_mode": ed.insert_mode,
        "typing_style": ed.typing_style,
        "pending_accent": ed.pending_accent.map(|a| a.spacing().to_string()),
        "connected": ed.is_connected(),
        "server": server,
        "users": users,
        "styles": {"bold": style::BOLD, "italic": style::ITALIC, "underline": style::UNDERLINE},
    })
}
