#![no_std]
//! Signet Attestation Registry
//!
//! Signed verifier verdicts, keyed by contract wasm hash.
//!
//! A record proves one thing: the named verifier signed this verdict at this
//! ledger, and its key held this Signet handle when it signed. It does not
//! prove that the verifier is right. Handles are resolved on the Identity
//! Registry this contract was initialized with; that contract is separate and
//! is never written to from here.
//!
//! There is no upgradeability, for the same reason as the Identity Registry:
//! nobody can swap the code out from under the verifiers who signed for it.
//!
//! # Admin powers
//!
//! The admin can do exactly three things:
//!
//! - suspend a verifier (`suspend_verifier`)
//! - unsuspend a verifier (`unsuspend_verifier`)
//! - rotate the admin key (`set_admin`)
//!
//! Nothing else. The admin cannot create, edit or delete an attestation, so a
//! compromised admin can censor but never impersonate.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    BytesN, Env, String, Vec,
};

/// Maximum handle length in bytes, the Identity Registry's own limit.
const MAX_HANDLE_LEN: u32 = 32;
/// Maximum `Attestation::source_uri` length in bytes.
const MAX_SOURCE_URI_LEN: u32 = 256;
/// Maximum `Attestation::build_image` length in bytes.
const MAX_BUILD_IMAGE_LEN: u32 = 256;
/// Maximum number of distinct verifiers in one wasm hash's index. Each holds at
/// most one entry per [`Method`], which bounds what `get` reads.
const MAX_VERIFIERS_PER_HASH: u32 = 16;
/// Maximum page size of `list` and `list_verifiers`. Seven of the largest
/// records are the most that stay under half of what a transaction may return
/// (the README's "Resource limits").
const MAX_PAGE: u32 = 7;
/// Maximum number of verifiers suspended at once. The set lives in instance
/// storage, which every call loads, so it has to stay small.
const MAX_SUSPENDED: u32 = 64;

// ── storage lifetime ────────────────────────────────────────────────────────
//
// Every TTL is counted in ledgers, and the day figures assume ~5s ledgers. All
// must stay below the network's `max_entry_ttl` (3_110_400, ~180 days, on
// testnet and mainnet when these were chosen). The README's "Storage lifetime"
// section has the policy in full.

/// Ledgers in a day at ~5s each.
const DAY_LEDGERS: u32 = 17_280;
/// `Record` entries: ~120 days, so a verdict outlives a quiet quarter with a
/// month to spare. Also mainnet's minimum persistent TTL when this was chosen,
/// so a new record there costs next to no rent on top of its creation.
const RECORD_TTL: u32 = 120 * DAY_LEDGERS;
/// `Index` entries: the same as a record. An index that archived first would
/// hide live records, and one that outlived them would point at archived ones.
const INDEX_TTL: u32 = RECORD_TTL;
/// `Verifier`, `VerifierAt` and `VerifierSlot` entries: the same as a record,
/// so whoever signed a readable verdict can still be looked up.
const VERIFIER_TTL: u32 = RECORD_TTL;
/// The instance, and the wasm code extended with it: the same as a record,
/// because every read of a record goes through the instance.
const INSTANCE_TTL: u32 = RECORD_TTL;
/// An access extends an entry only once it has less than this left: ~92 days,
/// the longest quarter. Whatever a call touches therefore has a full quarter
/// ahead of it, while a busy entry pays rent at most about once every 28 days.
const TTL_THRESHOLD: u32 = 92 * DAY_LEDGERS;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    /// Contract admin.
    Admin,
    /// The Identity Registry that handles are resolved on.
    IdentityRegistry,
    /// verifier -> `VerifierInfo`.
    Verifier(Address),
    /// Registration position -> verifier, so verifiers can be paged through.
    VerifierAt(u32),
    /// verifier -> its registration position, so that registering again can
    /// find the `VerifierAt` entry to extend.
    VerifierSlot(Address),
    /// Number of registered verifiers, and the next free `VerifierAt` slot.
    VerifierCount,
    /// (wasm hash, verifier, method) -> `AttestationRecord`.
    Record(BytesN<32>, Address, Method),
    /// wasm hash -> `Vec<(Address, Method)>`, first attestation first.
    Index(BytesN<32>),
    /// `Vec<Address>` of the suspended verifiers. The only place suspension is
    /// recorded.
    Suspended,
}

