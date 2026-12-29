#!/usr/bin/env bash
# Call the verification router with fixed synthetic events. No external programs can authenticate.
set -euo pipefail
router=$PWD/ci/compute-dispatch.sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/bin"
cat > "$work/bin/jive-organization" <<'STUB'
#!/usr/bin/env bash
[[ "$*" == "cicd deploy" ]] || exit 91
[[ -z ${COMPUTE_CHECK_ACCOUNT+x}${COMPUTE_CHECK_REGION+x}${COMPUTE_CHECK_APPROVED+x}${COMPUTE_CHECK_TEMPORARY+x}${COMPUTE_PROOF_MODE+x} ]] || exit 93
echo normal-deploy
STUB
cat > "$work/bin/bun" <<'STUB'
#!/usr/bin/env bash
touch "$COMPUTE_FIXTURE_AUTH_ATTEMPT"
# With a fixture key, sign in and provision as the pinned CLI, reporting the key on every channel the router must silence.
[[ -n ${COMPUTE_FIXTURE_KEY:-} && "$1 $2" == "x @jive-sh/jive@0.15.1" ]] || exit 92
echo "diagnostic $COMPUTE_FIXTURE_KEY" >&2
echo "summary $COMPUTE_FIXTURE_KEY" >> "$GITHUB_STEP_SUMMARY"
case "$3 $4 $5" in
  "login --cicd ") ;;
  "provision convex-deployment jive-sh")
    jq -cn --arg key "$COMPUTE_FIXTURE_KEY" '{hosting:"managed",url:"https://fiery-rat-314.convex.cloud",deployKey:$key}' ;;
  *) exit 92 ;;
esac
STUB
chmod +x "$work/bin/"{bun,jive-organization}
export PATH="$work/bin:$PATH"
export GITHUB_EVENT_PATH="$work/event.json"
export COMPUTE_FIXTURE_AUTH_ATTEMPT="$work/auth-attempted"
export COMPUTE_CHECK_ACCOUNT=stale COMPUTE_CHECK_REGION=stale COMPUTE_CHECK_APPROVED=stale COMPUTE_CHECK_TEMPORARY=stale COMPUTE_PROOF_MODE=stale

[[ $(GITHUB_EVENT_NAME=push bash "$router") == normal-deploy ]]
echo '{"inputs":{"compute_mode":"normal","package":"","version":"","expected_head":""}}' > "$GITHUB_EVENT_PATH"
[[ $(GITHUB_EVENT_NAME=workflow_dispatch bash "$router") == normal-deploy ]]

