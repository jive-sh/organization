#!/usr/bin/env bash
# Paid CI only. Count every attachment of this team, including shared sign-ins, expired entries
# and those with different resource selections. Never choose a connection from this roster.
verifyProofAttachment() {
  local account
  account=$(convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}' |
    jq -ser --arg id "${connection#*:}" -f ci/compute-account.jq) || return 1
  [[ $account == "$COMPUTE_CHECK_ACCOUNT" ]]
}

# The job holder keeps its existing grants. Every request uses the manifest connection.
compute() {
  local body
  verifyScope || return 1
  verifyProofAttachment || return 1
  body=$(jq -ce --arg connection "$connection" '. + {connection:$connection}' <<<"$2") || return 1
  post "compute/$1" "$body"
}
