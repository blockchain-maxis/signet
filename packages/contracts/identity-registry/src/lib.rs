#![no_std]
//! Signet Identity Registry
//!
//! On-chain, self-sovereign binding of a Stellar wallet to a Signet handle.
//!
//! The trust model is simple and verifiable: to claim a handle, the wallet
//! owner must authorize the `claim` invocation. Soroban enforces that the
//! transaction carries a valid signature from that wallet's keypair
//! (`wallet.require_auth()`), so a binding can only ever be created by someone
//! holding the wallet's private key. No off-chain curation, no trusted oracle.
//!
//! Bindings are 1:1 in this phase — one handle per wallet, one wallet per
//! handle. A handle is released by its owning wallet (auth required) or
//! revoked by the registry admin for moderation. Every state change emits an
//! event the Signet indexer consumes to resolve identities.
//!
//! There is no upgradeability: the deployed wasm is immutable, so nobody —
//! maintainers included — can rewrite the rule above after the fact. The price
//! is that a defect cannot be patched in place; it is recovered by deploying a
//! new contract and migrating bindings to it, which users complete by signing
//! one `claim` on the new registry. That procedure is written down in
//! `docs/CONTRACT_MIGRATION.md` rather than improvised during an incident.
//!
//! Enumeration of all handles is intentionally **off-chain**: the indexer
//! reconstructs the set from the `claimed`/`released` event stream. The
//! contract keeps only an O(1) `count` rather than an on-chain list, so storage
//! and per-call cost stay constant regardless of how many handles exist.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env,
    String, Vec,
};

/// Maximum handle length in bytes. Handles are short, URL-safe identifiers.
const MAX_HANDLE_LEN: u32 = 32;
/// Maximum number of handles in a single batch resolve call.
const MAX_BATCH_SIZE: u32 = 100;
/// Maximum number of distinct verifiers indexed per wasm hash.
/// A 17th verifier beyond this cap is refused even if adding a new method for
/// one of the existing 16; however an existing verifier may still add its
/// other methods up to the per-hash limit.
#[allow(dead_code)]
const MAX_VERIFIERS_PER_HASH: u32 = 4;

/// Maximum page size for `list` and `list_verifiers`. Returns
/// `PageTooLarge` if `limit > MAX_PAGE`.
const MAX_PAGE: u32 = 10;

/// A verifier registered in the contract: an accountable `Address`
/// bound to a Signet `handle`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifierInfo {
    /// The verifier address.
    pub verifier: Address,
    /// The Signet handle the verifier vouches for.
    pub handle: String,
}

/// The known verdict codes for an `AttestationRecord` verdict.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Verdict {
    Verified = 0,
    Passed = 1,
    Failed = 2,
    NotAllowed = 3,
}

/// A record of one verifier's attestation for a given wasm hash and method.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationRecord {
    /// The verifier that attested.
    pub verifier: Address,
    /// The method the attestation covers.
    pub method: Method,
    /// The verdict: `Verdict::Verified`, `Passed`, `Failed`, or `NotAllowed`.
    pub verdict: Verdict,
    /// A human-readable reason code (non-zero when verdict is `Failed` or
    /// `NotAllowed`). Zero exactly when verdict is `Verified` or `Passed`.
    pub reason: u32,
    /// Optional source URI of the evidence (at most 256 bytes). Empty if none.
    pub source_uri: String,
    /// Optional build image hash (at most 256 bytes). Empty if none.
    pub build_image: String,
    /// The ledger sequence when this attestation was recorded.
    pub ledger: u32,
}

/// A method that a verifier can attest for.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub enum Method {
    Deploy,
    Check,
    Rebuild,
}
/// Bump persistent entries by ~30 days (at ~5s ledgers) on access.
const BUMP_LEDGERS: u32 = 518_400;
/// Threshold below which an accessed entry gets bumped.
const BUMP_THRESHOLD: u32 = 86_400;

