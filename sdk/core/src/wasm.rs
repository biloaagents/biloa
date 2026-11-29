//! JavaScript bindings. Values are 0x-prefixed hex strings.

use wasm_bindgen::prelude::*;

fn bytes<const L: usize>(name: &str, s: &str) -> Result<[u8; L], JsError> {
    let raw = s
        .strip_prefix("0x")
        .ok_or_else(|| JsError::new(&format!("{name}: missing 0x")))?;
    let mut out = [0u8; L];
    hex::decode_to_slice(raw, &mut out)
        .map_err(|_| JsError::new(&format!("{name}: expected {L} bytes of hex")))?;
    Ok(out)
}

fn to_hex(b: &[u8]) -> String {
    format!("0x{}", hex::encode(b))
}

fn err(e: crate::Error) -> JsError {
    JsError::new(&e.to_string())
}

#[wasm_bindgen(js_name = newSecret)]
pub fn new_secret() -> String {
    to_hex(&crate::new_secret())
}

#[wasm_bindgen(js_name = pointOf)]
pub fn point_of(secret: &str) -> Result<String, JsError> {
    crate::point_of(bytes("secret", secret)?)
        .map(|p| to_hex(&p))
        .map_err(err)
}

#[wasm_bindgen(js_name = addressOf)]
pub fn address_of(point: &str) -> Result<String, JsError> {
    crate::address_of(bytes("point", point)?)
        .map(|a| to_hex(&a))
        .map_err(err)
}

#[wasm_bindgen]
pub fn presign(key: &str, point: &str, digest: &str) -> Result<String, JsError> {
    crate::presign(
        bytes("key", key)?,
        bytes("point", point)?,
        bytes("digest", digest)?,
    )
    .map(|p| to_hex(&p))
    .map_err(err)
}

#[wasm_bindgen]
pub fn verify(signer: &str, point: &str, digest: &str, presig: &str) -> Result<bool, JsError> {
    Ok(crate::verify(
        bytes("signer", signer)?,
        bytes("point", point)?,
        bytes("digest", digest)?,
        bytes("presig", presig)?,
    ))
}

/// Returns { r, s, v } with r and s as 32-byte hex.
#[wasm_bindgen]
pub fn complete(
    presig: &str,
    secret: &str,
    digest: &str,
    signer_address: &str,
) -> Result<JsValue, JsError> {
    let sig = crate::complete(
        bytes("presig", presig)?,
        bytes("secret", secret)?,
        bytes("digest", digest)?,
        bytes("signerAddress", signer_address)?,
    )
    .map_err(err)?;
    let out = js_sys_object(&[
        ("r", to_hex(&sig.r).into()),
        ("s", to_hex(&sig.s).into()),
        ("v", sig.v.into()),
    ])?;
    Ok(out)
}

fn js_sys_object(fields: &[(&str, JsValue)]) -> Result<JsValue, JsError> {
    let obj = js_sys::Object::new();
    for (k, v) in fields {
        js_sys::Reflect::set(&obj, &JsValue::from_str(k), v).map_err(|_| JsError::new("object"))?;
    }
    Ok(obj.into())
}
