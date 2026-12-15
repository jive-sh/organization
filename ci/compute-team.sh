#!/usr/bin/env bash
# An organization can see multiple sign-ins for the same team. Include shared and expired entries,
# even those with different reach or resource selections. Emit counts and a match flag only.
teamSelection() {
  convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}' |
    jq -ce --arg team "$COMPUTE_CHECK_ACCOUNT" --arg id "${connection#*:}" '
      select(type == "array" and all(.[]; (.account.id | type == "string") and (.connection | type == "string"))) |
      [.[] | select(.account.id == $team)] |
      {selectedTeamConnections:length, selectedConnectionMatches:any(.[]; .connection == $id)}'
}

verifyTeam() {
  teamSelection | jq -e '.selectedTeamConnections == 1 and .selectedConnectionMatches' >/dev/null
}
