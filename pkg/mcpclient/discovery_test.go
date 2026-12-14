package mcpclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
	"github.com/vshuraeff/kialisto-assistant/pkg/netpolicy"
)

const (
	sampleID      = "sample-server"
	sampleSession = "sample-session"
	initResult    = `{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"sample","version":"1"}}`
)

func TestDiscoverFixture(t *testing.T) {
	data, err := os.ReadFile("testdata/discovery.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Pages    []json.RawMessage
		Response json.RawMessage
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	var step atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := step.Add(1)
		if r.URL.Path != "/mcp" || r.URL.RawQuery != "" ||
			r.Header.Get("Accept") != jsonMediaType+", "+sseMediaType ||
			r.Header.Get("X-Grafana-User") != "" || r.Header.Get("Cookie") != "" ||
			r.Header.Get("Authorization") != "Bearer fixture" {
			t.Error("request did not stay on the registered endpoint with only configured credentials")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if n == 1 {
			if r.Header.Get(sessionHeader) != "" || r.Header.Get(versionHeader) != "" {
				t.Error("initialize used a session or version header")
			}
		} else if r.Header.Get(sessionHeader) != sampleSession || r.Header.Get(versionHeader) != protocolVersion {
			t.Error("request did not carry negotiated session and version")
		}
		if n == 5 {
			if r.Method != http.MethodDelete {
				t.Error("expected session DELETE")
			}
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var msg struct {
			Version string `json:"jsonrpc"`
			ID      *int
			Method  string
			Params  struct {
				Cursor          string
				ProtocolVersion string
				Capabilities    map[string]any
				ClientInfo      map[string]string
			}
		}
		if r.Method != http.MethodPost || r.Header.Get("Content-Type") != jsonMediaType ||
			json.NewDecoder(r.Body).Decode(&msg) != nil || msg.Version != rpcVersion {
			t.Error("expected a JSON-RPC POST")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch n {
		case 1:
			if msg.Method != "initialize" || msg.ID == nil || *msg.ID != 1 ||
				msg.Params.ProtocolVersion != protocolVersion || msg.Params.Capabilities == nil ||
				len(msg.Params.Capabilities) != 0 || msg.Params.ClientInfo["name"] == "" {
				t.Error("invalid initialize request")
			}
			w.Header().Set(sessionHeader, sampleSession)
			writeResult(w, 1, initResult)
		case 2:
			if msg.Method != "notifications/initialized" || msg.ID != nil {
				t.Error("invalid initialized notification")
			}
			fmt.Fprint(w, "notification accepted")
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
				t.Error("client waited for the notification response body")
			}
		case 3:
			if msg.Method != "tools/list" || msg.ID == nil || *msg.ID != 2 || msg.Params.Cursor != "" {
				t.Error("invalid first list request")
			}
			w.Header().Set("Content-Type", sseMediaType+"; charset=utf-8")
			w.Header().Set(sessionHeader, sampleSession)
			compact, err := json.Marshal(fixture.Pages[0])
			if err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			fmt.Fprint(w, "\ufeffid: first\r\ndata:\r\n\r\n: comment\r\n\r\n")
			fmt.Fprint(w, "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\r\n\r\n")
			fmt.Fprint(w, "data: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"tools\":[]}}\r\n\r\n")
			fmt.Fprintf(w, "event: message\rdata: {\"jsonrpc\":\"2.0\",\"id\":2,\rdata: \"result\":%s}\r\r", compact)
			w.(http.Flusher).Flush()
			// a complete reply must be consumed without waiting for the stream to close.
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
				t.Error("client kept the stream open after the response")
			}
		case 4:
			if msg.Method != "tools/list" || msg.ID == nil || *msg.ID != 3 || msg.Params.Cursor != "sample-page" {
				t.Error("invalid paginated list request")
			}
			writeResult(w, 3, string(fixture.Pages[1]))
		default:
			t.Error("unexpected request")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer upstream.Close()

	incoming := httptest.NewRequest(http.MethodGet, "/api/plugin/resources/v1/mcp/tools", nil)
	incoming.Header.Set("X-Grafana-User", "sample-user")
	incoming.Header.Set("Cookie", "sample-cookie")
	server := Server{
		ID:                sampleID,
		URL:               upstream.URL + "/mcp",
		SecretHeaders:     map[string]string{"Authorization": "Bearer fixture"},
		AutoApprovedTools: []string{"city_list"},
	}
	got, err := Discover(incoming.Context(), server, []string{upstream.URL})
	if err != nil {
		t.Fatal(err)
	}
	if step.Load() != 5 {
		t.Fatalf("got %d requests, want 5", step.Load())
	}
	encoded, err := json.Marshal(contract.MCPToolsResponse{Actor: "sample-actor", Items: got})
	if err != nil {
		t.Fatal(err)
	}
	var actual, expected any
	if json.Unmarshal(encoded, &actual) != nil || json.Unmarshal(fixture.Response, &expected) != nil {
		t.Fatal("invalid response JSON")
	}
	if !reflect.DeepEqual(actual, expected) {
		t.Fatalf("Go discovery differs from the shared response fixture\n got %s\nwant %s", encoded, fixture.Response)
	}
}

func TestDiscoverRequiresAllowedOrigin(t *testing.T) {
	var requests atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		http.Redirect(w, r, "/other", http.StatusTemporaryRedirect)
	}))
	defer upstream.Close()

	server := Server{ID: sampleID, URL: upstream.URL}
	if _, err := Discover(t.Context(), server, nil); !errors.Is(err, netpolicy.ErrDestinationDenied) {
		t.Fatalf("without operator policy: %v", err)
	}
	server.SecretHeaders = map[string]string{"X-Grafana-User": "sample-user"}
	if _, err := Discover(t.Context(), server, []string{upstream.URL}); !errors.Is(err, netpolicy.ErrInvalidConfig) {
		t.Fatalf("with a Grafana identity header: %v", err)
	}
	server.SecretHeaders = nil
	if requests.Load() != 0 {
		t.Fatal("denied configuration reached the server")
	}
	if _, err := Discover(t.Context(), server, []string{upstream.URL}); err == nil {
		t.Fatal("redirect succeeded")
	}
	if requests.Load() != 1 {
		t.Fatalf("redirect sent %d requests, want 1", requests.Load())
	}
}

