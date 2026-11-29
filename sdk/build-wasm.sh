#!/usr/bin/env bash
# Builds biloa-core to wasm and writes the Node bindings to sdk/js/wasm.
set -euo pipefail
cd "$(dirname "$0")/core"
if rustup target list --installed | grep -qx wasm32-unknown-unknown; then
  cargo build --locked --release --target wasm32-unknown-unknown --features wasm
else
  # No prebuilt wasm std on this machine: build std from the toolchain's rust-src.
  RUSTC_BOOTSTRAP=1 cargo build --locked --release --target wasm32-unknown-unknown --features wasm -Z build-std=std,panic_abort
fi
rm -rf ../js/wasm
wasm-bindgen --target nodejs --out-dir ../js/wasm --out-name biloa_core target/wasm32-unknown-unknown/release/biloa_core.wasm
printf '{ "type": "commonjs" }\n' > ../js/wasm/package.json
