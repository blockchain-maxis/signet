#![no_std]
#![allow(ambiguous_associated_items)]
//! Signet Attestation Registry
//!
//! Separate Soroban contract holding signed verifier attestations keyed by
//! deployed WASM hash. It trusts a configured `identity-registry` contract to
//! resolve verifier handles without modifying the baseline identity registry.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env,
    String,
};

/// Bump persistent and instance entries by ~30 days (at ~5s ledgers) on access.
const BUMP_LEDGERS: u32 = 518_400;
/// Threshold below which an accessed entry gets bumped.
const BUMP_THRESHOLD: u32 = 86_400;

/// Verification method recorded in an attestation.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Method {
    Sep58Rebuild,
    Sep55Attestation,
    OutOfBand,
    UpgradeCheck,
}

/// Outcome verdict for a verification method.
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

/// Signed verifier attestation payload following SEP-58 v0.6.0 naming.
///
/// Field mapping by method:
/// - `Sep58Rebuild`: copies the WASM's SEP-58 `source_uri` (`""` when
///   content-addressed) and `source_sha256`; `build_image` carries `bldimg`.
/// - `Sep55Attestation`: `source_uri = "github:<owner>/<repo>@<commit>"`
///   (omit `@<commit>` only when absent) and `source_sha256 = None`.
/// - `OutOfBand`: writes the downloaded archive URI (or codeload URL) and the
///   SHA-256 of those downloaded bytes.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Attestation {
    pub wasm_hash: BytesN<32>,
    pub method: Method,
    pub result: Verdict,
    pub source_uri: String,
    pub source_sha256: Option<BytesN<32>>,
    pub build_image: String,
    pub reason: u32,
    pub bundle_hash: Option<BytesN<32>>,
}

/// Stored attestation record tied to a verifier address and handle.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationRecord {
    pub verifier: Address,
    pub handle: String,
    pub attestation: Attestation,
    pub ledger: u32,
}

/// Registered verifier metadata.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifierInfo {
    pub verifier: Address,
    pub handle: String,
    pub registered_ledger: u32,
    pub suspended: bool,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    IdentityRegistry,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    NotAdmin = 3,
    VerifierNotRegistered = 4,
    VerifierAlreadyRegistered = 5,
    VerifierSuspended = 6,
    VerifierNotFound = 7,
    HandleNotBound = 8,
    HandleMismatch = 9,
    AttestationNotFound = 10,
    InvalidReason = 11,
    InvalidSourceUri = 12,
    InvalidBuildImage = 13,
    InvalidVerdictForMethod = 14,
    BatchTooLarge = 15,
    IndexFull = 16,
}

/// Emitted once when the registry is initialized.
#[contractevent(data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    pub admin: Address,
    pub identity_registry: Address,
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(BUMP_THRESHOLD, BUMP_LEDGERS);
}

fn require_initialized(env: &Env) -> Result<(), Error> {
    if !env.storage().instance().has(&DataKey::Admin) {
        return Err(Error::NotInitialized);
    }
    Ok(())
}

#[contract]
pub struct AttestationRegistry;

#[contractimpl]
impl AttestationRegistry {
    /// Initializes the registry with its admin and trusted identity registry.
    pub fn initialize(env: Env, admin: Address, identity_registry: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::IdentityRegistry, &identity_registry);
        bump_instance(&env);
        Initialized {
            admin,
            identity_registry,
        }
        .publish(&env);
        Ok(())
    }

    /// Returns the configured admin address.
    pub fn admin(env: Env) -> Result<Address, Error> {
        require_initialized(&env)?;
        bump_instance(&env);
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)
    }

    /// Returns the trusted `identity-registry` contract address.
    pub fn identity_registry(env: Env) -> Result<Address, Error> {
        require_initialized(&env)?;
        bump_instance(&env);
        env.storage()
            .instance()
            .get(&DataKey::IdentityRegistry)
            .ok_or(Error::NotInitialized)
    }
}

#[cfg(test)]
mod test;