func TestDiscoverNegotiatesVersionAndTools(t *testing.T) {
	for _, tt := range []struct {
		name         string
		version      string
		notifyStatus int
		steps        int32
		hasTools     bool
	}{
		{"november", protocolVersion, http.StatusAccepted, 3, true},
		{"june", "2025-06-18", http.StatusNoContent, 3, true},
		{"march", marchVersion, http.StatusAccepted, 3, true},
		{"no tools", protocolVersion, http.StatusAccepted, 2, false},
		{"unsupported", "2024-11-05", 0, 1, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var steps atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				step := steps.Add(1)
				var msg struct {
					ID     int
					Method string
					Params struct{ ProtocolVersion string }
				}
				if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&msg) != nil {
					t.Error("expected a single JSON-RPC POST")
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				if step == 1 {
					if r.Header.Get(versionHeader) != "" || msg.Params.ProtocolVersion != protocolVersion {
						t.Error("initialize must propose the newest version without a header")
					}
				} else if r.Header.Get(versionHeader) != tt.version {
					t.Error("request did not use the negotiated version")
				}
				switch msg.Method {
				case "initialize":
					capabilities := `{}`
					if tt.hasTools {
						capabilities = `{"tools":{}}`
					}
					result := fmt.Sprintf(`{"protocolVersion":%q,"capabilities":%s,"serverInfo":{"name":"sample","version":"1"}}`, tt.version, capabilities)
					writeResult(w, msg.ID, result)
				case "notifications/initialized":
					if tt.notifyStatus == 0 {
						t.Error("notified a server with an unsupported version")
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					w.WriteHeader(tt.notifyStatus)
				case "tools/list":
					if !tt.hasTools {
						t.Error("listed tools without the tools capability")
					}
					list := `{"tools":[{"name":"sample_tool","inputSchema":{"type":"object"}}]}`
					if tt.version == marchVersion {
						w.Header().Set("Content-Type", sseMediaType)
						fmt.Fprintf(w, "data: [{\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"},{\"jsonrpc\":\"2.0\",\"id\":%d,\"result\":%s}]\n\n", msg.ID, list)
					} else {
						writeResult(w, msg.ID, list)
					}
				default:
					t.Error("unexpected JSON-RPC method")
					w.WriteHeader(http.StatusBadRequest)
				}
			}))
			defer upstream.Close()
			tools, err := Discover(t.Context(), Server{ID: sampleID, URL: upstream.URL}, []string{upstream.URL})
			switch {
			case tt.hasTools:
				if err != nil || len(tools) != 1 || tools[0].Name != "sample_tool" {
					t.Fatalf("with the tools capability got %v, %v", tools, err)
				}
			case tt.notifyStatus != 0:
				if err != nil || tools == nil || len(tools) != 0 {
					t.Fatalf("without the tools capability got %v, %v", tools, err)
				}
			default:
				if err == nil || !strings.Contains(err.Error(), "unsupported protocol version") {
					t.Fatalf("with a different version got %v", err)
				}
			}
			if steps.Load() != tt.steps {
				t.Fatalf("got %d requests, want %d", steps.Load(), tt.steps)
			}
		})
	}
}