/// Append-only: integrators match on the number, and a deployed wasm keeps its
/// numbering forever.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    VerifierNotRegistered = 3,
    HandleNotBound = 4,
    IdentityRegistryUnavailable = 5,
    VerdictNotAllowed = 6,
    BundleHashRequired = 7,
    InvalidReason = 8,
    FieldTooLong = 9,
    TooManyVerifiers = 10,
    PageTooLarge = 11,
    AttestationNotFound = 12,
    VerifierSuspended = 13,
    AlreadySuspended = 14,
    NotSuspended = 15,
    TooManySuspended = 16,
}

/// How a verifier reached its verdict.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Method {
    /// Rebuilt from the source named in the wasm's SEP-58 metadata.
    Sep58Rebuild,
    /// Checked the build attestation named in the wasm's SEP-55 metadata.
    Sep55Attestation,
    /// Rebuilt from source that was submitted outside the wasm.
    OutOfBand,
    /// Replayed calls against an upgrade.
    UpgradeCheck,
}

pub use verdict::Verdict;

/// In its own module to keep the `allow` narrow: `#[contracttype]` expands to
/// impls that say `Self::Error` for the associated type, and the lint objects
/// because the enum also has an `Error` variant.
#[allow(ambiguous_associated_items)]
mod verdict {
    use soroban_sdk::contracttype;

    /// What the verifier concluded. `Passed` and `Failed` belong to
    /// [`Method::UpgradeCheck`](super::Method::UpgradeCheck), the others to
    /// every other method.
    #[contracttype]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    pub enum Verdict {
        Verified,
        Mismatch,
        Unreproducible,
        Error,
        Passed,
        Failed,
    }
}

/// The statement a verifier signs.
///
/// Field names follow SEP-58 v0.6.0; `build_image` carries its `bldimg`. What
/// goes in the source fields depends on the method:
///
/// - `Sep58Rebuild`: the wasm's own `source_uri` (`""` when content-addressed)
///   and `source_sha256`.
/// - `Sep55Attestation`: `source_uri` is `github:<owner>/<repo>@<commit>`, with
///   the 40-hex commit from the GitHub attestation's workflow ref (`@<commit>`
///   is omitted only when the attestation has none), and `source_sha256` is
///   `None`.
/// - `OutOfBand`: the URI the verifier downloaded and the sha256 of those bytes.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Attestation {
    pub wasm_hash: BytesN<32>,
    pub method: Method,
    pub result: Verdict,
    pub source_uri: String,
    pub source_sha256: Option<BytesN<32>>,
    pub build_image: String,
    /// 0 for `Verified` and `Passed`, a non-zero reason code otherwise.
    pub reason: u32,
    pub bundle_hash: Option<BytesN<32>>,
}

/// A stored attestation, with who signed it and when.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationRecord {
    pub verifier: Address,
    /// The verifier's handle at the time it signed.
    pub handle: String,
    pub attestation: Attestation,
    pub ledger: u32,
}

/// A registered verifier.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifierInfo {
    pub verifier: Address,
    pub handle: String,
    pub registered_ledger: u32,
    pub suspended: bool,
}

/// The registry was initialized.
#[contractevent(data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    pub admin: Address,
    pub identity_registry: Address,
}

/// A verifier registered, or moved to another handle.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifierRegistered {
    #[topic]
    pub verifier: Address,
    pub handle: String,
}

/// A verifier signed a verdict.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Attested {
    #[topic]
    pub wasm_hash: BytesN<32>,
    #[topic]
    pub verifier: Address,
    pub att: Attestation,
}

/// A verifier withdrew its own verdict. Topic symbol `revoked`.
#[contractevent(topics = ["revoked"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationRevoked {
    #[topic]
    pub wasm_hash: BytesN<32>,
    #[topic]
    pub verifier: Address,
    pub method: Method,
}

/// The admin suspended a verifier. Data void.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifierSuspended {
    #[topic]
    pub verifier: Address,
}

/// The admin lifted a verifier's suspension. Data void.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifierUnsuspended {
    #[topic]
    pub verifier: Address,
}

/// The admin key was rotated.
#[contractevent(data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    pub old_admin: Address,
    pub new_admin: Address,
}

