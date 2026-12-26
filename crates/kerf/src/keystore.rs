// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Where the agent keys are kept. A key goes into the operating system's credential store: the
//! Windows Credential Manager (DPAPI, this user on this machine), the macOS login keychain, or
//! the Secret Service on Linux (GNOME Keyring, KWallet) through libsecret's `secret-tool`. A
//! machine without one (a server, a container) keeps its keys in an encrypted vault next to
//! kerf.toml instead: `kerf-keys.vault`, each key sealed with ChaCha20-Poly1305 under a key
//! derived with Argon2id from a master password (`KERF_VAULT_PASSWORD`, or the first line of the
//! file named by `KERF_VAULT_PASSWORD_FILE`), the file readable by this account only.
//!
//! kerf.toml holds a reference to the key (`agent_key = "os:agent-testnet-0x…"`), never the key.
//! Key files of older versions are moved into the store at start (`Config::migrate_agent_keys`).

use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

pub const VAULT_FILE: &str = "kerf-keys.vault";
pub const VAULT_PASSWORD_ENV: &str = "KERF_VAULT_PASSWORD";
pub const VAULT_PASSWORD_FILE_ENV: &str = "KERF_VAULT_PASSWORD_FILE";
/// `os`, `vault` or `file`: overrides `[keystore] backend` of kerf.toml for one run.
pub const KEYSTORE_ENV: &str = "KERF_KEYSTORE";
/// A vault is not created with a shorter master password.
pub const MIN_VAULT_PASSWORD: usize = 12;

/// Where new agent keys go (`[keystore] backend` in kerf.toml).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Backend {
    /// the system's store when there is one, else the vault when a master password is set, else
    /// a plain key file
    #[default]
    Auto,
    /// the system's store, or nothing
    Os,
    /// the encrypted vault, or nothing
    Vault,
    /// plain key files next to kerf.toml, as older versions kept them (nothing is migrated)
    File,
    /// a store that lives as long as the process: tests
    #[cfg(test)]
    Memory,
}

impl Backend {
    fn from_env() -> Option<Backend> {
        match std::env::var(KEYSTORE_ENV)
            .ok()?
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "os" => Some(Backend::Os),
            "vault" => Some(Backend::Vault),
            "file" => Some(Backend::File),
            "auto" => Some(Backend::Auto),
            _ => None,
        }
    }
}

/// A store that holds keys under an id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    Os,
    Vault,
    #[cfg(test)]
    Memory,
}

impl Place {
    pub fn describe(self) -> &'static str {
        match self {
            Place::Os => os::NAME,
            Place::Vault => "encrypted vault (kerf-keys.vault)",
            #[cfg(test)]
            Place::Memory => "test store",
        }
    }

    fn prefix(self) -> &'static str {
        match self {
            Place::Os => "os",
            Place::Vault => "vault",
            #[cfg(test)]
            Place::Memory => "memory",
        }
    }
}

/// What kerf.toml says about a key: the store and the key's id in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyRef {
    pub place: Place,
    pub id: String,
}

impl KeyRef {
    pub fn parse(text: &str) -> Result<KeyRef> {
        let text = text.trim();
        let (prefix, id) = text
            .split_once(':')
            .ok_or_else(|| anyhow!("'{text}' is not a key reference (os:<id> or vault:<id>)"))?;
        let place = match prefix {
            "os" => Place::Os,
            "vault" => Place::Vault,
            #[cfg(test)]
            "memory" => Place::Memory,
            other => bail!("'{other}' is not a key store (os or vault)"),
        };
        if !valid_id(id) {
            bail!("'{id}' is not a key id (letters, digits, '-', '.', '_')");
        }
        Ok(KeyRef {
            place,
            id: id.to_string(),
        })
    }
}

impl std::fmt::Display for KeyRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.place.prefix(), self.id)
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'))
}

/// The id of an agent key: its network and its public address, so keys of several installs on
/// one machine never meet.
pub fn agent_key_id(network: hl_core::Network, address: &hl_core::signing::Address) -> String {
    format!("agent-{network}-{}", address.to_hex().to_ascii_lowercase())
}

