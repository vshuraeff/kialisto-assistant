// Command assistant-store performs offline maintenance. Never print raw driver errors.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/plugin"
)

func main() {
	source := flag.String("import", "", "absolute path to a SQLite snapshot to import into PostgreSQL")
	id := flag.String("cleanup", "", "installation UUID to remove across all organizations")
	version := flag.Int("version", 0, "expected schema version for cleanup")
	path := flag.String("sqlite", "", "absolute SQLite path for local cleanup instead of PostgreSQL")
	flag.Parse()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	var err error
	switch {
	case flag.NArg() == 0 && *source != "" && *id == "" && *version == 0 && *path == "":
		var installed string
		installed, err = plugin.ImportStorage(ctx, *source)
		if err == nil {
			fmt.Println("Verified and imported installation", installed)
		}
	case flag.NArg() == 0 && *source == "" && *id != "" && *version != 0:
		err = plugin.CleanupStorage(ctx, *path, *id, *version)
		if err == nil {
			fmt.Println("Removed installation", *id)
		}
	default:
		flag.Usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "Storage operation failed. Check the target, installation, version, snapshot and mounted files.")
		os.Exit(1)
	}
}
