//! The protocol 30 lane: `soroban-env-host` 30.0.1 and `soroban-simulation`
//! 30.0.1 (sandbox/Cargo.toml), running the shared lane source.

use soroban_env_host_p30 as soroban_env_host;
use soroban_simulation_p30 as soroban_simulation;

/// The ledger protocol this lane runs: the pinned host's interface version.
pub const LEDGER_PROTOCOL: u32 = 30;
pub const ENV_HOST_VERSION: &str = "30.0.1";
pub const SIMULATION_VERSION: &str = "30.0.1";

/// `W…` muxed contract addresses (CAP-84). `Ok(None)` means the text is not
/// one.
fn muxed_contract(text: &str) -> Result<Option<soroban_env_host::xdr::ScAddress>, &'static str> {
    use soroban_env_host::xdr::ScAddress;
    Ok(match text.parse() {
        Ok(address @ ScAddress::MuxedContract(_)) => Some(address),
        _ => None,
    })
}

/// The strkeys a `MuxedAddress` argument accepts on this lane.
const MUXED_ADDRESS_FORMS: &str = "MuxedAddress (G…, M…, C… or W…)";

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