/// The one Identity Registry method this contract calls. Declared by hand:
/// `contractimport!` would tie the build to a wasm file.
#[contractclient(name = "IdentityClient")]
pub trait IdentityInterface {
    fn resolve(env: Env, handle: String) -> Option<Address>;
}

/// Signed verifier verdicts, keyed by wasm hash.
///
/// The admin's full powers are to suspend a verifier, unsuspend a verifier and
/// rotate the admin key. Nothing else: it cannot create, edit or delete an
/// attestation.
#[contract]
pub struct AttestationRegistry;

#[contractimpl]
impl AttestationRegistry {
    /// One-time setup. Records the admin and the Identity Registry to trust.
    ///
    /// `admin.require_auth()` stops the deployment being hijacked: deploying and
    /// initializing are two transactions, and without it anyone could land their
    /// own `initialize` in the gap and choose both addresses for good.
    pub fn initialize(env: Env, admin: Address, identity_registry: Address) -> Result<(), Error> {
        admin.require_auth();
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::IdentityRegistry, &identity_registry);
        Self::bump_instance(&env);
        Initialized {
            admin,
            identity_registry,
        }
        .publish(&env);
        Ok(())
    }

    /// The current admin.
    pub fn admin(env: Env) -> Result<Address, Error> {
        Self::bump_instance(&env);
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)
    }

    /// The Identity Registry this contract resolves handles on.
    pub fn identity_registry(env: Env) -> Result<Address, Error> {
        Self::bump_instance(&env);
        env.storage()
            .instance()
            .get(&DataKey::IdentityRegistry)
            .ok_or(Error::NotInitialized)
    }

    /// Hand the admin role to `new_admin`. Requires the current admin.
    pub fn set_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        let old_admin = Self::require_admin(&env)?;

        env.storage().instance().set(&DataKey::Admin, &new_admin);
        Self::bump_instance(&env);

        AdminChanged {
            old_admin,
            new_admin,
        }
        .publish(&env);
        Ok(())
    }

    /// Suspend a registered verifier. Requires the admin.
    ///
    /// Until it is unsuspended the verifier cannot `attest` or re-register, and
    /// `get` and `list` leave its records out. It can still `revoke`. Its
    /// records stay in storage, so `unsuspend_verifier` brings them back, except
    /// where a full index evicted them in the meantime (see `attest`).
    ///
    /// At most `MAX_SUSPENDED` verifiers can be suspended at once.
    pub fn suspend_verifier(env: Env, verifier: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if !env
            .storage()
            .persistent()
            .has(&DataKey::Verifier(verifier.clone()))
        {
            return Err(Error::VerifierNotRegistered);
        }

        let mut suspended = Self::suspended(&env);
        if suspended.contains(&verifier) {
            return Err(Error::AlreadySuspended);
        }
        if suspended.len() >= MAX_SUSPENDED {
            return Err(Error::TooManySuspended);
        }
        suspended.push_back(verifier.clone());
        env.storage()
            .instance()
            .set(&DataKey::Suspended, &suspended);
        Self::bump_instance(&env);

        VerifierSuspended { verifier }.publish(&env);
        Ok(())
    }

    /// Lift a verifier's suspension. Requires the admin.
    ///
    /// The verifier's records show in `get` and `list` again at their old
    /// positions. One that was evicted from a full index does not come back; the
    /// verifier has to `attest` again.
    pub fn unsuspend_verifier(env: Env, verifier: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;

        let mut suspended = Self::suspended(&env);
        let position = suspended
            .first_index_of(&verifier)
            .ok_or(Error::NotSuspended)?;
        suspended.remove(position);
        env.storage()
            .instance()
            .set(&DataKey::Suspended, &suspended);
        Self::bump_instance(&env);

        VerifierUnsuspended { verifier }.publish(&env);
        Ok(())
    }

    /// Register `verifier` under the Signet handle it holds.
    ///
    /// Requires the verifier's authorization, and `handle` must resolve to that
    /// same address on the Identity Registry (`HandleNotBound` otherwise).
    /// Registering again moves the verifier to another handle and keeps its
    /// position and `registered_ledger`. Either way the registration's entries
    /// are extended to `VERIFIER_TTL`.
    /// A suspended verifier cannot register again (`VerifierSuspended`).
    pub fn register_verifier(env: Env, verifier: Address, handle: String) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        verifier.require_auth();
        Self::require_not_suspended(&env, &verifier)?;
        if handle.len() > MAX_HANDLE_LEN {
            return Err(Error::FieldTooLong);
        }
        Self::require_handle_bound(&env, &handle, &verifier)?;

        let key = DataKey::Verifier(verifier.clone());
        let existing: Option<VerifierInfo> = env.storage().persistent().get(&key);
        let slot_key = DataKey::VerifierSlot(verifier.clone());
        let registered_ledger = match existing {
            Some(info) => info.registered_ledger,
            None => {
                let count = Self::read_verifier_count(&env);
                env.storage()
                    .persistent()
                    .set(&DataKey::VerifierAt(count), &verifier);
                env.storage().persistent().set(&slot_key, &count);
                env.storage()
                    .instance()
                    .set(&DataKey::VerifierCount, &(count + 1));
                env.ledger().sequence()
            }
        };
        env.storage().persistent().set(
            &key,
            &VerifierInfo {
                verifier: verifier.clone(),
                handle: handle.clone(),
                registered_ledger,
                // Always false in storage. Reads fill it in from the suspended
                // set, so the two can never disagree.
                suspended: false,
            },
        );
        Self::renew(&env, &key, VERIFIER_TTL);
        if let Some(position) = env.storage().persistent().get(&slot_key) {
            Self::renew(&env, &slot_key, VERIFIER_TTL);
            Self::renew(&env, &DataKey::VerifierAt(position), VERIFIER_TTL);
        }
        Self::bump_instance(&env);

        VerifierRegistered { verifier, handle }.publish(&env);
        Ok(())
    }

    /// Record `verifier`'s verdict on a wasm hash.
    ///
    /// Requires the verifier's authorization, which covers the whole `att`
    /// argument. The verifier must be registered, and its handle must still
    /// resolve to it on the Identity Registry (`HandleNotBound`).
    ///
    /// Rules for `att`:
    ///
    /// - `Passed` and `Failed` only with `UpgradeCheck`, and `UpgradeCheck` only
    ///   with those two (`VerdictNotAllowed`).
    /// - `UpgradeCheck` needs a `bundle_hash` (`BundleHashRequired`). Other
    ///   methods may set it to the hash of the verifier's evidence log.
    /// - `reason` is 0 exactly when the verdict is `Verified` or `Passed`
    ///   (`InvalidReason`). Whether a non-zero code is a known one is not
    ///   checked, so new codes need no redeploy.
    /// - `source_uri` and `build_image` are at most 256 bytes (`FieldTooLong`).
    /// - `source_sha256` is optional for every method and is not checked
    ///   against it.
    ///
    /// Only the latest verdict per `(wasm_hash, verifier, method)` is kept; the
    /// event stream has the history. A hash's index holds at most
    /// `MAX_VERIFIERS_PER_HASH` distinct verifiers (`TooManyVerifiers`); one
    /// already in it can always update a verdict or add another method.
    ///
    /// A suspended verifier cannot attest (`VerifierSuspended`). When a new
    /// verifier meets a full index, every suspended verifier's entries are
    /// dropped from that index before the cap is applied, so suspended keys
    /// cannot hold slots against honest ones. **Eviction is permanent**: an
    /// evicted verifier's record no longer shows in `get`, `get_by` or `list`
    /// after it is unsuspended, until it attests again. No event is published
    /// for it.
    ///
    /// The record, the index and the verifier's `VerifierInfo` are all extended
    /// to the same ledger, so none of them archives before the others.
    ///
    /// The contract does not check that `wasm_hash` is installed anywhere. A
    /// registry on testnet may attest to mainnet hashes, because the hash of a
    /// wasm is the same on every network.
    pub fn attest(env: Env, verifier: Address, att: Attestation) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        verifier.require_auth();
        let verifier_key = DataKey::Verifier(verifier.clone());
        let info: VerifierInfo = env
            .storage()
            .persistent()
            .get(&verifier_key)
            .ok_or(Error::VerifierNotRegistered)?;
        Self::require_not_suspended(&env, &verifier)?;
        validate_attestation(&att)?;
        Self::require_handle_bound(&env, &info.handle, &verifier)?;

        let index_key = DataKey::Index(att.wasm_hash.clone());
        let mut index = Self::read_index(&env, &att.wasm_hash);
        let entry = (verifier.clone(), att.method);
        if !index.contains(&entry) {
            let is_new_verifier = !index.iter().any(|(v, _)| v == verifier);
            if is_new_verifier && distinct_verifiers(&env, &index) >= MAX_VERIFIERS_PER_HASH {
                index = without_suspended(&env, &index, &Self::suspended(&env));
            }
            if is_new_verifier && distinct_verifiers(&env, &index) >= MAX_VERIFIERS_PER_HASH {
                return Err(Error::TooManyVerifiers);
            }
            index.push_back(entry);
            env.storage().persistent().set(&index_key, &index);
        }

        let record_key = DataKey::Record(att.wasm_hash.clone(), verifier.clone(), att.method);
        env.storage().persistent().set(
            &record_key,
            &AttestationRecord {
                verifier: verifier.clone(),
                handle: info.handle,
                attestation: att.clone(),
                ledger: env.ledger().sequence(),
            },
        );
        Self::renew(&env, &record_key, RECORD_TTL);
        Self::renew(&env, &index_key, INDEX_TTL);
        Self::renew(&env, &verifier_key, VERIFIER_TTL);
        Self::bump_instance(&env);

        Attested {
            wasm_hash: att.wasm_hash.clone(),
            verifier,
            att,
        }
        .publish(&env);
        Ok(())
    }

    /// Withdraw `verifier`'s own verdict. Requires the verifier's authorization;
    /// nobody else, the admin included, can do this.
    ///
    /// Works whether or not the verifier's handle is still bound,
    /// and while it is suspended,
    /// because retracting must always be possible. Attesting again for the same
    /// hash and method appends at the end of the index.
    ///
    /// `get` shows current verdicts only. The event stream keeps the history.
    pub fn revoke(
        env: Env,
        verifier: Address,
        wasm_hash: BytesN<32>,
        method: Method,
    ) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        verifier.require_auth();

        let record_key = DataKey::Record(wasm_hash.clone(), verifier.clone(), method);
        if !env.storage().persistent().has(&record_key) {
            return Err(Error::AttestationNotFound);
        }
        env.storage().persistent().remove(&record_key);

        let index_key = DataKey::Index(wasm_hash.clone());
        let mut index = Self::read_index(&env, &wasm_hash);
        if let Some(position) = index.first_index_of((verifier.clone(), method)) {
            index.remove(position);
            if index.is_empty() {
                env.storage().persistent().remove(&index_key);
            } else {
                env.storage().persistent().set(&index_key, &index);
            }
        }
        if !index.is_empty() {
            Self::bump_persistent(&env, &index_key, INDEX_TTL);
        }
        Self::bump_instance(&env);

        AttestationRevoked {
            wasm_hash,
            verifier,
            method,
        }
        .publish(&env);
        Ok(())
    }

    /// Every current record for a wasm hash, first attestation first. Empty for
    /// an unknown hash.
    /// Suspended verifiers' records are left out.
    ///
    /// Like `get_by` and `list`, an invoked call extends the index and every
    /// record it returns. A simulated one extends nothing.
    pub fn get(env: Env, wasm_hash: BytesN<32>) -> Vec<AttestationRecord> {
        Self::bump_instance(&env);
        let index = Self::read_and_bump_index(&env, &wasm_hash);
        Self::read_records(&env, &wasm_hash, &index)
    }

    /// One verifier's current record for a wasm hash and method.
    ///
    /// Unlike `get` and `list` this does not leave out a suspended verifier: the
    /// caller named it, and `get_verifier` says whether it is suspended. A record
    /// evicted from the index is `None`, as in `get`, so a verifier checking
    /// whether it needs to attest again gets the right answer.
    pub fn get_by(
        env: Env,
        wasm_hash: BytesN<32>,
        verifier: Address,
        method: Method,
    ) -> Option<AttestationRecord> {
        Self::bump_instance(&env);
        if !Self::read_and_bump_index(&env, &wasm_hash).contains((verifier.clone(), method)) {
            return None;
        }
        Self::read_and_bump_record(&env, &DataKey::Record(wasm_hash, verifier, method))
    }

    /// The records at positions `start..start + limit` of a hash's index, in the
    /// order of `get`. `limit` is at most `MAX_PAGE` (`PageTooLarge`); a `start`
    /// past the end is an empty page.
    ///
    /// Positions count suspended verifiers' entries but the page leaves them
    /// out, so a page can hold fewer than `limit` records, or none, without
    /// being the last one.
    pub fn list(
        env: Env,
        wasm_hash: BytesN<32>,
        start: u32,
        limit: u32,
    ) -> Result<Vec<AttestationRecord>, Error> {
        Self::bump_instance(&env);
        if limit > MAX_PAGE {
            return Err(Error::PageTooLarge);
        }
        let index = Self::read_and_bump_index(&env, &wasm_hash);
        let end = start.saturating_add(limit).min(index.len());
        if start >= end {
            return Ok(Vec::new(&env));
        }
        Ok(Self::read_records(
            &env,
            &wasm_hash,
            &index.slice(start..end),
        ))
    }

    /// A verifier's registration, if it has one.
    pub fn get_verifier(env: Env, verifier: Address) -> Option<VerifierInfo> {
        Self::bump_instance(&env);
        let info: Option<VerifierInfo> =
            env.storage().persistent().get(&DataKey::Verifier(verifier));
        info.map(|mut info| {
            info.suspended = Self::suspended(&env).contains(&info.verifier);
            info
        })
    }

    /// Number of verifiers ever registered.
    pub fn verifier_count(env: Env) -> u32 {
        Self::bump_instance(&env);
        Self::read_verifier_count(&env)
    }

    /// Number of `(verifier, method)` entries in a wasm hash's index, the
    /// positions `list` pages over. Suspended verifiers' entries are counted,
    /// exactly as `list`'s positions count them, so the number is the bound
    /// for paging it; `get` may return fewer while they are suspended. An
    /// unknown hash has no index entry to extend, and its count is zero.
    pub fn attestation_count(env: Env, wasm_hash: BytesN<32>) -> u32 {
        Self::bump_instance(&env);
        Self::read_and_bump_index(&env, &wasm_hash).len()
    }

    /// Verifiers in registration order, positions `start..start + limit`.
    /// `limit` is at most `MAX_PAGE` (`PageTooLarge`).
    pub fn list_verifiers(env: Env, start: u32, limit: u32) -> Result<Vec<VerifierInfo>, Error> {
        Self::bump_instance(&env);
        if limit > MAX_PAGE {
            return Err(Error::PageTooLarge);
        }
        let end = start
            .saturating_add(limit)
            .min(Self::read_verifier_count(&env));
        let suspended = Self::suspended(&env);
        let mut page = Vec::new(&env);
        for position in start..end {
            let verifier: Option<Address> = env
                .storage()
                .persistent()
                .get(&DataKey::VerifierAt(position));
            let info: Option<VerifierInfo> = verifier
                .and_then(|verifier| env.storage().persistent().get(&DataKey::Verifier(verifier)));
            if let Some(mut info) = info {
                info.suspended = suspended.contains(&info.verifier);
                page.push_back(info);
            }
        }
        Ok(page)
    }

    // ── internal ────────────────────────────────────────────────────────────

    /// Extend the contract instance's own TTL. Called from every entry point,
    /// reads included, so a registry that is only read does not archive.
    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, INSTANCE_TTL);
    }

    /// Extend an existing entry to `ttl` if it is below [`TTL_THRESHOLD`].
    fn bump_persistent(env: &Env, key: &DataKey, ttl: u32) {
        env.storage()
            .persistent()
            .extend_ttl(key, TTL_THRESHOLD, ttl);
    }

    /// Extend an existing entry to `ttl` however much it has left, so that
    /// entries renewed by one call end at the same ledger.
    fn renew(env: &Env, key: &DataKey, ttl: u32) {
        env.storage().persistent().extend_ttl(key, ttl, ttl);
    }

    fn require_initialized(env: &Env) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Admin) {
            Ok(())
        } else {
            Err(Error::NotInitialized)
        }
    }

    /// Require the current admin's authorization, and return the admin.
    fn require_admin(env: &Env) -> Result<Address, Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        Ok(admin)
    }

    fn suspended(env: &Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::Suspended)
            .unwrap_or_else(|| Vec::new(env))
    }

    fn require_not_suspended(env: &Env, verifier: &Address) -> Result<(), Error> {
        if Self::suspended(env).contains(verifier) {
            Err(Error::VerifierSuspended)
        } else {
            Ok(())
        }
    }

    /// Require that `handle` resolves to `verifier` on the Identity Registry.
    fn require_handle_bound(env: &Env, handle: &String, verifier: &Address) -> Result<(), Error> {
        let registry: Address = env
            .storage()
            .instance()
            .get(&DataKey::IdentityRegistry)
            .ok_or(Error::NotInitialized)?;
        match IdentityClient::new(env, &registry).try_resolve(handle) {
            Ok(Ok(Some(owner))) if owner == *verifier => Ok(()),
            Ok(Ok(_)) => Err(Error::HandleNotBound),
            _ => Err(Error::IdentityRegistryUnavailable),
        }
    }

    fn read_verifier_count(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::VerifierCount)
            .unwrap_or(0)
    }

    fn read_index(env: &Env, wasm_hash: &BytesN<32>) -> Vec<(Address, Method)> {
        env.storage()
            .persistent()
            .get(&DataKey::Index(wasm_hash.clone()))
            .unwrap_or_else(|| Vec::new(env))
    }

    /// [`Self::read_index`] for the read entry points. An unknown hash has no
    /// index entry to extend.
    fn read_and_bump_index(env: &Env, wasm_hash: &BytesN<32>) -> Vec<(Address, Method)> {
        let index = Self::read_index(env, wasm_hash);
        if !index.is_empty() {
            Self::bump_persistent(env, &DataKey::Index(wasm_hash.clone()), INDEX_TTL);
        }
        index
    }

    fn read_and_bump_record(env: &Env, key: &DataKey) -> Option<AttestationRecord> {
        let record = env.storage().persistent().get(key)?;
        Self::bump_persistent(env, key, RECORD_TTL);
        Some(record)
    }

    /// The records behind `entries`, in order, each extended as it is read.
    /// Suspended verifiers' entries are skipped before their record is read.
    fn read_records(
        env: &Env,
        wasm_hash: &BytesN<32>,
        entries: &Vec<(Address, Method)>,
    ) -> Vec<AttestationRecord> {
        let mut records = Vec::new(env);
        for (verifier, method) in without_suspended(env, entries, &Self::suspended(env)).iter() {
            let key = DataKey::Record(wasm_hash.clone(), verifier, method);
            if let Some(record) = Self::read_and_bump_record(env, &key) {
                records.push_back(record);
            }
        }
        records
    }
}

