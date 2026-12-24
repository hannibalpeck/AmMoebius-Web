//! Amiga keyboard: the right ⌘ key (Mac) or right Alt / AltGr (other systems) is the Amiga's Alt key.
//!
//! Right Alt + key types the character from the Amiga USA keymap's Alt layer (A æ, S ß, O ø, 1 ¹, L £...;
//! with Shift: Æ § Ø...). Right Alt with F G H J K are the Amiga dead keys ´ ` ^ ~ ¨: press one, then a letter,
//! for é è ê ñ ü and so on. Keys are taken by position (US layout, like an Amiga keyboard), whatever keyboard
//! layout the desktop uses. Left Alt and Ctrl keep their normal jobs.
//!
//! The table is the Mac version's, which was checked against the "usa" keymap in Kickstart 3.1 (40.068):
//! every key in all four layers and every dead-key combination. Here it's keyed by the browser's physical key
//! code (KeyboardEvent.code: "KeyA", "Digit1"...), which doesn't depend on the keyboard layout.

use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeadKey {
    Acute,
    Grave,
    Circumflex,
    Tilde,
    Diaeresis,
}

impl DeadKey {
    fn combining(self) -> char {
        match self {
            DeadKey::Acute => '\u{0301}',
            DeadKey::Grave => '\u{0300}',
            DeadKey::Circumflex => '\u{0302}',
            DeadKey::Tilde => '\u{0303}',
            DeadKey::Diaeresis => '\u{0308}',
        }
    }

