package rpctest

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func post(t *testing.T, url, body string) (int, string) {
	t.Helper()
	res, err := http.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	reply, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(reply)
}

func TestRecordThenReplay(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"status":"healthy"}}`)
	}))
	defer upstream.Close()

	var recording bytes.Buffer
	recorder := httptest.NewServer(Recorder(upstream.URL, &recording))
	defer recorder.Close()
	post(t, recorder.URL, `{"id":1,"method":"getHealth","params":{"a":1,"b":2}}`)

	var missed []string
	handler, err := Replayer(&recording, func(k string) { missed = append(missed, k) })
	if err != nil {
		t.Fatal(err)
	}
	replayer := httptest.NewServer(handler)
	defer replayer.Close()

	status, reply := post(t, replayer.URL, `{"id":7,"method":"getHealth","params":{"b":2,"a":1}}`)
	if status != http.StatusOK || !strings.Contains(reply, `"id":7`) || !strings.Contains(reply, "healthy") {
		t.Fatalf("status %d, reply %s", status, reply)
	}
	if status, _ := post(t, replayer.URL, `{"id":1,"method":"getEvents"}`); status != http.StatusNotFound || len(missed) != 1 {
		t.Fatalf("an unrecorded request must fail: %d %v", status, missed)
	}
}
