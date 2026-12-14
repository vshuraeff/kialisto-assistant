// an MCP server for the lab: one tool reads a value in memory, the other one changes it. all data is invented.
package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type rota struct {
	mu     sync.Mutex
	onCall map[string]string
}

type serviceArgs struct {
	Service string `json:"service" jsonschema:"Name of the service: checkout, inventory or gateway"`
}

type changeArgs struct {
	Service  string `json:"service" jsonschema:"Name of the service: checkout, inventory or gateway"`
	Engineer string `json:"engineer" jsonschema:"First name of the engineer who takes over"`
}

func (r *rota) get(_ context.Context, _ *mcp.CallToolRequest, args serviceArgs) (*mcp.CallToolResult, any, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	engineer, ok := r.onCall[args.Service]
	if !ok {
		return nil, nil, fmt.Errorf("there is no service %q", args.Service)
	}
	return text("%s is on call for %s.", engineer, args.Service), nil, nil
}

func (r *rota) set(_ context.Context, _ *mcp.CallToolRequest, args changeArgs) (*mcp.CallToolResult, any, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	before, ok := r.onCall[args.Service]
	if !ok {
		return nil, nil, fmt.Errorf("there is no service %q", args.Service)
	}
	r.onCall[args.Service] = args.Engineer
	// the log shows which calls really arrived
	log.Printf("%s: %q is on call instead of %q", args.Service, args.Engineer, before)
	return text("%s is on call for %s now, instead of %s.", args.Engineer, args.Service, before), nil, nil
}

func text(format string, values ...any) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: fmt.Sprintf(format, values...)}}}
}

func main() {
	r := &rota{onCall: map[string]string{"checkout": "Mara", "inventory": "Jonas", "gateway": "Ilse"}}
	server := mcp.NewServer(&mcp.Implementation{Name: "lab-rota", Version: "1.0.0"}, nil)
	mcp.AddTool(server, &mcp.Tool{
		Name:        "get_on_call",
		Description: "Tells who is on call for a service.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
	}, r.get)
	mcp.AddTool(server, &mcp.Tool{
		Name:        "set_on_call",
		Description: "Changes who is on call for a service.",
	}, r.set)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(http.ResponseWriter, *http.Request) {})
	mux.Handle("/mcp", mcp.NewStreamableHTTPHandler(
		func(*http.Request) *mcp.Server { return server },
		&mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true},
	))
	log.Fatal(http.ListenAndServe(":8080", mux))
}
