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

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env,
    String,
};

/// Bump entries by ~30 days (at ~5s ledgers) on access.
const BUMP_LEDGERS: u32 = 518_400;
/// Threshold below which an accessed entry gets bumped.
const BUMP_THRESHOLD: u32 = 86_400;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    /// Contract admin.
    Admin,
    /// The Identity Registry that handles are resolved on.
    IdentityRegistry,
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

    // ── internal ────────────────────────────────────────────────────────────

    /// Extend the contract instance's own TTL. Called from every entry point,
    /// reads included, so a registry that is only read does not archive.
    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(BUMP_THRESHOLD, BUMP_LEDGERS);
    }
}

mod test;
