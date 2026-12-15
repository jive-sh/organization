#!/usr/bin/env bash
# Paid CI only. Count every attachment of this team, including shared sign-ins, expired entries
# and those with different resource selections. Never choose a connection from this roster.
verifyProofAttachment() {
  local selection
  selection=$(convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}' |
    jq -cse --arg team "$COMPUTE_CHECK_ACCOUNT" --arg id "${connection#*:}" '
      select(length == 1) | .[0] |
      select(type == "array" and all(.[]; (.account.id | type == "string" and length > 0) and
        (.connection | type == "string" and length > 0))) |
      [.[] | select(.account.id == $team)] |
      {selectedTeamConnections:length, selectedConnectionMatches:any(.[]; .connection == $id)}') || return 1
  jq -e '.selectedTeamConnections == 1 and .selectedConnectionMatches' <<<"$selection" >/dev/null || {
    echo "::error::Paid proof requires one matching attachment. $selection" >&2
    return 1
  }
}

# The job holder keeps its existing grants. Every request uses the manifest connection.
compute() {
  local body
  verifyScope || return 1
  verifyProofAttachment || return 1
  body=$(jq -ce --arg connection "$connection" '. + {connection:$connection}' <<<"$2") || return 1
  post "compute/$1" "$body"
}
