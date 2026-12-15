def check:
  if (.["Golang errors"] | length) > 0 then error("gosec reported Go errors")
  elif .Issues == null or .Issues == [] then "No findings."
  elif (.Issues | type) != "array" or any(.Issues[]; .severity | IN("HIGH", "MEDIUM", "LOW") | not)
    then error("Invalid gosec findings")
  else
    [.Issues[] | select(.severity == "HIGH")] | length
    | if . > 0 then error("HIGH finding count: \(.)") else "No HIGH findings." end
  end;

# print the entire report before failing so the job summary includes every finding
if length == 0 then "No findings."
elif length != 1 or (.[0] | has("Issues") | not) then error("Expected one gosec report")
else .[0] | "```json", ., "```", check
end
