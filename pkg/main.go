package main

import (
	"io"
	stdlog "log"
	"os"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/app"
	"github.com/grafana/grafana-plugin-sdk-go/backend/log"

	"github.com/vshuraeff/kialisto-assistant/pkg/plugin"
)

// pluginID is set by the build from dist/plugin.json, see Magefile.go.
var pluginID string

func main() {
	silenceTransportDiagnostics()
	opts := app.ManageOpts{
		// allow a chat body to reach the application limit with room for gRPC metadata.
		GRPCSettings: backend.GRPCSettings{MaxReceiveMsgSize: 32 << 20},
	}
	if err := app.Manage(pluginID, plugin.NewApp, opts); err != nil {
		log.DefaultLogger.Error(err.Error())
		os.Exit(1)
	}
}

func silenceTransportDiagnostics() {
	// net/http can log unsolicited peer bytes to the standard logger.
	stdlog.SetOutput(io.Discard)
}