/// The stores of one config folder.
#[derive(Debug, Clone)]
pub struct Keystore {
    dir: PathBuf,
    backend: Backend,
}

impl Keystore {
    /// `configured`: `[keystore] backend` of kerf.toml; `KERF_KEYSTORE` overrides it (not in
    /// tests, whatever the developer's environment says).
    pub fn new(dir: &Path, configured: Backend) -> Keystore {
        let from_env = if cfg!(test) {
            None
        } else {
            Backend::from_env()
        };
        Keystore {
            dir: dir.to_path_buf(),
            backend: from_env.unwrap_or(configured),
        }
    }

    pub fn backend(&self) -> Backend {
        self.backend
    }

    /// Where a new key goes; `None`: a plain key file.
    pub fn target(&self) -> Result<Option<Place>> {
        match self.backend {
            Backend::File => Ok(None),
            Backend::Os if os::available() => Ok(Some(Place::Os)),
            Backend::Os => bail!(
                "this machine has no {} (keystore backend = \"os\"). Use backend = \"vault\" with {VAULT_PASSWORD_ENV} set, or \"file\"",
                os::NAME
            ),
            Backend::Vault => {
                vault::password()?.ok_or_else(|| {
                    anyhow!("keystore backend = \"vault\" needs a master password: set {VAULT_PASSWORD_ENV}, or {VAULT_PASSWORD_FILE_ENV} to a file that holds it")
                })?;
                Ok(Some(Place::Vault))
            }
            // Tests never touch the developer's own credential store: their keys stay in the
            // temporary folders they use.
            Backend::Auto if cfg!(test) => Ok(None),
            Backend::Auto if os::available() => Ok(Some(Place::Os)),
            Backend::Auto if vault::password()?.is_some() => Ok(Some(Place::Vault)),
            Backend::Auto => Ok(None),
            #[cfg(test)]
            Backend::Memory => Ok(Some(Place::Memory)),
        }
    }

    pub fn put(&self, place: Place, id: &str, secret: &str) -> Result<KeyRef> {
        if !valid_id(id) {
            bail!("'{id}' is not a key id");
        }
        match place {
            Place::Os => os::put(id, secret)?,
            Place::Vault => vault::put(&self.vault_path(), id, secret)?,
            #[cfg(test)]
            Place::Memory => memory::put(id, secret),
        }
        let key = KeyRef {
            place,
            id: id.to_string(),
        };
        // read back before anyone relies on it (a store that accepts and loses is no store)
        match self.get(&key)? {
            Some(stored) if stored.as_str() == secret => Ok(key),
            _ => bail!("the {} did not keep the key it accepted", place.describe()),
        }
    }

    pub fn get(&self, key: &KeyRef) -> Result<Option<Zeroizing<String>>> {
        match key.place {
            Place::Os => os::get(&key.id),
            Place::Vault => vault::get(&self.vault_path(), &key.id),
            #[cfg(test)]
            Place::Memory => Ok(memory::get(&key.id)),
        }
    }

    /// Removes a key; one that is not there is no error.
    pub fn delete(&self, key: &KeyRef) -> Result<()> {
        match key.place {
            Place::Os => os::delete(&key.id),
            Place::Vault => vault::delete(&self.vault_path(), &key.id),
            #[cfg(test)]
            Place::Memory => {
                memory::delete(&key.id);
                Ok(())
            }
        }
    }

    pub fn vault_path(&self) -> PathBuf {
        self.dir.join(VAULT_FILE)
    }
}

/// Overwrites a file with zeros before removing it, so the key is not left in its old blocks
/// for a casual undelete (an SSD or a journaling file system may still keep copies elsewhere).
pub fn shred(path: &Path) -> std::io::Result<()> {
    use std::io::Write;
    let len = std::fs::metadata(path)?.len();
    {
        let mut file = std::fs::OpenOptions::new().write(true).open(path)?;
        file.write_all(&vec![0u8; len as usize])?;
        file.sync_all()?;
    }
    std::fs::remove_file(path)
}

