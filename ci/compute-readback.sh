#!/usr/bin/env bash
# Post-deployment readback. Output only aggregate counts and booleans from the authenticated deployment.
source ci/compute-ci.sh
[[ ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ ]] || exit 1
# Read bindings and declarations without querying resource-use history for each machine step.
bindings=$(readComputeTable resourceBindings)
convex workflows:workflow '{"workflow":"computeCheck"}' |
  jq -e --arg c "$connection" --arg p "$pool" --argjson bindings "$bindings" '
    [$bindings[] | select(.workflow == "computeCheck") | {resource,connection,instance,provider,type}] ==
      [{resource:"machines",connection:$c,instance:$p,provider:"compute",type:"worker"}] and
    .graph.resources == {machines:{provider:"compute",type:"worker",permissions:["run"]}}' >/dev/null
unset bindings
# Whether compute starts are on: the deploy's activation sets the one preparation row active and schedules the wake in
# one transaction, and a deploy that fails while starts are held leaves them off. These are three reads, and the wake
# replaces its job each minute: a row read just before the wake ran names the job that has just succeeded, while its
# successor is already pending.
readApp() {
  local preparation schedule observation
  preparation=$(readComputeTable computePreparation | jq -ce --arg pool "$pool" '
    select(length == 1) | .[0] |
    {active: (.active == true and .organization == "jive-sh" and .mount == "computeDigitalOcean" and .workerScopedPool == $pool)}') ||
    return 1
  schedule=$(readComputeTable computeSchedules | jq -ce '
    [.[] | select(.module == "computeLauncher")] | select(length == 1) | .[0] |
    {job,generation} | select(all(.[]; type == "string" and length > 0))') || return 1
  observation=$(convexCli data _scheduled_functions --limit 100 --format jsonArray |
    jq -sce 'if length == 0 then [] else select(length == 1 and (.[0] | type == "array")) | .[0] end' |
    jq -ce --argjson schedule "$schedule" -f ci/compute-wake.jq) || return 1
  jq -cn --argjson preparation "$preparation" --argjson observed "$observation" '
    $preparation + {scheduled: $observed.verified, schedulerReadback: $observed}'
}
# A job that has already succeeded was replaced as the reads went on: read all three again, at most 3 times. Any other
# state of the job (failed, canceled, absent, or another name or generation) fails at once.
app=$(readApp)
for reread in 1 2 3; do
  jq -e '.scheduled == false and .schedulerReadback.state == "success" and .schedulerReadback.nameMatches and
    .schedulerReadback.generationMatches' <<<"$app" >/dev/null || break
  app=$(readApp)
done
unset reread
jq -en --argjson app "$app" '{application:$app}, ($app.active and $app.scheduled)' |
  jq -ce 'if type == "boolean" then select(.) else . end'
