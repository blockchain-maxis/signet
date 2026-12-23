use super::*;
use soroban_sdk::{symbol_short, testutils::Address as _};

#[test]
fn keeps_one_verdict_per_method_from_registered_verifiers() {
    let env = Env::default();
    env.mock_all_auths();
    let contract = env.register(AttestationRegistry, ());
    let client = AttestationRegistryClient::new(&env, &contract);
    let verifier = Address::generate(&env);
    let att = Attestation {
        wasm_hash: BytesN::from_array(&env, &[1; 32]),
        method: symbol_short!("sep55"),
        verdict: symbol_short!("verified"),
    };
    assert_eq!(
        client.try_attest(&verifier, &att),
        Err(Ok(Error::VerifierNotRegistered))
    );

    env.as_contract(&contract, || {
        env.storage()
            .persistent()
            .set(&DataKey::Verifier(verifier.clone()), &true);
    });
    client.attest(&verifier, &att);
    let rebuild = Attestation {
        method: symbol_short!("sep58"),
        ..att.clone()
    };
    client.attest(&verifier, &rebuild);
    assert_eq!(
        client.get(&att.wasm_hash, &verifier, &att.method),
        Some(att.clone())
    );
    assert_eq!(
        client.get(&att.wasm_hash, &verifier, &rebuild.method),
        Some(rebuild)
    );
}
