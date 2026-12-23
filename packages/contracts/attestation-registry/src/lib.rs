//! Attestation registry for Signet Verify. Only `attest` and `get` are here so far.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env,
    Symbol,
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Attestation {
    pub wasm_hash: BytesN<32>,
    /// `sep58`, `sep55` or `oob`. Part of the key, so one method never overwrites another.
    pub method: Symbol,
    pub verdict: Symbol,
}

#[contracttype]
pub enum DataKey {
    Verifier(Address),
    Attestation(BytesN<32>, Address, Symbol),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    VerifierNotRegistered = 1,
}

#[contractevent]
pub struct Attested {
    #[topic]
    pub wasm_hash: BytesN<32>,
    #[topic]
    pub verifier: Address,
    pub method: Symbol,
    pub verdict: Symbol,
}

#[contract]
pub struct AttestationRegistry;

#[contractimpl]
impl AttestationRegistry {
    /// Stores the latest verdict per (wasm hash, verifier, method). The signature covers all of
    /// `att`.
    pub fn attest(env: Env, verifier: Address, att: Attestation) -> Result<(), Error> {
        verifier.require_auth();
        if !env
            .storage()
            .persistent()
            .has(&DataKey::Verifier(verifier.clone()))
        {
            return Err(Error::VerifierNotRegistered);
        }
        let key = DataKey::Attestation(att.wasm_hash.clone(), verifier.clone(), att.method.clone());
        env.storage().persistent().set(&key, &att);
        Attested {
            wasm_hash: att.wasm_hash,
            verifier,
            method: att.method,
            verdict: att.verdict,
        }
        .publish(&env);
        Ok(())
    }

    pub fn get(
        env: Env,
        wasm_hash: BytesN<32>,
        verifier: Address,
        method: Symbol,
    ) -> Option<Attestation> {
        env.storage()
            .persistent()
            .get(&DataKey::Attestation(wasm_hash, verifier, method))
    }
}

#[cfg(test)]
mod test;