func TestDiscoverRejectsInvalidReplies(t *testing.T) {
	const invalidReply = "The MCP server returned an invalid discovery response."
	const limit = "The MCP tool list exceeds discovery limits."
	for _, tt := range []struct {
		name  string
		reply func(http.ResponseWriter, int)
		want  string
	}{
		{"wrong JSON-RPC id", func(w http.ResponseWriter, id int) { writeResult(w, id+10, `{"tools":[]}`) }, invalidReply},
		{"wrong JSON-RPC version", func(w http.ResponseWriter, id int) {
			w.Header().Set("Content-Type", jsonMediaType)
			fmt.Fprintf(w, `{"jsonrpc":"1.0","id":%d,"result":{"tools":[]}}`, id)
		}, invalidReply},
		{"second session", func(w http.ResponseWriter, id int) {
			w.Header().Set(sessionHeader, "other-session")
			writeResult(w, id, `{"tools":[]}`)
		}, invalidReply},
		{"untrusted error", func(w http.ResponseWriter, id int) {
			w.Header().Set("Content-Type", jsonMediaType)
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%d,"error":{"code":-32000,"message":"fixture detail"}}`, id)
		}, "The MCP server returned a discovery error."},
		{"cursor loop", func(w http.ResponseWriter, id int) {
			writeResult(w, id, `{"tools":[],"nextCursor":"same-page"}`)
		}, invalidReply},
		{"too many pages", func(w http.ResponseWriter, id int) {
			writeResult(w, id, fmt.Sprintf(`{"tools":[],"nextCursor":"page-%d"}`, id))
		}, limit},
		{"too many tools", func(w http.ResponseWriter, id int) {
			writeResult(w, id, `{"tools":[`+strings.Repeat(`{},`, maxTools)+`{}]}`)
		}, limit},
	} {
		t.Run(tt.name, func(t *testing.T) {
			upstream := listFixture(tt.reply)
			defer upstream.Close()
			tools, err := Discover(t.Context(), Server{ID: sampleID, URL: upstream.URL}, []string{upstream.URL})
			var failure *contract.Error
			if tools != nil || !errors.As(err, &failure) || failure.Message != tt.want {
				t.Fatalf("got %v, %v; want %q", tools, err, tt.want)
			}
		})
	}
}

func TestDiscoverBoundsResponseBody(t *testing.T) {
	upstream := listFixture(func(w http.ResponseWriter, _ int) {
		w.Header().Set("Content-Type", sseMediaType)
		w.(http.Flusher).Flush()
		fmt.Fprint(w, strings.Repeat(": sample\n", maxResponseBytes/9+1))
	})
	defer upstream.Close()
	if _, err := Discover(t.Context(), Server{ID: sampleID, URL: upstream.URL}, []string{upstream.URL}); !errors.Is(err, netpolicy.ErrResponseTooLarge) {
		t.Fatalf("got %v, want response limit", err)
	}
}

func TestDiscoverCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	release := make(chan struct{})
	upstream := listFixture(func(w http.ResponseWriter, _ int) {
		w.Header().Set("Content-Type", sseMediaType)
		w.(http.Flusher).Flush()
		cancel()
		select {
		case <-release:
		case <-time.After(2 * time.Second):
			t.Error("discovery did not return after cancellation")
		}
	})
	defer upstream.Close()
	defer close(release)
	if _, err := Discover(ctx, Server{ID: sampleID, URL: upstream.URL}, []string{upstream.URL}); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want cancellation", err)
	}
}

func listFixture(list func(http.ResponseWriter, int)) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			ID     int
			Method string
		}
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&request) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch request.Method {
		case "initialize":
			writeResult(w, request.ID, initResult)
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			list(w, request.ID)
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
}

func writeResult(w http.ResponseWriter, id int, result string) {
	w.Header().Set("Content-Type", jsonMediaType)
	fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%d,"result":%s}`, id, result)
}
