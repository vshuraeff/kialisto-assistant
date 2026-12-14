# remove these exceptions after registration and signing
def allowed:
  (.analyzer == "signature" and .Name == "unsigned-plugin") or
  (.analyzer == "org" and
    (.Name == "missing-grafanacloud-account" or
     (.Name == "scan-incomplete" and .Detail == "organization not found")));

def cell:
  @html | gsub("[[:cntrl:]]"; " ") | gsub("[|]"; "&#124;") | gsub("[[]"; "&#91;")
  | gsub("[*]"; "&#42;") | gsub("`"; "&#96;") | gsub("_"; "&#95;") | gsub("~"; "&#126;") | gsub("[\\\\]"; "&#92;");

if length != 1 or (.[0]["plugin-validator"] | type) != "object" then
  error("Expected one Grafana validator report")
end
| [.[0]["plugin-validator"] | to_entries[] | .key as $analyzer
   | .value | if type != "array" then error("Expected diagnostics for \($analyzer)") end
   | .[] | . + {analyzer: $analyzer}]
| if any(.[]; (.Title | type) != "string" or (.Name | type) != "string" or
    (.Severity | IN("ok", "warning", "recommendation", "suspected", "error") | not)) then
    error("Invalid validator diagnostic")
  end
| (if length == 0 then "No findings." else
    "| Analyzer | Severity | Title |", "| --- | --- | --- |",
    (.[] | "| \(.analyzer | cell) | \(.Severity)\(if allowed then " (allowed)" else "" end) | \(.Title | cell) |")
  end), "",
  (if any(.[]; .Severity == "error" and (allowed | not)) then
     error("Grafana plugin validation failed")
   elif $status != 0 and ($status != 1 or (any(.[]; .Severity == "error") | not)) then
     error("Validator exited unexpectedly with status \($status)")
   else empty end)
