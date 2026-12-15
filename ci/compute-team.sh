#!/usr/bin/env bash
source ci/compute-account.sh

# Paid CI only. Count every attachment of this team, including shared sign-ins, expired entries
# and those with different resource selections. Never choose a connection from this roster.
verifyProofAttachment() {
  readInstalledAccount "${connection#*:}" | jq -e --arg account "$COMPUTE_CHECK_ACCOUNT" '
    .state == "verified" and .account == $account' >/dev/null
}

# The job holder keeps its existing grants. Every request uses the manifest connection.
compute() {
  local body
  verifyScope || return 1
  verifyProofAttachment || return 1
  body=$(jq -ce --arg connection "$connection" '. + {connection:$connection}' <<<"$2") || return 1
  post "compute/$1" "$body"
}
