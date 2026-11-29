//! ECDSA adaptor signatures for Biloa swaps, built on ecdsa_fun.
//!
//! The signer pre-signs a HyperCore action digest under a point T = t*G. Whoever learns t
//! (revealed on Elysium by BiloaLock.claim) completes it into an ordinary signature that
//! HyperCore accepts. Pre-signatures carry a DLEQ proof, so they can be checked before locking.

use ecdsa_fun::Signature;
use ecdsa_fun::adaptor::{Adaptor, EncryptedSignature, HashTranscript};
use ecdsa_fun::fun::{G, Point, Scalar, g, hex, nonce};
use k256::ecdsa::{RecoveryId, Signature as KSignature, VerifyingKey};
use rand_chacha::ChaCha20Rng;
use rand_core::OsRng;
use sha2::Sha256;
use sha3::{Digest, Keccak256};
use std::str::FromStr;

#[cfg(feature = "wasm")]
mod wasm;

type NonceGen = nonce::Synthetic<Sha256, nonce::GlobalRng<OsRng>>;
type Transcript = HashTranscript<Sha256, ChaCha20Rng>;

pub const PRESIG_LEN: usize = 162;

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    BadScalar,
    BadPoint,
    BadPresig,
    NoRecovery,
}

impl core::fmt::Display for Error {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(match self {
            Error::BadScalar => "scalar must be in 1..n-1",
            Error::BadPoint => "not a compressed secp256k1 point",
            Error::BadPresig => "malformed pre-signature",
            Error::NoRecovery => "completed signature does not recover to the signer",
        })
    }
}

impl std::error::Error for Error {}

/// An ordinary signature: low-s, v = 27 or 28.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sig {
    pub r: [u8; 32],
    pub s: [u8; 32],
    pub v: u8,
}

fn adaptor() -> Adaptor<Transcript, NonceGen> {
    Adaptor::default()
}

fn scalar(bytes: [u8; 32]) -> Result<Scalar, Error> {
    Scalar::from_bytes(bytes).ok_or(Error::BadScalar)
}

fn point(bytes: [u8; 33]) -> Result<Point, Error> {
    Point::from_bytes(bytes).ok_or(Error::BadPoint)
}

// ecdsa_fun exposes encrypted signatures only through their hex form.
fn presig_from(bytes: [u8; PRESIG_LEN]) -> Option<EncryptedSignature> {
    EncryptedSignature::from_str(&hex::encode(&bytes)).ok()
}

fn presig_bytes(es: &EncryptedSignature) -> [u8; PRESIG_LEN] {
    hex::decode_array(&es.to_string()).expect("ecdsa_fun prints 162 bytes of hex")
}

/// A fresh random secret t (use once per swap).
pub fn new_secret() -> [u8; 32] {
    Scalar::random(&mut OsRng).to_bytes()
}

/// Compressed point of a secret or private key.
pub fn point_of(secret: [u8; 32]) -> Result<[u8; 33], Error> {
    let x = scalar(secret)?;
    Ok(g!(x * G).normalize().to_bytes())
}

/// Ethereum address of a point; BiloaLock stores T this way.
pub fn address_of(point_bytes: [u8; 33]) -> Result<[u8; 20], Error> {
    let p = point(point_bytes)?;
    let hash = Keccak256::digest(&p.to_bytes_uncompressed()[1..]);
    let mut out = [0u8; 20];
    out.copy_from_slice(&hash[12..]);
    Ok(out)
}

/// Pre-signs `digest` with `key`, encrypted under point T.
pub fn presign(
    key: [u8; 32],
    t_point: [u8; 33],
    digest: [u8; 32],
) -> Result<[u8; PRESIG_LEN], Error> {
    let x = scalar(key)?;
    let y = point(t_point)?;
    Ok(presig_bytes(&adaptor().encrypted_sign(&x, &y, &digest)))
}

/// True if completing `presig` with the secret of T gives a valid signature by `signer` over `digest`.
pub fn verify(
    signer: [u8; 33],
    t_point: [u8; 33],
    digest: [u8; 32],
    presig: [u8; PRESIG_LEN],
) -> bool {
    let (Ok(x), Ok(y), Some(es)) = (point(signer), point(t_point), presig_from(presig)) else {
        return false;
    };
    adaptor().verify_encrypted_signature(&x, &y, &digest, &es)
}

