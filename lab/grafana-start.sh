#!/bin/sh
set -eu

# Grafana reapplies plugin jsonData on every startup, replacing changes made in the UI.
# Keep the other provisioning directories available when adding data sources to an existing lab.
if [ -s "$GF_PATHS_DATA/grafana.db" ]; then
  active=$(mktemp -d)
  mkdir "$active/plugins"
  for dir in alerting dashboards datasources; do
    cp -R "$GF_PATHS_PROVISIONING/$dir" "$active/"
  done
  export GF_PATHS_PROVISIONING="$active"
fi
exec /run.sh "$@"