    /// What the dead key gives on its own (followed by Space).
    pub fn spacing(self) -> char {
        match self {
            DeadKey::Acute => '\u{B4}',
            DeadKey::Grave => '`',
            DeadKey::Circumflex => '^',
            DeadKey::Tilde => '~',
            DeadKey::Diaeresis => '\u{A8}',
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AltOutput {
    Char(char),
    Dead(DeadKey),
}

#[derive(Clone, Copy, Debug)]
pub struct KeyEntry {
    pub normal: char,
    pub shifted: char,
    pub alt: Option<AltOutput>,
    pub shift_alt: Option<AltOutput>,
}

const fn e(normal: char, shifted: char) -> KeyEntry {
    KeyEntry { normal, shifted, alt: None, shift_alt: None }
}
const fn c(normal: char, shifted: char, alt: char, shift_alt: char) -> KeyEntry {
    KeyEntry { normal, shifted, alt: Some(AltOutput::Char(alt)), shift_alt: Some(AltOutput::Char(shift_alt)) }
}
const fn d(normal: char, shifted: char, dead: DeadKey) -> KeyEntry {
    KeyEntry { normal, shifted, alt: Some(AltOutput::Dead(dead)), shift_alt: Some(AltOutput::Dead(dead)) }
}

/// The right Alt / AltGr key.
pub const RIGHT_ALT_KEYCODE: u32 = 108;

/// Amiga USA keymap by key position (KeyboardEvent.code).
pub fn entry(code: &str) -> Option<KeyEntry> {
    Some(match code {
        "Backquote" => e('`', '~'),
        "Digit1" => c('1', '!', '\u{B9}', '!'),
        "Digit2" => c('2', '@', '\u{B2}', '@'),
        "Digit3" => c('3', '#', '\u{B3}', '#'),
        "Digit4" => c('4', '$', '\u{A2}', '$'),
        "Digit5" => c('5', '%', '\u{BC}', '%'),
        "Digit6" => c('6', '^', '\u{BD}', '^'),
        "Digit7" => c('7', '&', '\u{BE}', '&'),
        "Digit8" => c('8', '*', '\u{B7}', '*'),
        "Digit9" => c('9', '(', '\u{AB}', '('),
        "Digit0" => c('0', ')', '\u{BB}', ')'),
        "Minus" => e('-', '_'),
        "Equal" => e('=', '+'),
        "Backslash" => e('\\', '|'),
        "KeyQ" => c('q', 'Q', '\u{E5}', '\u{C5}'),
        "KeyW" => c('w', 'W', '\u{B0}', '\u{B0}'),
        "KeyE" => c('e', 'E', '\u{A9}', '\u{A9}'),
        "KeyR" => c('r', 'R', '\u{AE}', '\u{AE}'),
        "KeyT" => c('t', 'T', '\u{FE}', '\u{DE}'),
        "KeyY" => c('y', 'Y', '\u{A4}', '\u{A5}'),
        "KeyU" => c('u', 'U', '\u{B5}', '\u{B5}'),
        "KeyI" => c('i', 'I', '\u{A1}', '\u{A6}'),
        "KeyO" => c('o', 'O', '\u{F8}', '\u{D8}'),
        "KeyP" => c('p', 'P', '\u{B6}', '\u{B6}'),
        "BracketLeft" => e('[', '{'),
        "BracketRight" => e(']', '}'),
        "KeyA" => c('a', 'A', '\u{E6}', '\u{C6}'),
        "KeyS" => c('s', 'S', '\u{DF}', '\u{A7}'),
        "KeyD" => c('d', 'D', '\u{F0}', '\u{D0}'),
        "KeyF" => d('f', 'F', DeadKey::Acute),
        "KeyG" => d('g', 'G', DeadKey::Grave),
        "KeyH" => d('h', 'H', DeadKey::Circumflex),
        "KeyJ" => d('j', 'J', DeadKey::Tilde),
        "KeyK" => d('k', 'K', DeadKey::Diaeresis),
        "KeyL" => c('l', 'L', '\u{A3}', '\u{A3}'),
        "Semicolon" => e(';', ':'),
        "Quote" => e('\'', '"'),
        "KeyZ" => c('z', 'Z', '\u{B1}', '\u{AC}'),
        "KeyX" => c('x', 'X', '\u{D7}', '\u{F7}'),
        "KeyC" => c('c', 'C', '\u{E7}', '\u{C7}'),
        "KeyV" => c('v', 'V', '\u{AA}', '\u{AA}'),
        "KeyB" => c('b', 'B', '\u{BA}', '\u{BA}'),
        "KeyN" => c('n', 'N', '\u{AD}', '\u{AF}'),
        "KeyM" => c('m', 'M', '\u{B8}', '\u{BF}'),
        "Comma" => e(',', '<'),
        "Period" => e('.', '>'),
        "Slash" => e('/', '?'),
        "Space" => c(' ', ' ', '\u{A0}', '\u{A0}'),
        // The extra key left of Z on ISO (European) keyboards: the Amiga's extra key.
        "IntlBackslash" => c('<', '>', '\u{AB}', '\u{BB}'),
        _ => return None,
    })
}

/// Apply an accent to a character, if the result exists in the Amiga character set (ISO-8859-1).
pub fn compose(accent: DeadKey, base: char) -> Option<char> {
    if base == ' ' {
        return Some(accent.spacing());
    }
    let pair: String = [base, accent.combining()].iter().collect();
    let mut composed = pair.nfc();
    let ch = composed.next()?;
    (composed.next().is_none() && (ch as u32) <= 0xFF).then_some(ch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layers() {
        let a = entry("KeyA").unwrap();
        assert_eq!(a.alt, Some(AltOutput::Char('æ')));
        assert_eq!(a.shift_alt, Some(AltOutput::Char('Æ')));
        assert_eq!(entry("KeyF").unwrap().alt, Some(AltOutput::Dead(DeadKey::Acute)));
    }

    #[test]
    fn dead_keys() {
        assert_eq!(compose(DeadKey::Acute, 'e'), Some('é'));
        assert_eq!(compose(DeadKey::Tilde, 'n'), Some('ñ'));
        assert_eq!(compose(DeadKey::Diaeresis, 'U'), Some('Ü'));
        assert_eq!(compose(DeadKey::Circumflex, ' '), Some('^'));
        assert_eq!(compose(DeadKey::Tilde, 'x'), None);
    }
}
