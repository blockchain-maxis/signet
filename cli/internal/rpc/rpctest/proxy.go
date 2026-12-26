// Package rpctest records RPC traffic to NDJSON and replays it, so the live path can run in tests
// without a network.
package rpctest

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"sync"
)

type exchange struct {
	Method   string          `json:"method"`
	Params   json.RawMessage `json:"params,omitempty"`
	Response json.RawMessage `json:"response"`
}

type request struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

func key(method string, params json.RawMessage) string {
	var value any
	if json.Unmarshal(params, &value) != nil {
		return method
	}
	// Marshalling a decoded value sorts object keys.
	sorted, _ := json.Marshal(value)
	return method + " " + string(sorted)
}

// Recorder forwards to upstream and appends each exchange to out.
func Recorder(upstream string, out io.Writer) http.Handler {
	var mu sync.Mutex
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		var req request
		if err != nil || json.Unmarshal(body, &req) != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		res, err := http.Post(upstream, "application/json", bytes.NewReader(body))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer func() { _ = res.Body.Close() }()
		reply, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != http.StatusOK || !json.Valid(reply) {
			http.Error(w, "upstream failed", http.StatusBadGateway)
			return
		}
		var compact bytes.Buffer
		_ = json.Compact(&compact, reply)
		mu.Lock()
		defer mu.Unlock()
		if err := json.NewEncoder(out).Encode(exchange{req.Method, req.Params, compact.Bytes()}); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(reply)
	})
}

// Replayer answers from a recording and fails any request it has not seen. unseen is called with
// each such request, so a test can fail on it.
func Replayer(recording io.Reader, unseen func(string)) (http.Handler, error) {
	answers := map[string]json.RawMessage{}
	decoder := json.NewDecoder(recording)
	for {
		var e exchange
		if err := decoder.Decode(&e); err == io.EOF {
			break
		} else if err != nil {
			return nil, err
		}
		answers[key(e.Method, e.Params)] = e.Response
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req request
		if json.NewDecoder(r.Body).Decode(&req) != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		k := key(req.Method, req.Params)
		answer, ok := answers[k]
		if !ok {
			unseen(k)
			http.Error(w, "not recorded", http.StatusNotFound)
			return
		}
		var reply map[string]json.RawMessage
		if json.Unmarshal(answer, &reply) != nil {
			http.Error(w, "bad recording", http.StatusInternalServerError)
			return
		}
		reply["id"] = req.ID
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(reply)
	}), nil
}
