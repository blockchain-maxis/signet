//! Attestation registry for Signet Verify. Only verifier registration is here so far.
#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, Address, Env, String,
};

/// Just the call this contract needs. `contractimport!` would tie the build to a wasm file.
#[contractclient(name = "IdentityClient")]
pub trait Identity {
    fn resolve(env: Env, handle: String) -> Option<Address>;
}

#[contracttype]
pub enum DataKey {
    Registry,
    Verifier(Address),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    HandleTooLong = 2,
    HandleNotBound = 3,
}

const MAX_HANDLE: u32 = 32;

#[contract]
pub struct AttestationRegistry;

#[contractimpl]
impl AttestationRegistry {
    pub fn __constructor(env: Env, identity_registry: Address) {
        env.storage()
            .instance()
            .set(&DataKey::Registry, &identity_registry);
    }

    /// The verifier signs, and the identity registry must say the handle is theirs.
    pub fn register_verifier(env: Env, verifier: Address, handle: String) -> Result<(), Error> {
        let registry: Address = env
            .storage()
            .instance()
            .get(&DataKey::Registry)
            .ok_or(Error::NotInitialized)?;
        verifier.require_auth();
        if handle.len() > MAX_HANDLE {
            return Err(Error::HandleTooLong);
        }
        let owner = IdentityClient::new(&env, &registry).resolve(&handle);
        if owner != Some(verifier.clone()) {
            return Err(Error::HandleNotBound);
        }
        env.storage()
            .persistent()
            .set(&DataKey::Verifier(verifier), &handle);
        Ok(())
    }
}

#[cfg(test)]
mod test;
