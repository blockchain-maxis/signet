#![cfg(test)]
//! Resource costs of the entry points, against `cost_baseline.json` (#1137).
//!
//! Same metrics and tolerances as the Identity Registry's cost tests, plus
//! `return_bytes`: the network counts a call's return value and its events
//! against one limit (`tx_max_contract_events_size_bytes`), and
//! `cost_estimate().resources()` reports only the events.
//!
//! The baseline runs the contract natively, which leaves out the VM.
//! `wasm_costs` runs the built wasm instead and prints the numbers in the
//! README's "Resource limits" section.

extern crate std;
use std::collections::BTreeMap;
use std::format;
use std::fs;
use std::path::Path;
use std::string::String as StdString;

use serde::{Deserialize, Serialize};

use super::*;
use identity_registry::{IdentityRegistry, IdentityRegistryClient};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    xdr::{self, Limits, WriteXdr},
    IntoVal, TryFromVal, Val,
};

/// Stated tolerance for resource regression checks:
/// - CPU instructions and memory bytes: 5% tolerance over baseline.
/// - Entries, and read, write, event and return bytes: no increase permitted.
const INSTRUCTION_TOLERANCE_PERCENT: u64 = 5;
const MEMORY_TOLERANCE_PERCENT: u64 = 5;

const METHODS: [Method; 4] = [
    Method::Sep58Rebuild,
    Method::Sep55Attestation,
    Method::OutOfBand,
    Method::UpgradeCheck,
];
/// The most entries one wasm hash's index can hold.
const FULL_INDEX: u32 = MAX_VERIFIERS_PER_HASH * METHODS.len() as u32;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CostMetrics {
    pub cpu_instructions: u64,
    pub memory_bytes: u64,
    pub read_entries: u32,
    pub write_entries: u32,
    pub read_bytes: u32,
    pub write_bytes: u32,
    pub event_bytes: u32,
    pub return_bytes: u32,
}

/// Where the contracts under test come from.
#[derive(Clone, Copy)]
enum Code<'a> {
    Native,
    Wasm {
        registry: &'a [u8],
        identity: &'a [u8],
    },
}

struct Registry {
    env: Env,
    client: AttestationRegistryClient<'static>,
    identity: IdentityRegistryClient<'static>,
    wallets: std::cell::Cell<u8>,
}

impl Registry {
    fn new(code: Code) -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        let (registry, identity) = match code {
            Code::Native => (
                env.register(AttestationRegistry, ()),
                env.register(IdentityRegistry, ()),
            ),
            Code::Wasm { registry, identity } => {
                (env.register(registry, ()), env.register(identity, ()))
            }
        };
        let client = AttestationRegistryClient::new(&env, &registry);
        let identity = IdentityRegistryClient::new(&env, &identity);
        let admin = Address::generate(&env);
        identity.initialize(&admin);
        client.initialize(&admin, &identity.address);
        Self {
            env,
            client,
            identity,
            wallets: std::cell::Cell::new(0),
        }
    }

    /// A fresh account address (`G…`), what a real verifier signs with. It is
    /// larger than the contract address `Address::generate` returns.
    fn wallet(&self) -> Address {
        let n = self.wallets.get() + 1;
        self.wallets.set(n);
        let key = xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256([n; 32]));
        let address = xdr::ScAddress::Account(xdr::AccountId(key));
        Address::try_from_val(&self.env, &address).unwrap()
    }

    /// A wallet and the handle it holds, of the maximum length.
    fn holder(&self) -> (Address, String) {
        let wallet = self.wallet();
        let handle = format!("v{:0>31}", self.wallets.get());
        let handle = String::from_str(&self.env, &handle);
        assert_eq!(handle.len(), MAX_HANDLE_LEN);
        self.identity.claim(&handle, &wallet);
        (wallet, handle)
    }

    fn verifier(&self) -> Address {
        let (wallet, handle) = self.holder();
        self.client.register_verifier(&wallet, &handle);
        wallet
    }

    fn hash(&self) -> BytesN<32> {
        BytesN::from_array(&self.env, &[1; 32])
    }

    /// The largest attestation `attest` accepts for `method`.
    fn largest(&self, method: Method) -> Attestation {
        let bytes = |byte| BytesN::from_array(&self.env, &[byte; 32]);
        let text = |len: u32| String::from_str(&self.env, &"x".repeat(len as usize));
        let is_upgrade = method == Method::UpgradeCheck;
        Attestation {
            wasm_hash: self.hash(),
            method,
            // `Unreproducible` is the longest name, and names are stored.
            result: if is_upgrade {
                Verdict::Passed
            } else {
                Verdict::Unreproducible
            },
            source_uri: text(MAX_SOURCE_URI_LEN),
            source_sha256: Some(bytes(2)),
            build_image: text(MAX_BUILD_IMAGE_LEN),
            reason: if is_upgrade { 0 } else { u32::MAX },
            bundle_hash: Some(bytes(3)),
        }
    }

    /// Attests the largest record `n` times: every method of one verifier, then
    /// the next verifier. Returns the last verifier.
    fn fill(&self, n: u32) -> Address {
        let mut verifier = None;
        for i in 0..n as usize {
            if i % METHODS.len() == 0 {
                verifier = Some(self.verifier());
            }
            let att = self.largest(METHODS[i % METHODS.len()]);
            self.client.attest(verifier.as_ref().unwrap(), &att);
        }
        verifier.unwrap()
    }

    fn suspend(&self, n: u32) {
        for _ in 0..n {
            self.client.suspend_verifier(&self.verifier());
        }
    }

    /// The cost of the last call, which returned `returned`.
    fn metrics(&self, returned: impl IntoVal<Env, Val>) -> CostMetrics {
        let res = self.env.cost_estimate().resources();
        let returned: Val = returned.into_val(&self.env);
        let returned = xdr::ScVal::try_from_val(&self.env, &returned).unwrap();
        CostMetrics {
            cpu_instructions: res.instructions as u64,
            memory_bytes: res.mem_bytes as u64,
            read_entries: res.memory_read_entries + res.disk_read_entries,
            write_entries: res.write_entries,
            read_bytes: res.disk_read_bytes,
            write_bytes: res.write_bytes,
            event_bytes: res.contract_events_size_bytes,
            return_bytes: returned.to_xdr(Limits::none()).unwrap().len() as u32,
        }
    }
}

