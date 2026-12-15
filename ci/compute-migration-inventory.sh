#!/usr/bin/env bash
# Read only metadata affected by the connector rename. Print aggregate counts, never whole rows.
set -euo pipefail
source ci/compute-convex.sh
attachment=$1
pool=$2
[[ $attachment =~ ^computeDigitalOcean:[a-z0-9]+$ && $pool == jive-compute-test ]]
roster=$(convexCli run --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}')
grants=$(readComputeTable grants --component computeDigitalOcean)
bindings=$(readComputeTable resourceBindings)
jq -nce --arg attachment "$attachment" --arg pool "$pool" --argjson roster "$roster"   --argjson grants "$grants" --argjson bindings "$bindings" '
  ($attachment | split(":")[1]) as $id |
  ($roster | map(.connection)) as $connections |
  select(($connections | map(select(. == $id)) | length) == 1) |
  select(all($roster[]; (.resources | type == "array"))) |
  [ $roster[] | select(.connection != $id) |
    .resources[] | select(.provider == "compute" and .resourceType == "volume") ] as $otherSelections |
  [ $grants[] | select(.resourceType == "volume" and (.connection as $c | $connections | index($c) != null)) ] as $volumes |
  [ $bindings[] | select(.provider == "compute" and .type == "volume" and
    ((.connection | sub("^computeDigitalOcean:";"")) as $c | $connections | index($c) != null)) ] as $oldBindings |
  def scoped: (.instance | type == "string" and startswith($pool + "/"));
  {
    volumeGrants: ($volumes | length),
    volumeBindings: ($oldBindings | length),
    otherAttachmentsSelectingVolume: ($otherSelections | length),
    outOfScopeGrants: ([$volumes[] | select(.connection != $id or (scoped | not))] | length),
    outOfScopeBindings: ([$oldBindings[] | select(.connection != $attachment or (scoped | not))] | length),
    repositoryPoolRun: any($grants[]; .connection == $id and .holder == "repository:1477074706" and
      .resourceType == "worker" and .instance == $pool and .permission == "run" and .names == "createdIn"),
    repositoryTestMounts: ([$grants[] | select(.connection == $id and .holder == "repository:1477074706" and
      (.resourceType == "volume" or .resourceType == "filesystem") and .permission == "mount" and scoped)] | length)
  }' | tee -a "$GITHUB_STEP_SUMMARY" |
  jq -e '.otherAttachmentsSelectingVolume == 0 and .outOfScopeGrants == 0 and .outOfScopeBindings == 0' >/dev/null