context='{"provider":"Github","repository":{"owner":"jive-sh","name":"organization"},"sourceBranch":"main","sourceCommitSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","event":{"type":"DIRECT_WORKFLOW_RUN"}}'
# Dispatch an event as the trusted main deploy job. Assignments after the expectation replace that job's values.
stopped() {
  printf '%s\n' "$1" > "$GITHUB_EVENT_PATH"
  local expectation=${2:-} output
  shift $(( $# < 2 ? $# : 2 ))
  if output=$(env RUNNER_TEMP="$work" GITHUB_STEP_SUMMARY="$work/summary" GITHUB_EVENT_NAME=workflow_dispatch GITHUB_ACTIONS=true GITHUB_REPOSITORY=jive-sh/organization \
      GITHUB_REPOSITORY_ID=1477074706 GITHUB_WORKFLOW_REF=jive-sh/organization/.github/workflows/pipeline.yml@refs/heads/main \
      GITHUB_REF=refs/heads/main GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=1 \
      RUNNER_ENVIRONMENT=github-hosted JIVE_DEPLOY_ENVIRONMENT=Production \
      ACTIONS_ID_TOKEN_REQUEST_URL=https://example.actions.githubusercontent.com/mock \
      ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture JIVE_PIPELINE_CONTEXT="$context" "$@" \
      bash "$router" 2>&1); then
    echo "Expected the synthetic dispatch to stop before provisioning" >&2
    exit 1
  fi
  [[ $output != *normal-deploy* ]]
  routerOutput=$output
  if [[ $expectation == expect-stub ]]; then
    [[ -e $COMPUTE_FIXTURE_AUTH_ATTEMPT ]]
    rm "$COMPUTE_FIXTURE_AUTH_ATTEMPT"
  else
    [[ ! -e $COMPUTE_FIXTURE_AUTH_ATTEMPT ]]
  fi
}

stopped '{"inputs":{"compute_mode":"unexpected"}}'
stopped '{"inputs":{"compute_mode":"normal","compute_approval":"jive-compute-test"}}'
stopped '{"inputs":{"compute_mode":"readback","compute_head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","compute_approval":"jive-compute-test"}}'
stopped '{"inputs":{"compute_mode":"drain","compute_head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compute_approval":"jive-compute-test","package":"jive-connector-digitalocean","version":"0.3.0"}}'
stopped '{"inputs":{"compute_mode":"proof-temporary","compute_head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compute_approval":"wrong-pool"}}'
stopped '{"inputs":{"compute_mode":"normal\n"}}'
stopped '{"inputs":{"compute_mode":"normal","compute_price":"standard-50gib-max-750-cents"}}'
paid='{"inputs":{"compute_mode":"proof-temporary","compute_head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compute_approval":"jive-compute-test"}}'
for changed in '.compute_mode="proof-unknown"' '.compute_price="standard-50gib-max-751-cents"' \
  '.compute_team="sibling"' '.compute_region="nyc2"' '.compute_inventory="{}"' '.compute_cleanup_run="1"' \
  '.compute_head="$(exit 0)"' '.compute_approval=["jive-compute-test"]'; do
  stopped "$(jq -c ".inputs |= ($changed)" <<<"$paid")"
done

# Use the actual policy and installed package metadata. The login stub always fails before provisioning.
(
  trap - EXIT
  mkdir -p "$work/repo/ci"
  cp package.json "$work/repo/"
  for dir in node_modules/{@jive-sh/workflow-platform,jive-abstract-organization,jive-connector-digitalocean,jive-resource-provider-compute} \
    node_modules/jive-agentic-workflow-{skill-refinement,command-doc-maintenance,comment-answering,compute-check}; do
    mkdir -p "$work/repo/$dir"
    cp "$dir/package.json" "$work/repo/$dir/"
  done
  connector=node_modules/jive-connector-digitalocean/node_modules/jive-abstract-connector
  [[ -d $connector ]] || connector=node_modules/jive-abstract-connector
  mkdir -p "$work/repo/node_modules/jive-connector-digitalocean/node_modules/jive-abstract-connector"
  cp "$connector/package.json" "$work/repo/node_modules/jive-connector-digitalocean/node_modules/jive-abstract-connector/"
  provider=node_modules/jive-resource-provider-compute/node_modules/jive-abstract-resource-provider
  [[ -d $provider ]] || provider=node_modules/jive-abstract-resource-provider
  mkdir -p "$work/repo/node_modules/jive-resource-provider-compute/node_modules/jive-abstract-resource-provider"
  cp "$provider/package.json" "$work/repo/node_modules/jive-resource-provider-compute/node_modules/jive-abstract-resource-provider/"
  cd "$work/repo"
  stopped "$paid"
  stopped "$(jq -c '.inputs.compute_mode="proof-reserved"' <<<"$paid")"
  readback=$(jq -c '.inputs.compute_mode="readback"' <<<"$paid")
  check=$(jq -c '.inputs.compute_mode="check"' <<<"$paid")
  stopped "$readback" expect-stub
  stopped "$check" expect-stub
  # Every part of the trusted job's identity stops a check before sign-in.
  for changed in GITHUB_ACTIONS=false GITHUB_REPOSITORY=jive-sh/other GITHUB_REPOSITORY_ID=1 \
    GITHUB_WORKFLOW_REF=jive-sh/organization/.github/workflows/other.yml@refs/heads/main GITHUB_REF=refs/heads/other \
    GITHUB_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb GITHUB_RUN_ID=latest GITHUB_RUN_ATTEMPT=2 RUNNER_ENVIRONMENT=self-hosted \
    JIVE_DEPLOY_ENVIRONMENT=Preview ACTIONS_ID_TOKEN_REQUEST_URL=https://example.com/mock ACTIONS_ID_TOKEN_REQUEST_TOKEN=; do
    stopped "$check" - "$changed"
  done
  for changed in '.provider="Gitlab"' '.repository.name="other"' '.sourceBranch="other"' \
    '.sourceCommitSha="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"' '.event.type="PULL_REQUEST"'; do
    stopped "$check" - JIVE_PIPELINE_CONTEXT="$(jq -c "$changed" <<<"$context")"
  done
  # So does every input but the reviewed head and the test pool.
  for changed in '.compute_head="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"' 'del(.compute_head)' '.compute_approval="wrong-pool"' \
    'del(.compute_approval)' '.expected_head="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' '.package="jive-connector-digitalocean"' \
    '.version="0.5.0"' '.compute_task="extra"'; do
    stopped "$(jq -c ".inputs |= ($changed)" <<<"$check")"
  done
  # An installed package of another version, under another name or not there at all stops it, whichever of them it is.
  installed=0
  while read -r manifest; do
    cp "$manifest" "$work/installed.json"
    for dispatched in "$readback" "$check"; do
      for changed in '.version="0.0.1"' '.name="another"'; do
        jq "$changed" "$work/installed.json" > "$manifest"
        stopped "$dispatched"
      done
      rm "$manifest"
      stopped "$dispatched"
    done
    cp "$work/installed.json" "$manifest"
    installed=$((installed + 1))
  done < <(find node_modules -name package.json | sort)
  [[ $installed == 10 ]]
  # So does a pin that isn't what is installed, and one that is no version but a range.
  cp package.json "$work/package.json"
  for changed in '.dependencies["jive-abstract-organization"]="0.0.1"' '.dependencies["jive-abstract-organization"] |= "^" + .' \
    'del(.dependencies["jive-abstract-organization"])' '.jive.organization.namedResources=[]' \
    '.jive.cicd={}' '.scripts["jive:cicd:get-config"]="jive-organization cicd get-config"' \
    '.scripts["jive:cicd:build:plan"]="echo ok"' '.scripts["jive:cicd:deploy:plan"]="echo ok"'; do
    jq "$changed" "$work/package.json" > package.json
    stopped "$readback"
    stopped "$check"
  done
  cp "$work/package.json" package.json
  stopped "$readback" expect-stub
  # The key is masked before anything else is printed. What the CLI prints, on any channel, reaches neither the log
  # nor the summary, here up to the first step after provisioning, which this repository lacks.
  key='prod:fiery-rat-314|fixture%secret'
  : > "$work/summary"
  stopped "$check" expect-stub COMPUTE_FIXTURE_KEY="$key"
  [[ $routerOutput == "::add-mask::prod:fiery-rat-314|fixture%25secret" && ! -s $work/summary ]]
)
# A push deploys before reading any input, so it never requests a computeCheck task.
echo '{"inputs":{"compute_mode":"check","compute_head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compute_approval":"jive-compute-test"}}' > "$GITHUB_EVENT_PATH"
[[ $(GITHUB_EVENT_NAME=push bash "$router") == normal-deploy && ! -e $COMPUTE_FIXTURE_AUTH_ATTEMPT ]]
grep -Eq '^ +options: \[normal, readback, check\]$' .github/workflows/pipeline.yml

# The selected row supplies the raw ID. A sibling on this team blocks even when expired.
account() { jq -ser --arg id installed -f ci/compute-account.jq; }
roster='[{"account":{"id":"other"},"connection":"first","expiresAt":null},
  {"account":{"id":"team-1"},"connection":"installed","expiresAt":null}]'
[[ $(account <<<"$roster") == team-1 ]]
for changed in '.[1].connection="sibling"' '.[1].account.id="unsafe\n"' \
  'del(.[1].expiresAt)' '.[0].connection="installed"' '.[0].account.id="team-1" | .[0].expiresAt=1' \
  '. + [{}]' '.,.'; do
  if jq -c "$changed" <<<"$roster" | account >/dev/null; then exit 1; fi
done
echo "Compute dispatch preserves regular deployment and rejects invalid requests and ambiguous teams."

expired=$(jq -c '.[1].expiresAt=1' <<<"$roster")
[[ $(account <<<"$expired") == team-1 ]]

# The managed scheduler may report a .js path even when the typed reference omits it.
schedule='{"job":"expected","generation":"current"}'
wake='{"_id":"expected","name":"computeLauncher.js:wake","state":{"kind":"pending"},"args":[{"generation":"current"}]}'
wakeObservation() {
  jq -ce --argjson schedule "$schedule" -f ci/compute-wake.jq
}
wakeObservation <<<"[$wake]" | jq -e '.verified' >/dev/null
for changed in '.state.kind="failed"' '.args[0].generation="previous"' '.name="another:wake"' '._id="other"'; do
  changedWake=$(jq -c "$changed" <<<"$wake")
  wakeObservation <<<"[$changedWake]" | jq -e '.verified == false' >/dev/null
done

# The computeCheck task, against a Convex CLI stand-in that answers each call from its scenario and fails any other.
task=$work/task
mkdir -p "$task/node_modules/.bin" "$task/home"
cp -R ci package.json "$task/"
printf '#!/usr/bin/env bash\n' > "$work/bin/sleep"
cat > "$task/node_modules/.bin/convex" <<'STUB'
#!/usr/bin/env bash
scenario=$(cat "$HOME/scenario")
printf '%s\n' "$*" >> "$HOME/calls"
now=$(cat "$HOME/now")
worker=jive-compute-test/computecheck-0123456789abcdef
result=succeeded
[[ $scenario == checked ]] ||
  result="not started: refreshing the sign-in failed: the account's sign-in is no longer accepted; sign in again"
launch=$(jq -cn --arg worker "$worker" --arg result "$result" --argjson now "$now" '
  {worker:$worker,workflow:"computeCheck",state:"ended",result:$result,
   exitCode:(if $result == "succeeded" then 0 else null end),startedAt:$now,endedAt:$now}')
case "$*" in
  'run workflows:counts {"workflow":"computeCheck"}')
    jq -cn --argjson queued "$([[ $scenario == busy ]] && echo 1 || echo 0)" \
      '{lines:[{line:"toOnMachine",tasks:$queued}],steps:[{step:"onMachine",tasks:0}]}' ;;
  'run computeProof:activeWorkers {"proofOnly":false}') echo '[]' ;;
  'run --component computeDigitalOcean records:inPool {"organization":"jive-sh","pool":"jive-compute-test"}') echo '[]' ;;
  'run --component computeDigitalOcean connection:forOrganization {"organization":"jive-sh"}')
    jq -cn --arg status "$([[ $scenario == checked ]] && echo Connected || echo SignInExpired)" \
      '[{connection:"jd77bzafvry012w90k8majqqed8ke9j3",account:{id:"team-1"},expiresAt:1,resources:[],status:{_tag:$status}}]' ;;
  'run workflows:createTask {"workflow":"computeCheck","event":"request","fields":{"requestedBy":"7-1"}}') echo '"task-1"' ;;
  'run workflows:task {"workflow":"computeCheck","task":"task-1"}')
    jq -cn --argjson launch "$launch" '{id:"task-1",workflow:"computeCheck",fields:{requestedBy:"7-1"},files:[],places:[],stepRuns:[]} |
      if $launch.result == "succeeded" then
        .endedAs = "checked" | .fields.machine = $launch.worker | .files = [{name:"machine.json"}] |
        .stepRuns = [{step:"onMachine",status:"ended",endState:"checked",worker:("compute:" + $launch.worker),
          startedAt:$launch.startedAt,endedAt:$launch.endedAt,note:"ran on the fixture"}]
      else . end' ;;
  'data computeLaunches --limit 20 --format jsonArray') echo "[$launch]" ;;
  "run computeLauncher:launched {\"worker\":\"$worker\"}") echo "$launch" ;;
  "run --component computeDigitalOcean records:find {\"organization\":\"jive-sh\",\"worker\":\"$worker\"}")
    jq -cn --argjson launch "$launch" 'if $launch.result == "succeeded" then
      {worker:$launch.worker,state:"succeeded",exitCode:0,machineRemovedAt:$launch.endedAt} else null end' ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$work/bin/sleep" "$task/node_modules/.bin/convex"