#[cfg(windows)]
mod os {
    use anyhow::{bail, Result};
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND, FILETIME};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };
    use zeroize::Zeroizing;

    pub const NAME: &str = "Windows Credential Manager";

    pub fn available() -> bool {
        true
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn target(id: &str) -> Vec<u16> {
        wide(&format!("KERF/{id}"))
    }

    pub fn put(id: &str, secret: &str) -> Result<()> {
        let mut target = target(id);
        let mut user = wide("kerf");
        let mut comment = wide("KERF agent wallet key (trade-only, approved by your account)");
        let blob = Zeroizing::new(secret.as_bytes().to_vec());
        let credential = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            Comment: comment.as_mut_ptr(),
            LastWritten: FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            },
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: blob.as_ptr() as *mut u8,
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: null_mut(),
            TargetAlias: null_mut(),
            UserName: user.as_mut_ptr(),
        };
        // SAFETY: every pointer in `credential` points into a buffer that outlives the call.
        if unsafe { CredWriteW(&credential, 0) } == 0 {
            let code = unsafe { GetLastError() };
            bail!("the Windows Credential Manager refused the key (error {code})");
        }
        Ok(())
    }

    pub fn get(id: &str) -> Result<Option<Zeroizing<String>>> {
        let target = target(id);
        let mut found: *mut CREDENTIALW = null_mut();
        // SAFETY: `target` is NUL-terminated; `found` is freed with CredFree below.
        if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut found) } == 0 {
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(None);
            }
            bail!("the Windows Credential Manager could not read the key (error {code})");
        }
        // SAFETY: CredReadW succeeded, so `found` points to a credential whose blob has
        // `CredentialBlobSize` bytes.
        let bytes = unsafe {
            let credential = &*found;
            let blob = std::slice::from_raw_parts(
                credential.CredentialBlob,
                credential.CredentialBlobSize as usize,
            );
            let copy = Zeroizing::new(blob.to_vec());
            CredFree(found as *const _);
            copy
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
            bail!("the Windows Credential Manager holds something else than a key under KERF/{id}");
        };
        Ok(Some(Zeroizing::new(text.to_string())))
    }

    pub fn delete(id: &str) -> Result<()> {
        let target = target(id);
        // SAFETY: `target` is NUL-terminated.
        if unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0 {
            let code = unsafe { GetLastError() };
            if code != ERROR_NOT_FOUND {
                bail!("the Windows Credential Manager could not remove the key (error {code})");
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod os {
    use anyhow::{anyhow, Result};
    use security_framework::passwords::{
        delete_generic_password, get_generic_password, set_generic_password,
    };
    use zeroize::Zeroizing;

    pub const NAME: &str = "macOS Keychain";
    const SERVICE: &str = "KERF";
    /// errSecItemNotFound
    const NOT_FOUND: i32 = -25300;

    pub fn available() -> bool {
        true
    }

    pub fn put(id: &str, secret: &str) -> Result<()> {
        set_generic_password(SERVICE, id, secret.as_bytes())
            .map_err(|error| anyhow!("the keychain refused the key: {error}"))
    }

    pub fn get(id: &str) -> Result<Option<Zeroizing<String>>> {
        match get_generic_password(SERVICE, id) {
            Ok(bytes) => {
                let bytes = Zeroizing::new(bytes);
                let text = std::str::from_utf8(&bytes).map_err(|_| {
                    anyhow!("the keychain holds something else than a key under KERF/{id}")
                })?;
                Ok(Some(Zeroizing::new(text.to_string())))
            }
            Err(error) if error.code() == NOT_FOUND => Ok(None),
            Err(error) => Err(anyhow!("the keychain could not read the key: {error}")),
        }
    }

    pub fn delete(id: &str) -> Result<()> {
        match delete_generic_password(SERVICE, id) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == NOT_FOUND => Ok(()),
            Err(error) => Err(anyhow!("the keychain could not remove the key: {error}")),
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod os {
    //! The Secret Service through libsecret's command-line tool: the key travels on its stdin
    //! and stdout, never on a command line.
    use anyhow::{anyhow, bail, Result};
    use std::io::Write;
    use std::process::{Command, Stdio};
    use zeroize::Zeroizing;

    pub const NAME: &str = "Secret Service";

    fn tool() -> Command {
        let mut command = Command::new("secret-tool");
        command.stdin(Stdio::null()).stderr(Stdio::piped());
        command
    }

    /// A session bus and `secret-tool` (package libsecret-tools or libsecret): looking up a key
    /// that does not exist then fails without a word.
    pub fn available() -> bool {
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() {
            return false;
        }
        tool()
            .args(["lookup", "application", "kerf", "id", "kerf-availability"])
            .stdout(Stdio::null())
            .output()
            .is_ok_and(|out| out.stderr.is_empty())
    }

    pub fn put(id: &str, secret: &str) -> Result<()> {
        let mut child = tool()
            .args(["store", "--label", &format!("KERF {id}")])
            .args(["application", "kerf", "id", id])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .map_err(|error| anyhow!("secret-tool could not start: {error}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(secret.as_bytes())?;
        }
        let out = child.wait_with_output()?;
        if !out.status.success() {
            bail!(
                "the Secret Service refused the key: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(())
    }

    pub fn get(id: &str) -> Result<Option<Zeroizing<String>>> {
        let out = tool()
            .args(["lookup", "application", "kerf", "id", id])
            .stdout(Stdio::piped())
            .output()
            .map_err(|error| anyhow!("secret-tool could not start: {error}"))?;
        let stdout = Zeroizing::new(out.stdout);
        if !out.status.success() {
            if stdout.is_empty() && out.stderr.is_empty() {
                return Ok(None);
            }
            bail!(
                "the Secret Service could not read the key: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        let text = std::str::from_utf8(&stdout)
            .map_err(|_| anyhow!("the Secret Service holds something else than a key"))?;
        Ok(Some(Zeroizing::new(text.trim().to_string())))
    }

    pub fn delete(id: &str) -> Result<()> {
        let out = tool()
            .args(["clear", "application", "kerf", "id", id])
            .stdout(Stdio::null())
            .output()
            .map_err(|error| anyhow!("secret-tool could not start: {error}"))?;
        if !out.status.success() && !out.stderr.is_empty() {
            bail!(
                "the Secret Service could not remove the key: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(())
    }
}

#[cfg(not(any(windows, unix)))]
mod os {
    use anyhow::{bail, Result};
    use zeroize::Zeroizing;

    pub const NAME: &str = "system credential store";

    pub fn available() -> bool {
        false
    }

    pub fn put(_id: &str, _secret: &str) -> Result<()> {
        bail!("this system has no credential store KERF can use")
    }

    pub fn get(_id: &str) -> Result<Option<Zeroizing<String>>> {
        bail!("this system has no credential store KERF can use")
    }

    pub fn delete(_id: &str) -> Result<()> {
        Ok(())
    }
}

mod vault {
    //! `kerf-keys.vault`: JSON with the key derivation's parameters, a check value that tells a
    //! wrong master password from a damaged entry, and one sealed entry per key. Each entry is
    //! ChaCha20-Poly1305 with a random 96-bit nonce, its id as associated data (an entry copied
    //! under another id does not open).
    use super::{MIN_VAULT_PASSWORD, VAULT_PASSWORD_ENV, VAULT_PASSWORD_FILE_ENV};
    use anyhow::{anyhow, bail, Context, Result};
    use argon2::{Algorithm, Argon2, Params, Version};
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine;
    use chacha20poly1305::aead::{Aead, KeyInit, Payload};
    use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
    use rand::RngCore;
    use serde::{Deserialize, Serialize};
    use std::collections::BTreeMap;
    use std::path::Path;
    use std::sync::Mutex;
    use zeroize::Zeroizing;

    pub const SCHEMA_VERSION: u32 = 1;
    const CHECK_ID: &str = "kerf-vault-check";
    const CHECK_TEXT: &[u8] = b"KERF vault";

    #[cfg(not(test))]
    const KDF: (u32, u32, u32) = (64 * 1024, 3, 1);
    /// tests derive many keys: the same algorithm with a small memory cost
    #[cfg(test)]
    const KDF: (u32, u32, u32) = (256, 1, 1);

    #[derive(Debug, Clone, Serialize, Deserialize)]
    struct Kdf {
        algorithm: String,
        memory_kib: u32,
        iterations: u32,
        lanes: u32,
        salt: String,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    struct VaultFile {
        schema_version: u32,
        kdf: Kdf,
        check: String,
        entries: BTreeMap<String, String>,
    }

    /// Every vault operation of this process, one at a time (each is a read-modify-write).
    static LOCK: Mutex<()> = Mutex::new(());
    /// The last derived key, with the salt and password it came from: derivation is slow on
    /// purpose, and a desk reads its key more than once.
    #[allow(clippy::type_complexity)]
    static DERIVED: Mutex<Option<(String, Zeroizing<String>, Zeroizing<[u8; 32]>)>> =
        Mutex::new(None);

    #[cfg(test)]
    thread_local! {
        pub static TEST_PASSWORD: std::cell::RefCell<Option<String>> =
            const { std::cell::RefCell::new(None) };
    }

    /// Tests read only their own thread's password, never the environment.
    #[cfg(test)]
    pub fn password() -> Result<Option<Zeroizing<String>>> {
        Ok(TEST_PASSWORD
            .with(|slot| slot.borrow().clone())
            .map(Zeroizing::new))
    }

    #[cfg(not(test))]
    pub fn password() -> Result<Option<Zeroizing<String>>> {
        if let Ok(text) = std::env::var(VAULT_PASSWORD_ENV) {
            let text = Zeroizing::new(text);
            if !text.is_empty() {
                return Ok(Some(text));
            }
        }
        let Some(file) = std::env::var_os(VAULT_PASSWORD_FILE_ENV) else {
            return Ok(None);
        };
        let text = Zeroizing::new(std::fs::read_to_string(&file).with_context(|| {
            format!(
                "cannot read the vault password file {} ({VAULT_PASSWORD_FILE_ENV})",
                Path::new(&file).display()
            )
        })?);
        let line = text
            .lines()
            .next()
            .unwrap_or_default()
            .trim_end_matches('\r');
        Ok((!line.is_empty()).then(|| Zeroizing::new(line.to_string())))
    }

    fn needed_password() -> Result<Zeroizing<String>> {
        password()?.ok_or_else(|| {
            anyhow!("the agent key is in the encrypted vault, and no master password is set: set {VAULT_PASSWORD_ENV}, or {VAULT_PASSWORD_FILE_ENV} to a file that holds it")
        })
    }

    fn derive(password: &str, kdf: &Kdf) -> Result<Zeroizing<[u8; 32]>> {
        if kdf.algorithm != "argon2id" {
            bail!(
                "the vault uses key derivation '{}', which this version does not know",
                kdf.algorithm
            );
        }
        {
            let cached = DERIVED.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((salt, known, key)) = cached.as_ref() {
                if *salt == kdf.salt && known.as_str() == password {
                    return Ok(key.clone());
                }
            }
        }
        let salt = B64
            .decode(&kdf.salt)
            .map_err(|_| anyhow!("the vault's salt is damaged"))?;
        let params = Params::new(kdf.memory_kib, kdf.iterations, kdf.lanes, Some(32))
            .map_err(|error| anyhow!("the vault's key derivation parameters: {error}"))?;
        let mut key = Zeroizing::new([0u8; 32]);
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password_into(password.as_bytes(), &salt, key.as_mut())
            .map_err(|error| anyhow!("deriving the vault key failed: {error}"))?;
        *DERIVED.lock().unwrap_or_else(|e| e.into_inner()) = Some((
            kdf.salt.clone(),
            Zeroizing::new(password.to_string()),
            key.clone(),
        ));
        Ok(key)
    }

    fn seal(key: &[u8; 32], id: &str, plain: &[u8]) -> Result<String> {
        let mut nonce = [0u8; 12];
        rand::rngs::OsRng.fill_bytes(&mut nonce);
        let cipher = ChaCha20Poly1305::new(&Key::from(*key));
        let sealed = cipher
            .encrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: plain,
                    aad: id.as_bytes(),
                },
            )
            .map_err(|_| anyhow!("sealing a vault entry failed"))?;
        let mut out = nonce.to_vec();
        out.extend(sealed);
        Ok(B64.encode(out))
    }

    fn open(key: &[u8; 32], id: &str, sealed: &str) -> Option<Zeroizing<Vec<u8>>> {
        let bytes = B64.decode(sealed).ok()?;
        if bytes.len() < 12 + 16 {
            return None;
        }
        let (nonce, body) = bytes.split_at(12);
        let nonce: [u8; 12] = nonce.try_into().ok()?;
        let cipher = ChaCha20Poly1305::new(&Key::from(*key));
        cipher
            .decrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: body,
                    aad: id.as_bytes(),
                },
            )
            .ok()
            .map(Zeroizing::new)
    }

    fn read(path: &Path) -> Result<Option<VaultFile>> {
        let text = match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(anyhow!("cannot read {}: {error}", path.display())),
        };
        let vault: VaultFile = serde_json::from_str(&text)
            .map_err(|error| anyhow!("{} is damaged: {error}", path.display()))?;
        if vault.schema_version > SCHEMA_VERSION {
            bail!(
                "{} was written by a newer KERF (vault schema {}, this version reads up to {SCHEMA_VERSION}): update KERF",
                path.display(),
                vault.schema_version
            );
        }
        Ok(Some(vault))
    }

    /// The vault's key, checked against the vault's check value.
    fn unlock(vault: &VaultFile, path: &Path) -> Result<Zeroizing<[u8; 32]>> {
        let password = needed_password()?;
        let key = derive(&password, &vault.kdf)?;
        match open(&key, CHECK_ID, &vault.check) {
            Some(check) if check.as_slice() == CHECK_TEXT => Ok(key),
            _ => bail!(
                "the master password does not open {} ({VAULT_PASSWORD_ENV})",
                path.display()
            ),
        }
    }

    fn create() -> Result<VaultFile> {
        let password = needed_password()?;
        if password.chars().count() < MIN_VAULT_PASSWORD {
            bail!("the vault's master password must have at least {MIN_VAULT_PASSWORD} characters ({VAULT_PASSWORD_ENV})");
        }
        let mut salt = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut salt);
        let (memory_kib, iterations, lanes) = KDF;
        let kdf = Kdf {
            algorithm: "argon2id".into(),
            memory_kib,
            iterations,
            lanes,
            salt: B64.encode(salt),
        };
        let key = derive(&password, &kdf)?;
        let check = seal(&key, CHECK_ID, CHECK_TEXT)?;
        Ok(VaultFile {
            schema_version: SCHEMA_VERSION,
            kdf,
            check,
            entries: BTreeMap::new(),
        })
    }

    fn write(path: &Path, vault: &VaultFile) -> Result<()> {
        let text = serde_json::to_string_pretty(vault)?;
        crate::config::write_atomically(path, text.as_bytes(), true)
            .with_context(|| format!("cannot write {}", path.display()))
    }

    pub fn put(path: &Path, id: &str, secret: &str) -> Result<()> {
        let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut vault = match read(path)? {
            Some(vault) => vault,
            None => create()?,
        };
        let key = unlock(&vault, path)?;
        vault
            .entries
            .insert(id.to_string(), seal(&key, id, secret.as_bytes())?);
        vault.schema_version = SCHEMA_VERSION;
        write(path, &vault)
    }

    pub fn get(path: &Path, id: &str) -> Result<Option<Zeroizing<String>>> {
        let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(vault) = read(path)? else {
            return Ok(None);
        };
        let Some(sealed) = vault.entries.get(id) else {
            return Ok(None);
        };
        let key = unlock(&vault, path)?;
        let plain = open(&key, id, sealed)
            .ok_or_else(|| anyhow!("the entry {id} in {} is damaged", path.display()))?;
        let text = std::str::from_utf8(&plain)
            .map_err(|_| anyhow!("the entry {id} in {} is not a key", path.display()))?;
        Ok(Some(Zeroizing::new(text.to_string())))
    }

    pub fn delete(path: &Path, id: &str) -> Result<()> {
        let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(mut vault) = read(path)? else {
            return Ok(());
        };
        if vault.entries.remove(id).is_some() {
            write(path, &vault)?;
        }
        Ok(())
    }
}

pub use vault::SCHEMA_VERSION as VAULT_SCHEMA_VERSION;

/// Tests: the vault's master password for this thread only (the environment is shared by every
/// test of the process).
#[cfg(test)]
pub fn set_test_vault_password(password: Option<&str>) {
    vault::TEST_PASSWORD.with(|slot| *slot.borrow_mut() = password.map(str::to_string));
}

#[cfg(test)]
mod memory {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use zeroize::Zeroizing;

    static KEYS: Mutex<Option<HashMap<String, Zeroizing<String>>>> = Mutex::new(None);

    pub fn put(id: &str, secret: &str) {
        KEYS.lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .insert(id.to_string(), Zeroizing::new(secret.to_string()));
    }

    pub fn get(id: &str) -> Option<Zeroizing<String>> {
        KEYS.lock().unwrap().as_ref()?.get(id).cloned()
    }

    pub fn delete(id: &str) {
        if let Some(keys) = KEYS.lock().unwrap().as_mut() {
            keys.remove(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-keystore-{name}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn secret() -> String {
        hl_core::random_hex(32)
    }

    #[test]
    fn references_read_back_as_written() {
        for text in [
            "os:agent-testnet-0xabc",
            "vault:agent-mainnet-0x01",
            "memory:x.y_z",
        ] {
            let key = KeyRef::parse(text).unwrap();
            assert_eq!(key.to_string(), text);
            assert_eq!(KeyRef::parse(&format!("  {text}\n")).unwrap(), key);
        }
        for bad in [
            "",
            "os",
            "os:",
            "disk:agent",
            "os:agent testnet",
            "os:../agent",
            "vault:a/b",
        ] {
            assert!(KeyRef::parse(bad).is_err(), "{bad:?} parsed");
        }
        let long = format!("os:{}", "a".repeat(129));
        assert!(KeyRef::parse(&long).is_err());
    }

    #[test]
    fn agent_ids_name_the_network_and_the_address() {
        let wallet = hl_core::signing::Wallet::random();
        let id = agent_key_id(hl_core::Network::Testnet, &wallet.address());
        assert!(id.starts_with("agent-testnet-0x") && valid_id(&id));
        assert_eq!(id, id.to_ascii_lowercase());
    }

    #[test]
    fn auto_in_tests_never_reaches_the_system_store() {
        let dir = temp_dir("auto");
        let store = Keystore::new(&dir, Backend::Auto);
        assert_eq!(store.target().unwrap(), None);
        assert_eq!(Keystore::new(&dir, Backend::File).target().unwrap(), None);
        assert_eq!(
            Keystore::new(&dir, Backend::Memory).target().unwrap(),
            Some(Place::Memory)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn memory_store_round_trip() {
        let store = Keystore::new(&temp_dir("memory"), Backend::Memory);
        let id = format!("agent-testnet-{}", hl_core::random_hex(8));
        let value = secret();
        let key = store.put(Place::Memory, &id, &value).unwrap();
        assert_eq!(key.to_string(), format!("memory:{id}"));
        assert_eq!(store.get(&key).unwrap().unwrap().as_str(), value);
        store.delete(&key).unwrap();
        assert!(store.get(&key).unwrap().is_none());
        store.delete(&key).unwrap();
    }

    #[test]
    fn vault_round_trip_and_owner_only_file() {
        set_test_vault_password(Some("correct horse battery"));
        let dir = temp_dir("vault");
        let store = Keystore::new(&dir, Backend::Vault);
        assert_eq!(store.target().unwrap(), Some(Place::Vault));
        let (a, b) = (secret(), secret());
        let key_a = store.put(Place::Vault, "agent-testnet-0xa", &a).unwrap();
        let key_b = store.put(Place::Vault, "agent-mainnet-0xb", &b).unwrap();
        assert_eq!(store.get(&key_a).unwrap().unwrap().as_str(), a);
        assert_eq!(store.get(&key_b).unwrap().unwrap().as_str(), b);
        // the file holds neither key in any readable form
        let text = std::fs::read_to_string(store.vault_path()).unwrap();
        assert!(!text.contains(&a) && !text.contains(&b));
        let file: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(file["schema_version"], VAULT_SCHEMA_VERSION);
        assert_eq!(file["kdf"]["algorithm"], "argon2id");
        store.delete(&key_a).unwrap();
        assert!(store.get(&key_a).unwrap().is_none());
        assert_eq!(store.get(&key_b).unwrap().unwrap().as_str(), b);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(store.vault_path())
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o077, 0, "vault mode {mode:o}");
        }
        set_test_vault_password(None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_refuses_a_wrong_password_a_short_one_and_none() {
        let dir = temp_dir("vault-wrong");
        let store = Keystore::new(&dir, Backend::Vault);
        set_test_vault_password(None);
        assert!(store
            .target()
            .unwrap_err()
            .to_string()
            .contains(VAULT_PASSWORD_ENV));
        set_test_vault_password(Some("too short"));
        let error = store.put(Place::Vault, "agent-x", &secret()).unwrap_err();
        assert!(error.to_string().contains("at least 12"), "{error}");
        assert!(!store.vault_path().exists(), "no vault for a weak password");
        set_test_vault_password(Some("the right password"));
        let value = secret();
        let key = store.put(Place::Vault, "agent-x", &value).unwrap();
        set_test_vault_password(Some("a wrong password!"));
        let error = store.get(&key).unwrap_err().to_string();
        assert!(error.contains("does not open"), "{error}");
        assert!(!error.contains(&value));
        set_test_vault_password(None);
        assert!(store
            .get(&key)
            .unwrap_err()
            .to_string()
            .contains(VAULT_PASSWORD_ENV));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_entries_are_bound_to_their_id_and_checked() {
        set_test_vault_password(Some("binding test password"));
        let dir = temp_dir("vault-bind");
        let store = Keystore::new(&dir, Backend::Vault);
        let value = secret();
        store.put(Place::Vault, "agent-a", &value).unwrap();
        store.put(Place::Vault, "agent-b", &secret()).unwrap();
        let path = store.vault_path();
        let mut file: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        // a's sealed key copied under b's id does not open as b
        file["entries"]["agent-b"] = file["entries"]["agent-a"].clone();
        std::fs::write(&path, serde_json::to_string(&file).unwrap()).unwrap();
        let b = KeyRef::parse("vault:agent-b").unwrap();
        assert!(store.get(&b).unwrap_err().to_string().contains("damaged"));
        // one flipped byte in an entry is caught, not decrypted to garbage
        let sealed = file["entries"]["agent-a"].as_str().unwrap().to_string();
        let mut bytes = base64::engine::general_purpose::STANDARD
            .decode(&sealed)
            .unwrap();
        bytes[20] ^= 1;
        file["entries"]["agent-a"] = base64::engine::general_purpose::STANDARD
            .encode(bytes)
            .into();
        std::fs::write(&path, serde_json::to_string(&file).unwrap()).unwrap();
        let a = KeyRef::parse("vault:agent-a").unwrap();
        assert!(store.get(&a).unwrap_err().to_string().contains("damaged"));
        // a vault from a newer version is not guessed at
        file["schema_version"] = (VAULT_SCHEMA_VERSION + 1).into();
        std::fs::write(&path, serde_json::to_string(&file).unwrap()).unwrap();
        assert!(store
            .get(&a)
            .unwrap_err()
            .to_string()
            .contains("newer KERF"));
        set_test_vault_password(None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shredded_file_is_gone() {
        let dir = temp_dir("shred");
        let path = dir.join("kerf-agent-testnet.key");
        std::fs::write(&path, secret()).unwrap();
        shred(&path).unwrap();
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The real credential store of this machine: only with KERF_TEST_OS_KEYSTORE=1, under an id
    /// no install uses, removed again at the end.
    #[test]
    fn system_store_round_trip_when_asked() {
        if std::env::var("KERF_TEST_OS_KEYSTORE").as_deref() != Ok("1") || !os::available() {
            return;
        }
        let store = Keystore::new(&temp_dir("os"), Backend::Os);
        let id = format!("kerf-selftest-{}", hl_core::random_hex(8));
        let value = secret();
        let key = store.put(Place::Os, &id, &value).unwrap();
        assert_eq!(store.get(&key).unwrap().unwrap().as_str(), value);
        store.delete(&key).unwrap();
        assert!(
            store.get(&key).unwrap().is_none(),
            "removed from the {}",
            os::NAME
        );
    }
}