/// Completes `presig` with secret t. Returns a low-s signature whose v recovers to `signer_address`.
pub fn complete(
    presig: [u8; PRESIG_LEN],
    secret: [u8; 32],
    digest: [u8; 32],
    signer_address: [u8; 20],
) -> Result<Sig, Error> {
    let t = scalar(secret)?;
    let es = presig_from(presig).ok_or(Error::BadPresig)?;
    let Signature { R_x, s } = adaptor().decrypt_signature(&t, es);
    let (r, s) = (R_x.to_bytes(), s.to_bytes());
    let sig = KSignature::from_scalars(r, s).map_err(|_| Error::NoRecovery)?;
    for id in 0..2u8 {
        let rec = RecoveryId::from_byte(id).expect("0 and 1 are valid");
        if let Ok(key) = VerifyingKey::recover_from_prehash(&digest, &sig, rec) {
            let uncompressed = key.to_encoded_point(false);
            let hash = Keccak256::digest(&uncompressed.as_bytes()[1..]);
            if hash[12..] == signer_address {
                return Ok(Sig { r, s, v: 27 + id });
            }
        }
    }
    Err(Error::NoRecovery)
}

#[cfg(test)]
mod tests {
    use super::*;

    const N: [u8; 32] = [
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
        0xfe, 0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36,
        0x41, 0x41,
    ];

    fn key_address(key: [u8; 32]) -> [u8; 20] {
        address_of(point_of(key).unwrap()).unwrap()
    }

    #[test]
    fn roundtrip() {
        let mut seen = [false; 2];
        for i in 0..200u32 {
            let key = new_secret();
            let t = new_secret();
            let tp = point_of(t).unwrap();
            let digest: [u8; 32] = Keccak256::digest(i.to_be_bytes()).into();
            let pre = presign(key, tp, digest).unwrap();
            assert!(verify(point_of(key).unwrap(), tp, digest, pre));
            let sig = complete(pre, t, digest, key_address(key)).unwrap();
            assert!(sig.v == 27 || sig.v == 28);
            seen[(sig.v - 27) as usize] = true;
            // low-s
            let k = KSignature::from_scalars(sig.r, sig.s).unwrap();
            assert!(k.normalize_s().is_none());
        }
        assert_eq!(seen, [true, true]); // both recovery ids were exercised
    }

    #[test]
    fn verify_rejects_wrong_inputs() {
        let key = new_secret();
        let t = new_secret();
        let tp = point_of(t).unwrap();
        let digest = [7u8; 32];
        let pre = presign(key, tp, digest).unwrap();
        let other = point_of(new_secret()).unwrap();
        assert!(!verify(other, tp, digest, pre)); // other signer
        assert!(!verify(point_of(key).unwrap(), other, digest, pre)); // other point
        assert!(!verify(point_of(key).unwrap(), tp, [8u8; 32], pre)); // other digest
        for byte in [0usize, 40, 70, 100, 161] {
            let mut bad = pre;
            bad[byte] ^= 1;
            assert!(!verify(point_of(key).unwrap(), tp, digest, bad));
        }
    }

    #[test]
    fn complete_needs_the_right_secret_and_signer() {
        let key = new_secret();
        let t = new_secret();
        let tp = point_of(t).unwrap();
        let digest = [9u8; 32];
        let pre = presign(key, tp, digest).unwrap();
        assert_eq!(
            complete(pre, new_secret(), digest, key_address(key)),
            Err(Error::NoRecovery)
        );
        assert_eq!(
            complete(pre, t, digest, key_address(new_secret())),
            Err(Error::NoRecovery)
        );
        assert_eq!(
            complete(pre, t, [1u8; 32], key_address(key)),
            Err(Error::NoRecovery)
        );
    }

    #[test]
    fn rejects_bad_scalars_and_points() {
        assert_eq!(point_of([0u8; 32]), Err(Error::BadScalar));
        assert_eq!(point_of(N), Err(Error::BadScalar));
        assert_eq!(address_of([4u8; 33]), Err(Error::BadPoint));
        let mut off_curve = [0u8; 33];
        off_curve[0] = 2;
        off_curve[32] = 5; // x = 5 has no point on secp256k1
        assert_eq!(address_of(off_curve), Err(Error::BadPoint));
        assert_eq!(
            presign([0u8; 32], point_of([1u8; 32]).unwrap(), [0u8; 32]),
            Err(Error::BadScalar)
        );
    }

    #[test]
    fn address_of_known_keys() {
        // Same values the BiloaLock fork tests and the Elysium node check against.
        let mut one = [0u8; 32];
        one[31] = 1;
        assert_eq!(
            hex(&key_address(one)),
            "7e5f4552091a69125d5dfcb7b8c2659029395bdf"
        );
        let mut two = [0u8; 32];
        two[31] = 2;
        assert_eq!(
            hex(&key_address(two)),
            "2b5ad5c4795c026514f8317c7a215e218dccd6cf"
        );
        let mut n1 = N;
        n1[31] -= 1;
        assert_eq!(
            hex(&key_address(n1)),
            "80c0dbf239224071c59dd8970ab9d542e3414ab2"
        );
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }
}