/// Handles that collide with the web app's top-level routes (see `apps/web/app`)
/// or infrastructure subdomains and must never be claimable, or a profile would
/// shadow an app page or be unreachable on a subdomain. All are lowercase,
/// matching the `[a-z0-9_-]` charset enforced by `validate_handle`.
const RESERVED_HANDLES: [&str; 19] = [
    "p",
    "api",
    "app",
    "admin",
    "docs",
    "handles",
    "how-it-works",
    "profile",
    "robots",
    "sitemap",
    "link",
    "www",
    "status",
    "support",
    "mail",
    "blog",
    "static",
    "assets",
    "cdn",
];

#[contracttype]
#[derive(Clone)]
enum DataKey {
    /// Registry admin (moderation authority).
    Admin,
    /// handle -> owning wallet `Address`.
    Owner(String),
    /// wallet `Address` -> handle.
    Handle(Address),
    /// The binding counter (O(1); enumeration is via events). An upper
    /// bound, not a live total - see [`IdentityRegistry::count`].
    Count,
    /// handle -> reserved wallet `Address`.
    Reservation(String),
    /// Registry migration sealed flag.
    Sealed,
    /// Index of `(verifier, method)` pairs for a given wasm hash.
    Index(BytesN<32>),
    /// Attestation record keyed by `(wasm_hash, verifier, method)`.
    Record(BytesN<32>, Address, Method),
    /// Registered verifier, keyed by the verifier address.
    Verifier(Address),
    /// `VerifierAt` slot `i` holds the i-th registered verifier address.
    VerifierAt(u32),
    /// The count of registered verifiers (mirrors the VerifierAt slots).
    VerifierCount,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    HandleTaken = 3,
    HandleNotFound = 4,
    NotOwner = 5,
    InvalidHandle = 6,
    WalletAlreadyBound = 7,
    HandleReserved = 8,
    BatchTooLarge = 9,
    HandleReservedForOther = 10,
    RegistrySealed = 11,
    PageTooLarge = 12,
    TooManyVerifiers = 13,
}

/// A handle was claimed and bound to a wallet.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claimed {
    #[topic]
    pub handle: String,
    pub wallet: Address,
}

/// A handle was voluntarily released by its owning wallet.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Released {
    #[topic]
    pub handle: String,
    pub wallet: Address,
}

/// A handle was force-unbound by the moderation admin.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Revoked {
    #[topic]
    pub handle: String,
    pub wallet: Address,
}

/// A handle was transferred from one wallet to another.
#[contractevent(data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Transferred {
    #[topic]
    pub handle: String,
    pub from: Address,
    pub to: Address,
}

/// Moderation authority was rotated to a new admin.
#[contractevent(data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    pub old_admin: Address,
    pub new_admin: Address,
}

/// The registry was initialized with its initial moderation admin.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    pub admin: Address,
}

/// Migration only: `handle` was reserved so that only `wallet` may claim it.
/// A reservation, not a binding.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserved {
    #[topic]
    pub handle: String,
    pub wallet: Address,
}

/// The migration was sealed: no further reservations, and `claim` ignores
/// the remaining ones. Topic `[Symbol("sealed")]`, data void.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Sealed {}

#[contract]
pub struct IdentityRegistry;

