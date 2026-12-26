package devui

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestReadOnlyRefusesWrites(t *testing.T) {
	handler := ReadOnly(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	for method, want := range map[string]int{"GET": 200, "POST": 405, "DELETE": 405, "PUT": 405, "PATCH": 405} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(method, "/api/call", nil))
		if rec.Code != want {
			t.Errorf("%s: got %d, want %d", method, rec.Code, want)
		}
	}
}
