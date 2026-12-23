//! The protocol 28 lane: `soroban-env-host` 28.0.2 and `soroban-simulation`
//! 28.0.2 (sandbox/Cargo.toml), running the shared lane source.

use soroban_env_host_p28 as soroban_env_host;
use soroban_simulation_p28 as soroban_simulation;

/// The ledger protocol this lane runs: the pinned host's interface version.
pub const LEDGER_PROTOCOL: u32 = 28;
pub const ENV_HOST_VERSION: &str = "28.0.2";
pub const SIMULATION_VERSION: &str = "28.0.2";

/// `W…` muxed contract addresses arrived with protocol 30 (CAP-84): this
/// lane's XDR cannot hold one, so it says so instead of "type mismatch".
/// `Ok(None)` means the text is not a `W…` strkey.
fn muxed_contract(text: &str) -> Result<Option<soroban_env_host::xdr::ScAddress>, &'static str> {
    if text.len() == 69 && text.starts_with('W') {
        Err("a W… muxed contract address, not supported before protocol 30")
    } else {
        Ok(None)
    }
}

/// The strkeys a `MuxedAddress` argument accepts on this lane.
const MUXED_ADDRESS_FORMS: &str = "MuxedAddress (G…, M… or C…)";

// Every lane compiles the same spec source against its own host, on
// purpose: the module is per lane, the file is shared.
#[allow(clippy::duplicate_mod)]
#[path = "../spec_impl.rs"]
mod spec;

#[allow(clippy::duplicate_mod)]
#[path = "../diff_impl.rs"]
mod diff;

#[allow(clippy::duplicate_mod)]
#[path = "../layout_impl.rs"]
mod layout;

include!("../host_lane.rs");