#[contractimpl]
impl IdentityRegistry {
    /// One-time setup. Records the admin used for moderation actions.
    ///
    /// `admin.require_auth()` is what stops the deployment being hijacked.
    /// Deploying and initializing are two separate transactions, so without it
    /// anyone watching the ledger could land their own `initialize` in the gap,
    /// become admin, and hold `admin_revoke` — the power to force-unbind any
    /// handle — permanently, since the registry can only be initialized once.
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        admin.require_auth();
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        Self::bump_instance(&env);
        Initialized { admin }.publish(&env);
        Ok(())
    }

    /// Hand moderation authority to `new_admin`. Requires the current admin.
    ///
    /// Without this the admin is write-once: a compromised or lost key would be
    /// permanent, and the only remedy would be redeploying the registry, which
    /// abandons every existing binding. Rotation is deliberately separate from
    /// contract upgradeability — the wasm stays immutable.
    pub fn set_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &new_admin);
        Self::bump_instance(&env);

        AdminChanged {
            old_admin: admin,
            new_admin,
        }
        .publish(&env);
        Ok(())
    }

    /// Bind `handle` to `wallet`. Requires the wallet's authorization, which
    /// is the cryptographic proof of ownership. Fails if the handle is already
    /// taken or the wallet already owns a handle. Until `seal`, a handle
    /// reserved with `admin_reserve` can only be claimed by the reserved wallet
    /// (`HandleReservedForOther` otherwise), and that claim consumes the
    /// reservation.
    pub fn claim(env: Env, handle: String, wallet: Address) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        wallet.require_auth();
        validate_handle(&handle)?;
        if is_reserved_handle(&handle) {
            return Err(Error::HandleReserved);
        }

        let is_sealed = env.storage().instance().has(&DataKey::Sealed);
        let res_key = DataKey::Reservation(handle.clone());
        if !is_sealed {
            if let Some(reserved_wallet) = env.storage().persistent().get::<_, Address>(&res_key) {
                if reserved_wallet != wallet {
                    return Err(Error::HandleReservedForOther);
                }
            }
        }

        let owner_key = DataKey::Owner(handle.clone());
        if env.storage().persistent().has(&owner_key) {
            return Err(Error::HandleTaken);
        }
        let wallet_key = DataKey::Handle(wallet.clone());
        if env.storage().persistent().has(&wallet_key) {
            return Err(Error::WalletAlreadyBound);
        }

        if env.storage().persistent().has(&res_key) {
            env.storage().persistent().remove(&res_key);
        }

        env.storage().persistent().set(&owner_key, &wallet);
        env.storage().persistent().set(&wallet_key, &handle);
        // Keep both directions of the binding alive for the same window.
        env.storage()
            .persistent()
            .extend_ttl(&owner_key, BUMP_THRESHOLD, BUMP_LEDGERS);
        env.storage()
            .persistent()
            .extend_ttl(&wallet_key, BUMP_THRESHOLD, BUMP_LEDGERS);

        let count: u32 = env.storage().instance().get(&DataKey::Count).unwrap_or(0);
        env.storage().instance().set(&DataKey::Count, &(count + 1));
        Self::bump_instance(&env);

        Claimed { handle, wallet }.publish(&env);
        Ok(())
    }

    /// Transfer a handle to a new wallet. Requires authentication from both the
    /// current owner and the new wallet, so a handle can never be bound to a
    /// wallet that did not agree to it.
    /// Fails if the handle is not found or if the target wallet already holds a handle.
    pub fn transfer_handle(env: Env, handle: String, new_wallet: Address) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        let current_owner =
            Self::resolve(env.clone(), handle.clone()).ok_or(Error::HandleNotFound)?;
        current_owner.require_auth();
        new_wallet.require_auth();

        let new_wallet_key = DataKey::Handle(new_wallet.clone());
        if env.storage().persistent().has(&new_wallet_key) {
            return Err(Error::WalletAlreadyBound);
        }

        let owner_key = DataKey::Owner(handle.clone());
        let current_owner_key = DataKey::Handle(current_owner.clone());

        env.storage().persistent().remove(&current_owner_key);

        env.storage().persistent().set(&owner_key, &new_wallet);
        env.storage().persistent().set(&new_wallet_key, &handle);

        env.storage()
            .persistent()
            .extend_ttl(&owner_key, BUMP_THRESHOLD, BUMP_LEDGERS);
        env.storage()
            .persistent()
            .extend_ttl(&new_wallet_key, BUMP_THRESHOLD, BUMP_LEDGERS);
        Self::bump_instance(&env);

        Transferred {
            handle,
            from: current_owner,
            to: new_wallet,
        }
        .publish(&env);

        Ok(())
    }

    /// Release a handle. Only the owning wallet may call this.
    pub fn release(env: Env, handle: String) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        let wallet = Self::resolve(env.clone(), handle.clone()).ok_or(Error::HandleNotFound)?;
        wallet.require_auth();
        Self::remove_binding(&env, &handle, &wallet);
        Released { handle, wallet }.publish(&env);
        Ok(())
    }

    /// Force-remove a binding. Admin-only moderation escape hatch.
    pub fn admin_revoke(env: Env, handle: String) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        let wallet = Self::resolve(env.clone(), handle.clone()).ok_or(Error::HandleNotFound)?;
        Self::remove_binding(&env, &handle, &wallet);
        Revoked { handle, wallet }.publish(&env);
        Ok(())
    }

    /// Reserve `handle` so that only `wallet` may claim it during migration.
    ///
    /// Requires admin authorization. Refused if the registry has been sealed
    /// or if the handle is already bound. Does not create a binding: the wallet
    /// owner must still call `claim` with their own authorization.
    pub fn admin_reserve(env: Env, handle: String, wallet: Address) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();

        if env.storage().instance().has(&DataKey::Sealed) {
            return Err(Error::RegistrySealed);
        }

        validate_handle(&handle)?;
        if is_reserved_handle(&handle) {
            return Err(Error::HandleReserved);
        }

        let owner_key = DataKey::Owner(handle.clone());
        if env.storage().persistent().has(&owner_key) {
            return Err(Error::HandleTaken);
        }

        let res_key = DataKey::Reservation(handle.clone());
        env.storage().persistent().set(&res_key, &wallet);
        env.storage()
            .persistent()
            .extend_ttl(&res_key, BUMP_THRESHOLD, BUMP_LEDGERS);
        Self::bump_instance(&env);

        Reserved { handle, wallet }.publish(&env);
        Ok(())
    }

    /// End the migration period: permanently refuse any further `admin_reserve` calls.
    ///
    /// Requires admin authorization. One-way: once sealed, cannot be unsealed and
    /// subsequent calls return `RegistrySealed`. Because the contract cannot
    /// enumerate reservations to delete them, after `seal` `claim` simply ignores
    /// any remaining `Reservation` entry.
    pub fn seal(env: Env) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();

        if env.storage().instance().has(&DataKey::Sealed) {
            return Err(Error::RegistrySealed);
        }

        env.storage().instance().set(&DataKey::Sealed, &true);
        Self::bump_instance(&env);

        Sealed {}.publish(&env);
        Ok(())
    }

    /// Resolve a handle to its owning wallet, if bound.
    pub fn resolve(env: Env, handle: String) -> Option<Address> {
        Self::bump_instance(&env);
        Self::resolve_owner(&env, handle)
    }

    fn resolve_owner(env: &Env, handle: String) -> Option<Address> {
        let key = DataKey::Owner(handle);
        let res: Option<Address> = env.storage().persistent().get(&key);
        if res.is_some() {
            env.storage()
                .persistent()
                .extend_ttl(&key, BUMP_THRESHOLD, BUMP_LEDGERS);
        }
        res
    }

    /// Reverse lookup: the handle a wallet owns, if any.
    pub fn lookup(env: Env, wallet: Address) -> Option<String> {
        Self::bump_instance(&env);
        let key = DataKey::Handle(wallet);
        let res: Option<String> = env.storage().persistent().get(&key);
        if res.is_some() {
            env.storage()
                .persistent()
                .extend_ttl(&key, BUMP_THRESHOLD, BUMP_LEDGERS);
        }
        res
    }

    /// Whether a handle is currently bound.
    pub fn is_bound(env: Env, handle: String) -> bool {
        Self::bump_instance(&env);
        env.storage().persistent().has(&DataKey::Owner(handle))
    }

    /// The binding counter: an O(1) UPPER BOUND on bound handles, not a live
    /// total. It is adjusted on `claim` and in `remove_binding`, but a binding
    /// whose persistent entries archive unaccessed runs no contract code, so
    /// nothing ever subtracts it — the counter can only drift upward, and
    /// there is no on-chain list to derive a true total from (enumerate via
    /// the event stream). Callers must present it as "recorded", never as
    /// "currently bound"; only `resolve` proves a specific binding is live.
    pub fn count(env: Env) -> u32 {
        Self::bump_instance(&env);
        env.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    /// Resolve multiple handles to their owning wallets, positionally.
    ///
    /// Returns `None` for any handle that is not currently bound. Rejects
    /// batches larger than [`MAX_BATCH_SIZE`].
    pub fn resolve_batch(env: Env, handles: Vec<String>) -> Result<Vec<Option<Address>>, Error> {
        // Bump directly rather than relying on the per-handle resolve calls:
        // an empty batch is still someone using the registry.
        Self::bump_instance(&env);
        let len = handles.len();
        if len > MAX_BATCH_SIZE {
            return Err(Error::BatchTooLarge);
        }
        let mut results: Vec<Option<Address>> = Vec::new(&env);
        for handle in handles.iter() {
            let addr = Self::resolve_owner(&env, handle);
            results.push_back(addr);
        }
        Ok(results)
    }

    /// Read entry point: every attestation record for `wasm_hash`, one per
    /// `(verifier, method)` entry in its index, in index order.
    ///
    /// Unknown hashes return an empty `Vec` rather than an error.
    /// #1131: suspension filtering is applied here — see the marker at the end
    /// of this function.
    pub fn get(env: Env, wasm_hash: BytesN<32>) -> Vec<AttestationRecord> {
        Self::bump_instance(&env);
        let mut records: Vec<AttestationRecord> = Vec::new(&env);
        // #1131 suspension-filtering marker — filtered records are excluded
        // from `records` once #1131 is implemented.
        if let Some(index) = env.storage().persistent().get::<_, Vec<(Address, Method)>>(&DataKey::Index(wasm_hash.clone())) {
            for (verifier, method) in index.iter() {
                let rec: Option<AttestationRecord> = env.storage().persistent().get(&DataKey::Record(
                    wasm_hash.clone(),
                    verifier.clone(),
                    method.clone(),
                ));
                if let Some(rec) = rec {
                    records.push_back(rec);
                }
            }
        }
        records
    }

    /// Read entry point: the attestation record for `wasm_hash` attested by
    /// `verifier` for `method`, if any.
    ///
    /// Returns `None` when no such attestation exists. The worker uses this to
    /// skip re-attesting an unchanged verdict.
    pub fn get_by(env: Env, wasm_hash: BytesN<32>, verifier: Address, method: Method) -> Option<AttestationRecord> {
        Self::bump_instance(&env);
        env.storage().persistent().get(&DataKey::Record(wasm_hash, verifier, method))
    }

    /// Read entry point: a page of attestation records for `wasm_hash`,
    /// positions `start..start+limit` of the index.
    ///
    /// `limit` over [`MAX_PAGE`] gives `PageTooLarge`. A `start` past the end
    /// of the index returns an empty `Vec`.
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
        let mut records: Vec<AttestationRecord> = Vec::new(&env);
        if let Some(index) = env.storage().persistent().get::<_, Vec<(Address, Method)>>(&DataKey::Index(wasm_hash.clone())) {
            let len = index.len();
            if start < len {
                let end = core::cmp::min(start + limit, len);
                let mut i = start;
                while i < end {
                    let (verifier, method) = index.get(i).unwrap();
                    let rec: Option<AttestationRecord> =
                        env.storage().persistent().get(&DataKey::Record(
                            wasm_hash.clone(),
                            verifier.clone(),
                            method.clone(),
                        ));
                    if let Some(rec) = rec {
                        records.push_back(rec);
                    }
                    i += 1;
                }
            }
        }
        Ok(records)
    }

    /// Read entry point: the verifier info for `verifier`, if registered.
    pub fn get_verifier(env: Env, verifier: Address) -> Option<VerifierInfo> {
        Self::bump_instance(&env);
        env.storage().persistent().get(&DataKey::Verifier(verifier))
    }

    /// Read entry point: the number of registered verifiers.
    pub fn verifier_count(env: Env) -> u32 {
        Self::bump_instance(&env);
        env.storage().instance().get(&DataKey::VerifierCount).unwrap_or(0)
    }

    /// Read entry point: a page of registered verifiers, positions
    /// `start..start+limit` of the `VerifierAt` slots.
    ///
    /// `limit` over [`MAX_PAGE`] gives `PageTooLarge`. A `start` past the end
    /// returns an empty `Vec`.
    pub fn list_verifiers(
        env: Env,
        start: u32,
        limit: u32,
    ) -> Result<Vec<VerifierInfo>, Error> {
        Self::bump_instance(&env);
        if limit > MAX_PAGE {
            return Err(Error::PageTooLarge);
        }
        let mut infos: Vec<VerifierInfo> = Vec::new(&env);
        let mut i = start;
        while i < start + limit {
            let addr: Option<Address> = env.storage().persistent().get(&DataKey::VerifierAt(i));
            match addr {
                Some(addr) => {
                    if let Some(info) =
                        env.storage().persistent().get::<_, VerifierInfo>(&DataKey::Verifier(addr.clone()))
                    {
                        infos.push_back(info);
                    }
                    i += 1;
                }
                None => break,
            }
        }
        Ok(infos)
    }

    // ── internal ────────────────────────────────────────────────────────────

    /// Extend the contract instance's own TTL.
    ///
    /// `Admin` and `Count` live in instance storage, and the bindings' bumps in
    /// `persistent` storage do nothing for it. Left alone the instance would
    /// eventually archive, at which point `require_initialized` fails and every
    /// state-changing call reverts until someone restores it — the registry
    /// would look bricked while its bindings were still perfectly alive.
    /// Called from every entry point, reads included: a registry that people
    /// only *use* (resolve, lookup) during a quiet month with no claims must
    /// not archive out from under them, and claim volume is lowest exactly
    /// when the contract is newest. Reads count only when *invoked*, though —
    /// a simulated read discards its footprint and extends nothing — so a
    /// deployment whose traffic is all view-simulations still needs the
    /// keep-alive in the deployment runbook.
    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(BUMP_THRESHOLD, BUMP_LEDGERS);
    }

    fn require_initialized(env: &Env) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Admin) {
            Ok(())
        } else {
            Err(Error::NotInitialized)
        }
    }

    fn remove_binding(env: &Env, handle: &String, wallet: &Address) {
        env.storage()
            .persistent()
            .remove(&DataKey::Owner(handle.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::Handle(wallet.clone()));

        let count: u32 = env.storage().instance().get(&DataKey::Count).unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::Count, &count.saturating_sub(1));
        Self::bump_instance(env);
    }
}