fn register_verifier(code: Code) -> CostMetrics {
    let r = Registry::new(code);
    let (wallet, handle) = r.holder();
    r.client.register_verifier(&wallet, &handle);
    r.metrics(())
}

/// A new pair that fills the index, so the rewritten index is the largest.
fn attest_new(code: Code) -> CostMetrics {
    let r = Registry::new(code);
    let verifier = r.fill(FULL_INDEX - 1);
    r.client.attest(&verifier, &r.largest(METHODS[3]));
    r.metrics(())
}

fn attest_overwrite(code: Code) -> CostMetrics {
    let r = Registry::new(code);
    let verifier = r.fill(FULL_INDEX);
    r.client.attest(&verifier, &r.largest(METHODS[0]));
    r.metrics(())
}

fn revoke(code: Code) -> CostMetrics {
    let r = Registry::new(code);
    let verifier = r.fill(FULL_INDEX);
    r.client.revoke(&verifier, &r.hash(), &METHODS[0]);
    r.metrics(())
}

/// `get` over `records` entries, with `suspended` other verifiers in the
/// suspended set, which is searched once for each entry.
fn get(code: Code, records: u32, suspended: u32) -> CostMetrics {
    let r = Registry::new(code);
    r.suspend(suspended);
    r.fill(records);
    let shown = r.client.get(&r.hash());
    let metrics = r.metrics(shown.clone());
    assert_eq!(shown.len(), records);
    metrics
}

fn list_full_page(code: Code) -> CostMetrics {
    let r = Registry::new(code);
    r.fill(FULL_INDEX);
    let page = r.client.list(&r.hash(), &0, &MAX_PAGE);
    let metrics = r.metrics(page.clone());
    assert_eq!(page.len(), MAX_PAGE);
    metrics
}

fn list_verifiers_full_page(code: Code) -> CostMetrics {
    let r = Registry::new(code);
    for _ in 0..MAX_PAGE {
        r.verifier();
    }
    let page = r.client.list_verifiers(&0, &MAX_PAGE);
    let metrics = r.metrics(page.clone());
    assert_eq!(page.len(), MAX_PAGE);
    metrics
}

fn suspend_verifier_near_full_set(code: Code) -> CostMetrics {
    let r = Registry::new(code);
    r.suspend(MAX_SUSPENDED - 1);
    let verifier = r.verifier();
    r.client.suspend_verifier(&verifier);
    r.metrics(())
}

