//go:build mage

package main

import (
	// mage:import
	build "github.com/grafana/grafana-plugin-sdk-go/build"
)

// Default configures the default target.
var Default = build.BuildAll

func init() {
	// dist/plugin.json is what the frontend build produced, so the binary gets the same id.
	err := build.SetBeforeBuildCallback(func(cfg build.Config) (build.Config, error) {
		cfg.PluginJSONPath = "dist"
		return cfg, nil
	})
	if err != nil {
		panic(err)
	}
}
