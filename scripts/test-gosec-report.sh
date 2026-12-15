#!/usr/bin/env bash
set -euo pipefail

report() {
  jq -ers -f scripts/gosec-report.jq <<< "$1"
}

report '' >/dev/null
report '{"Issues":[]}' >/dev/null
report '{"Issues":null}' >/dev/null
report '{"Issues":[{"severity":"MEDIUM"},{"severity":"LOW"}]}' >/dev/null

if output=$(report '{"Issues":[{"severity":"HIGH","confidence":"LOW"},{"severity":"MEDIUM"}]}' 2>&1); then
  echo "A HIGH finding passed the gate" >&2
  exit 1
fi
[[ $output == *"HIGH finding count: 1"* && $output == *"MEDIUM"* ]]

for invalid in '{}' '{"Issues":[{}]}' '{"Issues":[],"Golang errors":{"main.go":["build failed"]}}'; do
  if report "$invalid" >/dev/null 2>&1; then
    echo "An incomplete report passed the gate" >&2
    exit 1
  fi
done
