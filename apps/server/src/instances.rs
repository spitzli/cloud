//! Instance secret keyring and Core-side derivations (ADR 0009).
//!
//! The key is separate from session and mail keys. The API seals; only the
//! worker resolve path and explicit reveal paths open.
use std::{
    collections::BTreeMap,
    fs::File,
    io::Read as _,
    os::unix::fs::MetadataExt as _,
    path::{Path, PathBuf},
};

use anyhow::{Context as _, ensure};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use serde::Deserialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::domain::offering::{Derivation, GeneratedKind, OfferingSpec, render};
use crate::storage::instances::{Sealed, SecretSealer};

#[derive(Clone, Copy)]
pub struct DeleteGrace {
    pub default_seconds: i32,
    pub min_seconds: i32,
    pub max_seconds: i32,
}

/// `instance_secrets: {active: k2, keys: {k1: path, k2: path}}`. Each file
/// holds 32 random raw bytes. Rotation: add a key, switch `active`, keep the
/// old ID readable until its ciphertexts are rewritten.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeyringConfig {
    pub active: String,
    pub keys: BTreeMap<String, PathBuf>,
}

impl KeyringConfig {
    pub fn resolve_paths(&mut self, directory: &Path) {
        for path in self.keys.values_mut() {
            *path = directory.join(&*path);
        }
    }
}

pub struct Keyring {
    active: String,
    keys: BTreeMap<String, LessSafeKey>,
}

fn key_id(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn read_key(path: &Path) -> anyhow::Result<[u8; 32]> {
    let file =
        File::open(path).with_context(|| format!("open instance secret key {}", path.display()))?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file()
            && metadata.uid() == rustix::process::geteuid().as_raw()
            && metadata.mode() & 0o077 == 0,
        "instance secret key must be a private file owned by the service user"
    );
    let mut bytes = Vec::with_capacity(33);
    file.take(33).read_to_end(&mut bytes)?;
    bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("instance secret key must contain exactly 32 raw bytes"))
}

impl Keyring {
    pub fn load(config: &KeyringConfig) -> anyhow::Result<Self> {
        let keys = config
            .keys
            .iter()
            .map(|(id, path)| Ok((id.clone(), read_key(path)?)))
            .collect::<anyhow::Result<Vec<_>>>()?;
        Self::new(&config.active, keys)
    }

    pub fn new(active: &str, keys: Vec<(String, [u8; 32])>) -> anyhow::Result<Self> {
        let mut ring = BTreeMap::new();
        let mut material = Vec::new();
        for (id, key) in keys {
            ensure!(key_id(&id), "invalid instance secret key ID");
            ensure!(!material.contains(&key), "instance secret keys must differ");
            material.push(key);
            let key = UnboundKey::new(&AES_256_GCM, &key)
                .map_err(|_| anyhow::anyhow!("invalid instance secret key"))?;
            ring.insert(id, LessSafeKey::new(key));
        }
        ensure!(
            ring.contains_key(active),
            "the active instance secret key is not configured"
        );
        Ok(Self {
            active: active.to_owned(),
            keys: ring,
        })
    }
}

impl SecretSealer for Keyring {
    fn seal(&self, aad: &str, plaintext: &[u8]) -> anyhow::Result<Sealed> {
        let mut nonce = [0; 12];
        getrandom::fill(&mut nonce).map_err(|_| anyhow::anyhow!("nonce unavailable"))?;
        let mut ciphertext = plaintext.to_vec();
        self.keys[&self.active]
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(aad),
                &mut ciphertext,
            )
            .map_err(|_| anyhow::anyhow!("instance secret encryption failed"))?;
        Ok(Sealed {
            key_id: self.active.clone(),
            nonce: nonce.to_vec(),
            ciphertext,
        })
    }

    fn open(&self, aad: &str, sealed: &Sealed) -> anyhow::Result<Vec<u8>> {
        let key = self
            .keys
            .get(&sealed.key_id)
            .context("instance secret key ID is not configured")?;
        let nonce = Nonce::try_assume_unique_for_key(&sealed.nonce)
            .map_err(|_| anyhow::anyhow!("invalid instance secret nonce"))?;
        let mut buffer = sealed.ciphertext.clone();
        let plaintext = key
            .open_in_place(nonce, Aad::from(aad), &mut buffer)
            .map_err(|_| anyhow::anyhow!("instance secret authentication failed"))?;
        Ok(plaintext.to_vec())
    }

    fn generate(&self, kind: GeneratedKind) -> anyhow::Result<String> {
        const ALPHABET: &[u8; 62] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
        let GeneratedKind::Password(length) = kind;
        let mut out = String::with_capacity(length.into());
        let mut pool = [0u8; 64];
        while out.len() < usize::from(length) {
            getrandom::fill(&mut pool).map_err(|_| anyhow::anyhow!("CSPRNG unavailable"))?;
            // Rejection sampling keeps the 62 symbols uniform.
            for byte in pool.iter().filter(|byte| **byte < 248) {
                if out.len() == usize::from(length) {
                    break;
                }
                out.push(ALPHABET[usize::from(*byte % 62)].into());
            }
        }
        Ok(out)
    }
}

