#!/usr/bin/env bash
# What the test pool holds: computeCheck's queue, the pool's live launches and the machines the connector has yet to
# remove. Prints them, and succeeds only when all three are empty.
source ci/compute-ci.sh
source ci/compute-team.sh
[[ $# -eq 0 ]] || exit 1
counts=$(convex workflows:counts '{"workflow":"computeCheck"}' |
  jq -ce '{queued: ([.lines[].tasks] | add // 0), running: ([.steps[].tasks] | add // 0)}')
launches=$(convex computeLauncher:launched '{"active":true}' |
  jq -cse --arg pool "$pool" 'select(length == 1 and (.[0] | type == "array")) | .[0] |
    [.[] | select(.worker | startswith($pool + "/")) | {worker, workflow, state, deadline}]')
verifyAttachment
pending=$(convex --component computeDigitalOcean records:inPool '{"organization":"jive-sh","pool":"jive-compute-test"}' |
  jq -cse 'select(length == 1 and (.[0] | type == "array")) | .[0] |
    [.[] | select(.machineRemovedAt == null or .endedAt == null) | {worker,state}]')
jq -en --argjson counts "$counts" --argjson launches "$launches" --argjson pending "$pending" '
  {counts:$counts, launches:$launches, pendingRemoval:$pending},
  ($counts.queued == 0 and $counts.running == 0 and ($launches | length) == 0 and ($pending | length) == 0)'
