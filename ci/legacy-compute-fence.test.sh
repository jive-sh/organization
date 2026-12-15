#!/usr/bin/env bash
# GitHub audit only. Exercise the entire reader in an isolated directory with no real CLI or key.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/node_modules/.bin" "$work/ci"
cp package.json "$work/"
cp ci/legacy-compute-{fence.sh,idle.jq} ci/compute-convex.sh "$work/ci/"
cd "$work"
cat > node_modules/.bin/convex <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
id=jd77bzafvry012w90k8majqqed8ke9j3
pool=jive-compute-test
worker=$pool/one
scenario=$(cat scenario)
case "$*" in
  function-spec)
    jq -n --arg scenario "$scenario" '{
      url:"https://fiery-rat-314.convex.cloud",
      functions: ([{identifier:"computeLauncher.js:plans",functionType:"Query"},
                   {identifier:"computeLauncher.js:recordStart",functionType:"Mutation"},
                   {identifier:"computeLauncher.js:check",functionType:"Action"}] +
        (if $scenario == "old" then [] else [{identifier:"computeLauncher.js:legacyFence",functionType:"Query"}] end)
        | map(.visibility = {kind:"internal"}))}' ;;
  "run --component computeDigitalOcean connection:forOrganization "*)
    jq -n --arg id "$id" --arg s "$scenario" '
      [{connection:$id,account:{id:"team"}},{connection:"other",account:{id:"other"}}] |
      if $s == "duplicate" then .[1].account.id = "team" | .[1].expiresAt = 1 else . end' ;;
  "run computeLauncher:plans {}")
    jq -n --arg id "$id" --arg pool "$pool" --arg s "$scenario" '
      [{workflow:"computeCheck",resource:"machines",pool:$pool,connection:$id,status:"ready",live:[],
        counts:{lines:[{tasks:0}],steps:[{tasks:0}]}}] |
      if $s == "rebound" then .[0].connection="other"
      elif $s == "queued" then .[0].counts.lines[0].tasks=1
      elif $s == "acquired" then .[0].counts.steps[0].tasks=1 else . end' ;;
  "run computeLauncher:legacyFence {}")
    jq -n --arg worker "$worker" --arg id "$id" --arg pool "$pool" --arg s "$scenario" '
      {organization:"jive-sh",fencedPool:$pool,active:($s == "reserved"),
        launches:[{worker:$worker,connection:$id,holder:"workflow:computeCheck",workflow:"computeCheck",
          resource:"machines",state:"ended",endedAt:2,refused:false}]} |
      if $s == "ambiguous" then .launches += .launches
      elif $s == "orphan" then .launches=[]
      elif $s == "wrong-id" then .launches[0].connection="other" else . end' ;;
  'run --component computeDigitalOcean records:inPool {"organization":"jive-sh","pool":"jive-compute-test"}')
    jq -n --arg worker "$worker" --arg s "$scenario" '
      [{worker:$worker,account:"team",caller:{organization:"jive-sh",holder:"workflow:computeCheck"},
        state:"succeeded",endedAt:2,machineRemovedAt:3}] |
      if $s == "missing" then []
      elif $s == "foreign" then .[0].account="other"
      elif $s == "sibling" then .[0].caller.holder="workflow:other"
      elif $s == "pending" then .[0].machineRemovedAt=null else . end' ;;
  *) exit 2 ;;
esac
FAKE
chmod +x node_modules/.bin/convex
readback() {
  printf "%s\n" "$1" >scenario
  env -i PATH="$PATH" GITHUB_ACTIONS=true GITHUB_REPOSITORY=jive-sh/organization \
    GITHUB_REPOSITORY_ID=1477074706 GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=workflow_dispatch \
    GITHUB_SHA=0123456789012345678901234567890123456789 GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=1 \
    COMPUTE_CHECK_APPROVED=jive-compute-test COMPUTE_CHECK_ACCOUNT=team CONVEX_DEPLOY_KEY='prod:fiery-rat-314|fixture' \
    ACTIONS_ID_TOKEN_REQUEST_URL=https://test.actions.githubusercontent.com/oidc ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture \
    GITHUB_STEP_SUMMARY="$work/summary" bash ci/legacy-compute-fence.sh "$2"
}
readback old --before
readback idle --require-idle
for scenario in old duplicate rebound queued acquired reserved ambiguous orphan wrong-id missing foreign sibling pending; do
  if readback "$scenario" --require-idle 2>/dev/null; then echo "Accepted $scenario"; exit 1; fi
done
[[ $(wc -l <summary) == 2 ]]
if grep -Eq 'fixture|/one|workflow:computeCheck' summary; then exit 1; fi
