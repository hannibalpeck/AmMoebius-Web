#!/bin/sh
# Builds the WebAssembly engine and puts it in web/engine-wasm.js (embedded as text, so the page also works
# when index.html is opened straight from disk).
#
# Needs Rust with the WebAssembly target:  rustup target add wasm32-unknown-unknown
set -e
cd "$(dirname "$0")"
if [ -n "$AMMOEBIUS_BUILD_STD" ]; then
    # Without the prebuilt target, from the Rust sources (rust-src) instead.
    RUSTC_BOOTSTRAP=1 cargo build -p engine --release --target wasm32-unknown-unknown -Zbuild-std=std,panic_abort
else
    cargo build -p engine --release --target wasm32-unknown-unknown
fi
WASM=target/wasm32-unknown-unknown/release/engine.wasm
{
    printf '// The AmMoebius engine (WebAssembly), made by build.sh from engine/. Do not edit.\n'
    printf 'window.AMMOEBIUS_WASM = "'
    base64 -w0 "$WASM" 2>/dev/null || base64 -i "$WASM" | tr -d '\n'
    printf '";\n'
} > web/engine-wasm.js
echo "web/engine-wasm.js: $(wc -c < web/engine-wasm.js) bytes (engine $(wc -c < "$WASM") bytes)"
