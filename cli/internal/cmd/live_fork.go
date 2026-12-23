package cmd

import (
	"context"
	"time"

	"github.com/spf13/cobra"

	"github.com/blockchain-maxis/signet/cli/internal/devconfig"
	"github.com/blockchain-maxis/signet/cli/internal/fork"
	"github.com/blockchain-maxis/signet/cli/internal/rpc"
	"github.com/blockchain-maxis/signet/cli/internal/simulator"
)

// liveFork is a warm simulator session on a live fork of one contract:
// what signet dev's cycles and signet sandbox upgrade-check (#1195) run in.
type liveFork struct {
	network rpc.Network
	client  *rpc.Client
	sim     *simulator.Client
	m       fork.Manifest
	session *devSession
	// spawn is how long the simulator took to start, open how long the
	// fork took to open in it.
	spawn, open time.Duration
}

// forkFunc takes the fork a live session opens: forkWithDrift at the latest
// ledger, or archiveFork at one history-archive checkpoint.
type forkFunc func(ctx context.Context, network rpc.Network) (fork.Manifest, error)

// openLiveFork connects to the network's RPC, starts the simulator and
// checks it runs the network's protocol, forks the contract with forkAt,
// prints header for the fork, and opens a session on it with file's
// overrides and [diff] rules applied. file may be nil.
func openLiveFork(ctx context.Context, cmd *cobra.Command, deps Deps, contract string, file *devconfig.File, forkAt forkFunc, header func(fork.Manifest) string, progress func(string)) (*liveFork, error) {
	network, err := sandboxNetwork(cmd, deps)
	if err != nil {
		return nil, err
	}
	client, _, err := rpc.Connect(ctx, network, deps.RPCOptions...)
	if err != nil {
		return nil, err
	}
	latest, err := client.GetLatestLedger(ctx)
	if err != nil {
		return nil, err
	}
	spawned := time.Now()
	sim, err := startSimulator(ctx, deps, progress)
	if err != nil {
		return nil, err
	}
	l := &liveFork{network: network, client: client, sim: sim, spawn: time.Since(spawned)}
	fail := func(err error) (*liveFork, error) {
		l.Close()
		return nil, err
	}
	if err := checkLanes(network.Name, latest.ProtocolVersion, sim.HelloAck()); err != nil {
		return fail(err)
	}
	if l.m, err = forkAt(ctx, network); err != nil {
		return fail(err)
	}
	progress(header(l.m))
	opened := time.Now()
	if l.session, err = openDevSession(ctx, deps, network, client, sim, l.m, fileOverrides(file)); err != nil {
		return fail(err)
	}
	l.open = time.Since(opened)
	if err := l.session.applyRules(file, contract, progress); err != nil {
		return fail(err)
	}
	return l, nil
}

// Close closes the session, then the simulator.
func (l *liveFork) Close() {
	if l.session != nil {
		l.session.Close()
	}
	_ = l.sim.Close()
}
