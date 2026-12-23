package realtx

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"sync"
)

const defaultConcurrency = 8

// concurrency is how many getTransaction calls run at once. SIGNET_RPC_CONCURRENCY overrides it.
func concurrency() int {
	if n, err := strconv.Atoi(os.Getenv("SIGNET_RPC_CONCURRENCY")); err == nil && n > 0 {
		return n
	}
	return defaultConcurrency
}

// prefetch fills in every candidate that has no transaction yet, with at most `workers` calls at
// once. The first error cancels the rest.
func prefetch(ctx context.Context, client RPC, cache Cache, found map[string]*candidate, workers int) error {
	if cache != nil {
		// Cache does not promise to be safe for concurrent use.
		cache = &lockedCache{Cache: cache}
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	var (
		group sync.WaitGroup
		once  sync.Once
		first error
		slots = make(chan struct{}, workers)
	)
	for hash, c := range found {
		if c.tx != nil {
			continue
		}
		slots <- struct{}{}
		if ctx.Err() != nil {
			break
		}
		group.Add(1)
		go func() {
			defer group.Done()
			defer func() { <-slots }()
			t, err := fetch(ctx, client, cache, hash)
			if err != nil {
				once.Do(func() {
					first = fmt.Errorf("getTransaction %s: %w", short(hash), err)
					cancel()
				})
				return
			}
			// Each goroutine owns its own candidate.
			c.tx, c.fetched = &t, true
		}()
	}
	group.Wait()
	if first != nil {
		return first
	}
	return ctx.Err()
}

type lockedCache struct {
	Cache
	mu sync.Mutex
}

func (c *lockedCache) Tx(hash string) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.Cache.Tx(hash)
}

func (c *lockedCache) PutTx(hash string, raw []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.Cache.PutTx(hash, raw)
}
