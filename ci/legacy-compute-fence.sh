#!/usr/bin/env bash
# Trusted deploy job only. All calls below are Convex metadata or database reads.
set +x
set -euo pipefail
[[ $# == 1 && ( $1 == --before || $1 == --require-idle ) ]] || exit 1
mode=$1
pool=jive-compute-test
id=jd77bzafvry012w90k8majqqed8ke9j3
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REPOSITORY:-} == jive-sh/organization &&
   ${GITHUB_REPOSITORY_ID:-} == 1477074706 && ${GITHUB_REF:-} == refs/heads/main &&
   ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ &&
   ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ &&
   ${COMPUTE_CHECK_APPROVED:-} == "$pool" && -n ${COMPUTE_CHECK_ACCOUNT:-} &&
   ${CONVEX_DEPLOY_KEY:-} == prod:fiery-rat-314\|?* &&
   ${ACTIONS_ID_TOKEN_REQUEST_URL:-} == https://*.actions.githubusercontent.com/* &&
   -n ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]] || exit 1
jq -e --arg id "$id" --arg pool "$pool" '
  .jive.organization | .name == "jive-sh" and .resources == [
    {workflow:"computeCheck",resource:"machines",connection:("computeDigitalOcean:" + $id),instance:$pool}
  ]' package.json >/dev/null

unset CONVEX_SELF_HOSTED_URL CONVEX_SELF_HOSTED_ADMIN_KEY
export CONVEX_DEPLOYMENT=""
convex() { timeout -k 5s 35s node_modules/.bin/convex "$@"; }
convex function-spec | jq -e --arg mode "$mode" '
  def named($name; $kind): [.functions[] | select(.functionType == $kind and .visibility.kind == "internal" and
    (.identifier | sub("\\.js:"; ":")) == ("computeLauncher:" + $name))] | length;
  .url == "https://fiery-rat-314.convex.cloud" and
    named("plans"; "Query") == 1 and named("recordStart"; "Mutation") == 1 and named("check"; "Action") == 1 and
    named("legacyFence"; "Query") == (if $mode == "--before" then 0 else 1 end)' >/dev/null

attachment() {
  convex run --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}' |
    jq -se --arg id "$id" --arg team "$COMPUTE_CHECK_ACCOUNT" '
      length == 1 and (.[0] | type == "array" and
        all(.[]; (.account.id | type == "string" and length > 0) and (.connection | type == "string" and length > 0)) and
        [.[] | select(.account.id == $team) | .connection] == [$id] and
        [.[] | select(.connection == $id) | .account.id] == [$team])' >/dev/null
}

# plans resolves the stored workflow/resource binding via .unique(), checks the declared type and
# attachment, and returns the connector-local ID. Do not print the plan, grants or worker records.
snapshot() {
  attachment || return 1
  convex run computeLauncher:plans '{}' || return 1
  if [[ $mode == --require-idle ]]; then
    convex run computeLauncher:legacyFence '{}' || return 1
    convex run --component computeDigitalOcean --inline-query '
      const rows = await ctx.db.query("workers").withIndex("by_organization_and_worker", q =>
        q.eq("organization", "jive-sh").gte("worker", "jive-compute-test/").lt("worker", "jive-compute-test0")).collect()
      return rows.map(({ worker, account, caller, state, endedAt, machineRemovedAt }) =>
        ({ worker, account, caller, state, endedAt, machineRemovedAt }))' || return 1
  fi
  attachment || return 1
}

# A failure, incomplete stream or changing snapshot invalidates this attempt. Rerun under the same fence.
capture() {
  snapshot | jq -sce --arg mode "$mode" --arg pool "$pool" --arg id "$id" \
    --arg team "$COMPUTE_CHECK_ACCOUNT" -f ci/legacy-compute-idle.jq
}
first=$(capture)
if [[ $mode == --require-idle ]]; then
  sleep 5
  second=$(capture)
  [[ $first == "$second" ]] || { echo "::error::Legacy state changed during readback"; exit 1; }
fi
receipt=$(jq -ce 'del(.inventory)' <<<"$first")
printf '%s %s %s %s\n' "$(date -u +%FT%TZ)" "$GITHUB_SHA" "$mode" "$receipt" | tee -a "$GITHUB_STEP_SUMMARY"