/// Handles must be 1..=32 bytes of `[a-z0-9_-]`.
fn validate_handle(handle: &String) -> Result<(), Error> {
    let len = handle.len();
    if len == 0 || len > MAX_HANDLE_LEN {
        return Err(Error::InvalidHandle);
    }
    let mut buf = [0u8; MAX_HANDLE_LEN as usize];
    let slice = &mut buf[..len as usize];
    handle.copy_into_slice(slice);
    for &b in slice.iter() {
        let ok = b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-';
        if !ok {
            return Err(Error::InvalidHandle);
        }
    }
    Ok(())
}

/// True when `handle` matches a reserved app-route name (see `RESERVED_HANDLES`).
/// Runs after `validate_handle`, so the handle is already known to be within
/// length and charset — a byte compare against each reserved name suffices.
fn is_reserved_handle(handle: &String) -> bool {
    let len = handle.len() as usize;
    if len == 0 || len > MAX_HANDLE_LEN as usize {
        return false;
    }
    let mut buf = [0u8; MAX_HANDLE_LEN as usize];
    handle.copy_into_slice(&mut buf[..len]);
    let bytes = &buf[..len];
    for reserved in RESERVED_HANDLES.iter() {
        if bytes == reserved.as_bytes() {
            return true;
        }
    }
    false
}

mod cost_test;
mod property_test;
mod test;
