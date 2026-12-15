#!/usr/bin/env bash
# The legacy rollout snapshot covers the test pool. Proof cleanup looks only at its own workflow holder.
source ci/compute-ci.sh
source ci/compute-team.sh
[[ $# -le 1 ]] || exit 1
case ${1:-} in
  ""|--require-idle) workflow=computeCheck; proof=false ;;
  --proof-idle|--proof-stopped) workflow=computeMountCheck; proof=true ;;
  *) exit 1 ;;
esac
counts=$(convex workflows:counts "$(jq -cn --arg workflow "$workflow" '{workflow:$workflow}')" |
  jq -ce '{queued: ([.lines[].tasks] | add // 0), running: ([.steps[].tasks] | add // 0)}')
launches=$(convex computeProof:activeWorkers "{\"proofOnly\":$proof}" |
  jq -cse 'select(length == 1 and (.[0] | type == "array")) | .[0]')
verifyProofAttachment
pending=$(convex --component computeDigitalOcean records:inPool '{"organization":"jive-sh","pool":"jive-compute-test"}' |
  jq -cse --argjson proof "$proof" '
    select(length == 1 and (.[0] | type == "array")) | .[0] |
    [.[] | select((($proof | not) or .caller.holder == "workflow:computeMountCheck") and
      (.machineRemovedAt == null or .endedAt == null)) | {worker,state}]')
jq -en --argjson counts "$counts" --argjson launches "$launches" --argjson pending "$pending" --arg mode "${1:-}" '
  {counts:$counts, launches:$launches, pendingRemoval:$pending},
  ($mode == "" or
    (($mode == "--proof-stopped" or ($counts.queued == 0 and $counts.running == 0)) and
      ($launches | length) == 0 and ($pending | length) == 0))'