runTask() {
  printf '%s\n' "$1" > "$task/home/scenario"
  : > "$task/home/calls"
  # Every record of the scenario is from one moment after the request, however slowly the script starts.
  echo $(( $(date +%s%3N) + 60000 )) > "$task/home/now"
  (cd "$task" && env -i PATH="$PATH" HOME="$task/home" GITHUB_ACTIONS=true GITHUB_REPOSITORY=jive-sh/organization \
    GITHUB_REPOSITORY_ID=1477074706 GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=workflow_dispatch \
    GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_RUN_ID=7 GITHUB_RUN_ATTEMPT=1 COMPUTE_CHECK_APPROVED=jive-compute-test \
    COMPUTE_CHECK_ACCOUNT=team-1 CONVEX_DEPLOY_KEY='prod:fiery-rat-314|fixture' \
    ACTIONS_ID_TOKEN_REQUEST_URL=https://example.actions.githubusercontent.com/mock ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture \
    bash ci/compute-check-task.sh 2>/dev/null)
}
# Success: the task ends checked, its machine is confirmed removed, and the pool is idle again.
output=$(runTask checked)
[[ $(grep -nm1 workflows:counts "$task/home/calls") == 1:* && $(tail -n 1 <<<"$output") == true ]]
grep -qx '{"task":"task-1"}' <<<"$output"
grep '"outcome"' <<<"$output" | jq -e '.outcome == "checked" and .machine == "jive-compute-test/computecheck-0123456789abcdef" and
  .removal.launch == {state:"ended",result:"succeeded",exitCode:0,startedAt:.removal.launch.startedAt,endedAt:.removal.launch.endedAt} and
  .removal.machine.removed and .step.endState == "checked" and .signIn == "Connected" and
  all(.seconds[]; type == "number" and . >= 0)' >/dev/null
# A failed renewal: the launch never reached a machine, and its reason is shown in the connector's own words.
if output=$(runTask renewal); then exit 1; fi
grep '"outcome"' <<<"$output" | jq -e '.outcome == "notStarted" and .launches == [{worker:"jive-compute-test/computecheck-0123456789abcdef",
  state:"ended",result:"not started: refreshing the sign-in failed: the account'"'"'s sign-in is no longer accepted; sign in again",
  exitCode:null}] and .removal.machine == {created:false,removed:false} and .signIn == "SignInExpired" and .step == null' >/dev/null
# A queued task or a live machine in the pool stops the check before it requests anything.
if runTask busy >/dev/null; then exit 1; fi
if grep -q workflows:createTask "$task/home/calls"; then exit 1; fi
echo "Compute check task reports its outcome, timings, launch reasons and machine removal."