/// bcrypt never truncates: inputs of 72 bytes or more fail instead of being
/// hashed by their first 72 bytes (offering validation caps them at 71).
pub fn derive(value: &str, derivation: Derivation) -> anyhow::Result<String> {
    Ok(match derivation {
        Derivation::Sha256 => hex::encode(Sha256::digest(value)),
        Derivation::Bcrypt(cost) => bcrypt::non_truncating_hash(value, cost)?,
    })
}

/// Deployment environment for one instance generation. Generated values
/// reach it only as their declared delivery; templates see secrets only
/// through a derivation. The instance worker calls this after decrypting.
pub fn resolve(
    spec: &OfferingSpec,
    host: &str,
    slug: &str,
    values: &Map<String, Value>,
    secrets: &BTreeMap<String, String>,
) -> anyhow::Result<BTreeMap<String, String>> {
    let lookup = |id: &str| -> Option<String> {
        match values.get(id)? {
            Value::String(value) => Some(value.clone()),
            other => Some(other.to_string()),
        }
    };
    let mut env = BTreeMap::new();
    for field in &spec.fields {
        let value = if field.secret {
            secrets.get(&field.id).cloned()
        } else {
            lookup(&field.id)
        };
        if let Some(value) = value {
            env.insert(field.target.0.clone(), value);
        }
    }
    for generated in &spec.generated {
        let value = secrets
            .get(&generated.id)
            .with_context(|| format!("generated value {} is missing", generated.id))?;
        let delivered = match generated.deliver.derive {
            Some(derivation) => derive(value, derivation)?,
            None => value.clone(),
        };
        env.insert(generated.deliver.target.0.clone(), delivered);
    }
    for derived in &spec.derived {
        let value = render(&derived.value, host, slug, |id| {
            lookup(id).or_else(|| secrets.get(id).cloned())
        })
        .context("derived value references a missing field")?;
        let value = match derived.derive {
            Some(derivation) => derive(&value, derivation)?,
            None => value,
        };
        env.insert(derived.target.0.clone(), value);
    }
    Ok(env)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::offering::secret_aad;
    use serde_json::json;

    fn keyring(active: &str) -> Keyring {
        Keyring::new(active, vec![("k1".into(), [1; 32]), ("k2".into(), [2; 32])]).unwrap()
    }

    #[test]
    fn aead_round_trips_and_rejects_other_bindings() {
        let ring = keyring("k1");
        let aad = secret_aad(7, "breakglass", 3);
        let sealed = ring.seal(&aad, b"hunter2-hunter2").unwrap();
        assert_eq!(sealed.key_id, "k1");
        assert_ne!(sealed.ciphertext[..15], b"hunter2-hunter2"[..]);
        assert_eq!(ring.open(&aad, &sealed).unwrap(), b"hunter2-hunter2");
        for other in [
            secret_aad(8, "breakglass", 3),
            secret_aad(7, "other", 3),
            secret_aad(7, "breakglass", 4),
        ] {
            assert!(ring.open(&other, &sealed).is_err());
        }
        let mut tampered = Sealed {
            key_id: sealed.key_id.clone(),
            nonce: sealed.nonce.clone(),
            ciphertext: sealed.ciphertext.clone(),
        };
        tampered.ciphertext[0] ^= 1;
        assert!(ring.open(&aad, &tampered).is_err());
        tampered.key_id = "k2".into();
        assert!(ring.open(&aad, &tampered).is_err());
    }

    #[test]
    fn rotation_writes_the_active_key_and_reads_old_ids() {
        let aad = secret_aad(1, "token", 1);
        let old = keyring("k1").seal(&aad, b"value").unwrap();
        let rotated = keyring("k2");
        assert_eq!(rotated.open(&aad, &old).unwrap(), b"value");
        assert_eq!(rotated.seal(&aad, b"value").unwrap().key_id, "k2");
        let retired = Keyring::new("k2", vec![("k2".into(), [2; 32])]).unwrap();
        assert!(retired.open(&aad, &old).is_err());
        assert!(Keyring::new("k3", vec![("k1".into(), [1; 32])]).is_err());
        assert!(Keyring::new("k1", vec![("k1".into(), [1; 32]), ("k2".into(), [1; 32])]).is_err());
        assert!(Keyring::new("../x", vec![("../x".into(), [1; 32])]).is_err());
    }

    #[test]
    fn passwords_are_random_and_alphanumeric() {
        let ring = keyring("k1");
        let first = ring.generate(GeneratedKind::Password(18)).unwrap();
        let second = ring.generate(GeneratedKind::Password(18)).unwrap();
        assert_eq!(first.len(), 18);
        assert!(first.bytes().all(|b| b.is_ascii_alphanumeric()));
        assert_ne!(first, second);
    }

    #[test]
    fn resolve_delivers_only_declared_derivations() {
        let spec = OfferingSpec::parse(json!({
            "schema": 1,
            "fields": [
                {"id": "tenant", "type": "uuid", "edit": ["org_admin"], "target": "env.TENANT"},
                {"id": "client_secret", "type": "text", "secret": true, "edit": ["org_admin"],
                 "target": "env.CLIENT_SECRET"}
            ],
            "generated": [
                {"id": "breakglass", "kind": "password(18)", "reveal": "org_admin_once",
                 "deliver": "bcrypt(10) -> env.BREAKGLASS_HASH"},
                {"id": "db", "kind": "password(24)", "deliver": "plain -> env.DB_PASSWORD"}
            ],
            "derived": [
                {"target": "env.REDIRECT", "value": "https://{host}/cb?t={field:tenant}"},
                {"target": "env.BREAKGLASS_SHA", "value": "{slug}:{field:breakglass}", "derive": "sha256"}
            ],
            "deploy": {"engine": "helm", "plan": "a".repeat(64)},
            "target": {"runner": "eu", "vm_profile": "cx22", "address_domain": "apps.example.eu"}
        }))
        .unwrap();
        let values = json!({"tenant": "3f2504e0-4f89-11d3-9a0c-0305e82c3301"});
        let secrets = BTreeMap::from([
            ("client_secret".to_owned(), "s3cret".to_owned()),
            ("breakglass".to_owned(), "Breakglass123456ab".to_owned()),
            ("db".to_owned(), "db-password".to_owned()),
        ]);
        let env = resolve(
            &spec,
            "acme.apps.example.eu",
            "acme",
            values.as_object().unwrap(),
            &secrets,
        )
        .unwrap();
        assert_eq!(env["TENANT"], "3f2504e0-4f89-11d3-9a0c-0305e82c3301");
        assert_eq!(env["CLIENT_SECRET"], "s3cret");
        assert_eq!(env["DB_PASSWORD"], "db-password");
        assert!(bcrypt::verify("Breakglass123456ab", &env["BREAKGLASS_HASH"]).unwrap());
        assert_eq!(
            env["REDIRECT"],
            "https://acme.apps.example.eu/cb?t=3f2504e0-4f89-11d3-9a0c-0305e82c3301"
        );
        assert_eq!(
            env["BREAKGLASS_SHA"],
            hex::encode(Sha256::digest("acme:Breakglass123456ab"))
        );
        assert!(!env.values().any(|value| value == "Breakglass123456ab"));
        assert!(resolve(&spec, "h", "s", &Map::new(), &BTreeMap::new()).is_err());
    }

    #[test]
    fn bcrypt_refuses_inputs_it_would_truncate() {
        // 71 bytes hash in full; 72 bytes (two-byte characters too) fail.
        let fits = "\u{e4}".repeat(35) + "a";
        assert_eq!(fits.len(), 71);
        let hash = derive(&fits, Derivation::Bcrypt(4)).unwrap();
        assert!(bcrypt::verify(&fits, &hash).unwrap());
        for refused in ["\u{e4}".repeat(36), "a".repeat(72), "\u{1F511}".repeat(20)] {
            assert!(
                derive(&refused, Derivation::Bcrypt(4)).is_err(),
                "{}",
                refused.len()
            );
        }
    }
}