fn collect_costs(code: Code) -> BTreeMap<StdString, CostMetrics> {
    [
        ("register_verifier", register_verifier(code)),
        ("attest_new", attest_new(code)),
        ("attest_overwrite", attest_overwrite(code)),
        ("revoke", revoke(code)),
        ("get_1", get(code, 1, 0)),
        ("get_8", get(code, 8, 0)),
        ("get_16", get(code, 16, 0)),
        ("get_full_index", get(code, FULL_INDEX, 0)),
        (
            "get_full_index_near_full_suspended_set",
            get(code, FULL_INDEX, MAX_SUSPENDED - 1),
        ),
        ("list_full_page", list_full_page(code)),
        ("list_verifiers_full_page", list_verifiers_full_page(code)),
        (
            "suspend_verifier_near_full_set",
            suspend_verifier_near_full_set(code),
        ),
    ]
    .map(|(name, metrics)| (name.into(), metrics))
    .into()
}

fn assert_within_tolerance(name: &str, current: &CostMetrics, baseline: &CostMetrics) {
    let check = |metric: &str, current: u64, baseline: u64, tolerance_percent: u64| {
        let max = baseline + baseline * tolerance_percent / 100;
        assert!(
            current <= max,
            "'{name}' {metric} regression: current={current}, baseline={baseline}, max_allowed={max}"
        );
    };
    let (c, b) = (current, baseline);
    check(
        "cpu_instructions",
        c.cpu_instructions,
        b.cpu_instructions,
        INSTRUCTION_TOLERANCE_PERCENT,
    );
    check(
        "memory_bytes",
        c.memory_bytes,
        b.memory_bytes,
        MEMORY_TOLERANCE_PERCENT,
    );
    for (metric, current, baseline) in [
        ("read_entries", c.read_entries, b.read_entries),
        ("write_entries", c.write_entries, b.write_entries),
        ("read_bytes", c.read_bytes, b.read_bytes),
        ("write_bytes", c.write_bytes, b.write_bytes),
        ("event_bytes", c.event_bytes, b.event_bytes),
        ("return_bytes", c.return_bytes, b.return_bytes),
    ] {
        check(metric, current.into(), baseline.into(), 0);
    }
}

#[test]
fn registry_costs_match_baseline() {
    let current = collect_costs(Code::Native);
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("cost_baseline.json");

    if std::env::var("UPDATE_GOLDEN").is_ok() || std::env::var("UPDATE_COST_BASELINE").is_ok() {
        let mut json = serde_json::to_string_pretty(&current).unwrap();
        json.push('\n');
        fs::write(&path, json).unwrap_or_else(|e| panic!("writing {}: {e}", path.display()));
        return;
    }

    let baseline =
        fs::read_to_string(&path).unwrap_or_else(|e| panic!("reading {}: {e}", path.display()));
    let baseline: BTreeMap<StdString, CostMetrics> = serde_json::from_str(&baseline)
        .unwrap_or_else(|e| panic!("parsing {}: {e}", path.display()));

    assert!(
        current.keys().eq(baseline.keys()),
        "cost_baseline.json does not list the measurements this test makes"
    );
    for (name, metrics) in &current {
        assert_within_tolerance(name, metrics, &baseline[name]);
    }
}

/// The network fails a transaction whose events and return value pass
/// `tx_max_contract_events_size_bytes`, and the test host does not check the
/// return value. This one is here so that raising `MAX_PAGE` cannot use up the
/// headroom by way of a new baseline.
#[test]
fn a_full_page_is_at_most_half_the_output_limit() {
    const TX_MAX_CONTRACT_EVENTS_SIZE_BYTES: u32 = 16_384;
    for page in [
        list_full_page(Code::Native),
        list_verifiers_full_page(Code::Native),
    ] {
        assert!((page.event_bytes + page.return_bytes) * 2 <= TX_MAX_CONTRACT_EVENTS_SIZE_BYTES);
    }
}

/// Prints the costs of the built wasm, VM included. The README has the command.
#[test]
#[ignore = "needs the release wasm from `stellar contract build`"]
fn wasm_costs() {
    let read = |name: &str| {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../target/wasm32v1-none/release")
            .join(name);
        fs::read(&path).unwrap_or_else(|e| panic!("reading {}: {e}", path.display()))
    };
    let costs = collect_costs(Code::Wasm {
        registry: &read("signet_attestation_registry.wasm"),
        identity: &read("identity_registry.wasm"),
    });
    std::println!("{}", serde_json::to_string_pretty(&costs).unwrap());
}
