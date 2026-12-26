#![no_std]
use soroban_sdk::{contract, contractimpl, Bytes, BytesN, Env, MuxedAddress};

#[contract]
pub struct P30Features;

#[contractimpl]
impl P30Features {
    /// Returns when `signature` is the key's ML-DSA-44 signature of `message`
    /// with an empty context (CAP-87), and fails the call when it is not.
    pub fn verify_ml_dsa_44(
        env: Env,
        public_key: BytesN<1312>,
        message: Bytes,
        signature: BytesN<2420>,
    ) {
        env.crypto()
            .ml_dsa_44_verify(&public_key, &message, &signature, &Bytes::new(&env));
    }

    /// Returns the address it is given, with its multiplexing id if it has one.
    pub fn echo_muxed(_env: Env, address: MuxedAddress) -> MuxedAddress {
        address
    }
}
