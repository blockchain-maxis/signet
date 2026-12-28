package attest

// registries are the attestation registries this build knows, by network
// name. An entry stays empty until the maintainers deploy one there; then
// `signet sandbox attest` needs no --registry on that network.
var registries = map[string]string{
	"testnet": "",
	"mainnet": "",
}

// Registry is the attestation registry on a network, or "" when this build
// knows none.
func Registry(network string) string { return registries[network] }
