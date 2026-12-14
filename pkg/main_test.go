package main

import (
	"bytes"
	"log"
	"testing"
)

func TestTransportDiagnosticsStayOutsidePluginLogs(t *testing.T) {
	original := log.Writer()
	t.Cleanup(func() { log.SetOutput(original) })
	var captured bytes.Buffer
	log.SetOutput(&captured)
	log.Print("logger capture fixture")
	if captured.Len() == 0 {
		t.Fatal("test log capture did not receive a standard diagnostic")
	}
	captured.Reset()
	silenceTransportDiagnostics()
	log.Print("standard transport diagnostic fixture")
	if captured.Len() != 0 {
		t.Fatal("a standard transport diagnostic reached the process log")
	}
}