/// The rules listed on [`AttestationRegistry::attest`].
fn validate_attestation(att: &Attestation) -> Result<(), Error> {
    let is_upgrade_check = att.method == Method::UpgradeCheck;
    let is_upgrade_verdict = matches!(att.result, Verdict::Passed | Verdict::Failed);
    if is_upgrade_check != is_upgrade_verdict {
        return Err(Error::VerdictNotAllowed);
    }
    if is_upgrade_check && att.bundle_hash.is_none() {
        return Err(Error::BundleHashRequired);
    }
    let is_success = matches!(att.result, Verdict::Verified | Verdict::Passed);
    if is_success != (att.reason == 0) {
        return Err(Error::InvalidReason);
    }
    if att.source_uri.len() > MAX_SOURCE_URI_LEN || att.build_image.len() > MAX_BUILD_IMAGE_LEN {
        return Err(Error::FieldTooLong);
    }
    Ok(())
}

/// How many different verifiers an index holds, whatever their methods.
fn distinct_verifiers(env: &Env, index: &Vec<(Address, Method)>) -> u32 {
    let mut seen: Vec<Address> = Vec::new(env);
    for (verifier, _) in index.iter() {
        if !seen.contains(&verifier) {
            seen.push_back(verifier);
        }
    }
    seen.len()
}

/// `entries` without those of suspended verifiers, order kept.
fn without_suspended(
    env: &Env,
    entries: &Vec<(Address, Method)>,
    suspended: &Vec<Address>,
) -> Vec<(Address, Method)> {
    let mut kept = Vec::new(env);
    for (verifier, method) in entries.iter() {
        if !suspended.contains(&verifier) {
            kept.push_back((verifier, method));
        }
    }
    kept
}

mod cost_test;
mod property_test;
mod test;
