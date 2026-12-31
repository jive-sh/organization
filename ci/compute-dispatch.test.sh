#!/usr/bin/env bash
# Call the verification router with fixed synthetic events. No external programs can authenticate.
set -Eeuo pipefail
# A check that fails says where, and from where it was called, instead of ending the test silently.
trap 'echo "compute-dispatch.test.sh: the check at line $LINENO failed (called from lines ${BASH_LINENO[*]})" >&2' ERR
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
  warm=$(jq -c '.inputs.compute_mode="warm"' <<<"$paid")
  stopped "$readback" expect-stub
  stopped "$check" expect-stub
  stopped "$warm" expect-stub
  # The mirror proof takes a region and the GitHub connection its source is read through; no other mode takes either.
  mirror=$(jq -c '.inputs.compute_mode="mirror" | .inputs.compute_region="nyc2" | .inputs.compute_source="k17aaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' <<<"$paid")
  stopped "$mirror" expect-stub
  for changed in 'del(.compute_region)' '.compute_region=""' '.compute_region="nyc 2"' '.compute_region="nyc2\n"' 'del(.compute_source)' \
    '.compute_source="github:k17aaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' '.compute_source="short"' '.compute_source="K17AAAAAAAAAAAAAAAAAAAAAAAAAAAAA"'; do
    stopped "$(jq -c ".inputs |= ($changed)" <<<"$mirror")"
  done
  for other in "$readback" "$check" "$warm"; do
    stopped "$(jq -c '.inputs.compute_region="nyc2"' <<<"$other")"
    stopped "$(jq -c '.inputs.compute_source="k17aaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' <<<"$other")"
  done
  # Every part of the trusted job's identity stops a check before sign-in.
  for changed in GITHUB_ACTIONS=false GITHUB_REPOSITORY=jive-sh/other GITHUB_REPOSITORY_ID=1 \
    GITHUB_WORKFLOW_REF=jive-sh/organization/.github/workflows/other.yml@refs/heads/main GITHUB_REF=refs/heads/other \
    GITHUB_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb GITHUB_RUN_ID=latest GITHUB_RUN_ATTEMPT=2 RUNNER_ENVIRONMENT=self-hosted \
    JIVE_DEPLOY_ENVIRONMENT=Preview ACTIONS_ID_TOKEN_REQUEST_URL=https://example.com/mock ACTIONS_ID_TOKEN_REQUEST_TOKEN=; do
    stopped "$check" - "$changed"
    stopped "$warm" - "$changed"
  done
  for changed in '.provider="Gitlab"' '.repository.name="other"' '.sourceBranch="other"' \
    '.sourceCommitSha="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"' '.event.type="PULL_REQUEST"'; do
    stopped "$check" - JIVE_PIPELINE_CONTEXT="$(jq -c "$changed" <<<"$context")"
    stopped "$warm" - JIVE_PIPELINE_CONTEXT="$(jq -c "$changed" <<<"$context")"
  done
  # So does every input but the reviewed head and the test pool.
  for changed in '.compute_head="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"' 'del(.compute_head)' '.compute_approval="wrong-pool"' \
    'del(.compute_approval)' '.expected_head="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' '.package="jive-connector-digitalocean"' \
    '.version="0.5.0"' '.compute_task="extra"'; do
    stopped "$(jq -c ".inputs |= ($changed)" <<<"$check")"
    stopped "$(jq -c ".inputs |= ($changed)" <<<"$warm")"
  done
  # An installed package of another version, under another name or not there at all stops it, whichever of them it is.
  installed=0
  while read -r manifest; do
    cp "$manifest" "$work/installed.json"
    for dispatched in "$readback" "$check" "$warm"; do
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
    stopped "$warm"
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
# A push deploys before reading any input, so it never requests a computeCheck task or begins a computeAlwaysCheck lease.
for mode in check warm; do
  jq -cn --arg mode "$mode" '{inputs:{compute_mode:$mode,compute_head:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",compute_approval:"jive-compute-test"}}' > "$GITHUB_EVENT_PATH"
  [[ $(GITHUB_EVENT_NAME=push bash "$router") == normal-deploy && ! -e $COMPUTE_FIXTURE_AUTH_ATTEMPT ]]
done
grep -Eq '^ +options: \[normal, readback, check, warm, mirror\]$' .github/workflows/pipeline.yml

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

# The readback, against a Convex CLI stand-in whose wake job is replaced as it reads. Its scenario says what the job the
# scheduler row names is at each read: "replaced" succeeded at the first read and is pending at the next, as a wake that
# ran between the reads leaves it; "succeeded" stays succeeded; "failed" and "absent" are no race.
readback=$work/readback
mkdir -p "$readback/node_modules/.bin" "$readback/home"
cp -R ci package.json "$readback/"
cat > "$readback/node_modules/.bin/convex" <<'STUB'
#!/usr/bin/env bash
scenario=$(cat "$HOME/scenario")
reads=$(cat "$HOME/reads")
connection=$(jq -r '.jive.organization.namedResources[] | select(.name == "computeCheckWorkers") | .connection' package.json)
case "$*" in
  'data resourceBindings --limit 1000 --format jsonArray')
    jq -cn --arg c "$connection" '[{workflow:"computeCheck"},{workflow:"computeMountCheck"}] |
      map(. + {resource:"machines",connection:$c,instance:"jive-compute-test",provider:"compute",type:"worker"})' ;;
  'run workflows:workflow {"workflow":"computeCheck"}') echo '{"graph":{"resources":{"machines":{"provider":"compute","type":"worker","permissions":["run"]}}}}' ;;
  'run workflows:workflow {"workflow":"computeMountCheck"}')
    echo '{"graph":{"resources":{"machines":{"provider":"compute","type":"worker","permissions":["run"]},"inputs":{"provider":"compute","type":"filesystem","permissions":["mount"]}}}}' ;;
  'run computeLauncher:releaseReadback {}')
    echo $((reads + 1)) > "$HOME/reads"
    echo '{"active":true,"scheduled":false,"preparations":1,"legacyBindings":0,"filesystemBindings":0,"workerBindings":1}' ;;
  'data computeSchedules --limit 1000 --format jsonArray')
    job=job-$reads
    [[ $scenario == absent ]] && job=job-gone
    jq -cn --arg job "$job" '[{module:"computeLauncher",job:$job,generation:"current"}]' ;;
  'data _scheduled_functions --limit 100 --format jsonArray')
    kind=success
    [[ $scenario == replaced && $reads -ge 2 ]] && kind=pending
    [[ $scenario == failed ]] && kind=failed
    jq -cn --arg job "job-$reads" --arg kind "$kind" '[{_id:$job,name:"computeLauncher:wake",args:[{generation:"current"}],state:{kind:$kind}}]' ;;
  'run --component computeDigitalOcean connection:forOrganization {"organization":"jive-sh"}')
    jq -cn --arg c "${connection#*:}" '[{connection:$c,account:{id:"team-1"},expiresAt:1,
      resources:[{provider:"compute",resourceType:"worker"},{provider:"compute",resourceType:"filesystem"}]}]' ;;
  'data grants --component computeDigitalOcean --limit 1000 --format jsonArray') echo '[]' ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$readback/node_modules/.bin/convex"
# Runs the readback in `$1`'s scenario and answers how many times it read the launcher's readback.
readbackRun() {
  printf '%s\n' "$1" > "$readback/home/scenario"
  echo 0 > "$readback/home/reads"
  (cd "$readback" && env -i PATH="$PATH" HOME="$readback/home" GITHUB_ACTIONS=true GITHUB_REPOSITORY=jive-sh/organization \
    GITHUB_REPOSITORY_ID=1477074706 GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=workflow_dispatch \
    GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_RUN_ID=7 GITHUB_RUN_ATTEMPT=1 COMPUTE_CHECK_APPROVED=jive-compute-test \
    COMPUTE_CHECK_ACCOUNT=team-1 CONVEX_DEPLOY_KEY='prod:fiery-rat-314|fixture' \
    ACTIONS_ID_TOKEN_REQUEST_URL=https://example.actions.githubusercontent.com/mock ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture \
    bash ci/compute-readback.sh > "$readback/home/output" 2>/dev/null)
}
readsOf() { cat "$readback/home/reads"; }
# A wake that replaced its job between the reads: the readback reads again and passes, reporting the job now scheduled.
readbackRun replaced
[[ $(readsOf) == 2 ]]
head -n 1 "$readback/home/output" | jq -e '.application.scheduled and .application.schedulerReadback.state == "pending"' >/dev/null
# A job that stays succeeded is read 3 more times, and then the readback fails, naming it.
if readbackRun succeeded; then exit 1; fi
[[ $(readsOf) == 4 ]]
head -n 1 "$readback/home/output" | jq -e '(.application.scheduled | not) and .application.schedulerReadback.state == "success"' >/dev/null
# A failed job, or a row naming a job the scheduler doesn't have, fails at once.
for scenario in failed absent; do
  if readbackRun "$scenario"; then exit 1; fi
  [[ $(readsOf) == 1 ]]
done

# The computeCheck tasks, against a Convex CLI stand-in that plays its scenario out on a clock of its own: `sleep` moves
# the clock and `date` reads it. It answers each call from the scenario as it stands at that moment and fails any other.
task=$work/task
mkdir -p "$task/node_modules/.bin" "$task/home"
cp -R ci package.json "$task/"
cat > "$work/bin/sleep" <<'STUB'
#!/usr/bin/env bash
[[ $1 =~ ^[0-9]+$ ]] || exit 1
echo $(( $(cat "$HOME/clock") + $1 * 1000 )) > "$HOME/clock"
STUB
cat > "$work/bin/date" <<'STUB'
#!/usr/bin/env bash
[[ "$*" == "+%s%3N" ]] || exit 1
cat "$HOME/clock"
STUB
# What the launcher and the connector hold at `$clock`, for the requests made so far and the machines drained so far.
# The first machine starts 40 seconds after the first request and runs it from 60 to 62 seconds; the second task runs on
# it 2 seconds after its request. A machine stops 121 seconds after its last task and is removed 4 seconds later.
cat > "$work/world.jq" <<'WORLD'
def s: . * 1000;
"jive-compute-test/computecheck-0123456789abcdef" as $w1 | "jive-compute-test/computecheck-fedcba9876543210" as $w2 |
(if $scenario == "unknownMachine" then "jive-compute-test/computecheck-aaaaaaaaaaaaaaaa" else $w1 end) as $ran |
$state.requests[0] as $r1 | $state.requests[1] as $r2 |
(if $scenario == "renewal" then [] else
  [{task: "task-1", worker: $ran, start: ($r1 + (60 | s)), end: ($r1 + (62 | s)), ok: true}] +
  (if $r2 == null then [] elif $scenario == "otherMachine" then
    [{task: "task-2", worker: $w2, start: ($r2 + (50 | s)), end: ($r2 + (52 | s)), ok: true}]
  else [{task: "task-2", worker: $ran, start: ($r2 + (2 | s)), end: ($r2 + (4 | s)), ok: ($scenario != "secondFailed")}] end)
end) as $runs |
(if $r1 == null then [] else [{worker: $w1, startedAt: ($r1 + (40 | s))}] end +
  (if $r2 != null and ($scenario == "otherMachine" or $scenario == "extraMachine") then [{worker: $w2, startedAt: ($r2 + (40 | s))}] else [] end)
) as $machines |
[$machines[] | . as $m |
  ([$runs[] | select(.worker == $m.worker) | .end] | max // $m.startedAt) as $lastWork |
  (if $scenario == "exit1" then 1 else 0 end) as $exit |
  ($state.drained[$m.worker]) as $drainedAt |
  (if $scenario == "stuck" then (if $drainedAt == null then null else $drainedAt + (10 | s) end)
    elif $scenario == "noIdle" then $lastWork + (5 | s) else $lastWork + (121 | s) end) as $stopAt |
  (if $stopAt == null or $scenario == "notRemoved" then null else $stopAt + (4 | s) end) as $removedAt |
  select($clock >= $m.startedAt) |
  if $scenario == "renewal" then
    {launch: {worker: $m.worker, workflow: "computeCheck", state: "ended", exitCode: null, startedAt: $m.startedAt, endedAt: $m.startedAt,
      result: "not started: refreshing the sign-in failed: the account's sign-in is no longer accepted; sign in again"}, record: null}
  else
    ($stopAt != null and $clock >= $stopAt) as $stopped | ($removedAt != null and $clock >= $removedAt) as $removed |
    {launch: ({worker: $m.worker, workflow: "computeCheck", startedAt: $m.startedAt} +
       if $removed then {state: "ended", exitCode: $exit, endedAt: $removedAt,
         result: (if $drainedAt != null then "drained by the compute check: the machine did not stop by itself"
           elif $exit == 0 then "succeeded" else "failed" end)}
       else {state: "running", result: null, exitCode: null, endedAt: null} end),
     record: {worker: $m.worker, caller: {organization: "jive-sh", holder: "workflow:computeCheck"},
       state: (if $stopped then (if $exit == 0 then "succeeded" else "failed" end) else "running" end),
       exitCode: (if $stopped then $exit else null end), endedAt: (if $stopped then $stopAt else null end),
       machineRemovedAt: (if $removed then $removedAt else null end)}}
  end
] as $live |
{
  launches: [$live[].launch],
  records: [$live[].record | select(. != null)],
  tasks: [range($state.requests | length) as $i | "task-\($i + 1)" as $id |
    ([$runs[] | select(.task == $id and $clock >= .start)] | map(
      ($clock >= .end) as $ended |
      {step: "onMachine", worker: ("compute:" + .worker), startedAt: .start, endedAt: (if $ended then .end else null end),
       status: (if $ended | not then "running" elif .ok then "ended" else "failed" end),
       endState: (if $ended and .ok then "checked" else null end),
       error: (if $ended and (.ok | not) then "a file read back from the organization differs from what was written" else null end),
       note: (if $ended and .ok then "ran on the fixture" else null end)})) as $stepRuns |
    {id: $id, workflow: "computeCheck", fields: {requestedBy: "7-1"}, files: [], places: [], stepRuns: $stepRuns} |
    if any($stepRuns[]; .endState == "checked") then
      .endedAs = "checked" | .fields.machine = ($stepRuns[0].worker | ltrimstr("compute:")) | .files = [{name: "machine.json"}]
    else . end]
}
WORLD
cat > "$task/node_modules/.bin/convex" <<'STUB'
#!/usr/bin/env bash
scenario=$(cat "$HOME/scenario")
printf '%s\n' "$*" >> "$HOME/calls"
clock=$(cat "$HOME/clock")
state=$(cat "$HOME/state")
world=$(jq -cn --arg scenario "$scenario" --argjson clock "$clock" --argjson state "$state" -f "$HOME/world.jq")
worker='"jive-compute-test/computecheck-[0-9a-f]{16}"'
case "$*" in
  'run workflows:counts {"workflow":"computeCheck"}')
    queued=0
    [[ $scenario == busy ]] && queued=1
    [[ $scenario == busyAfter ]] && queued=$(jq '.requests | length / 2 | floor' <<<"$state")
    jq -cn --argjson queued "$queued" '{lines:[{line:"toOnMachine",tasks:$queued}],steps:[{step:"onMachine",tasks:0}]}' ;;
  'run computeProof:activeWorkers {"proofOnly":false}') jq -c '[.launches[] | select(.state != "ended") | {worker}]' <<<"$world" ;;
  'run --component computeDigitalOcean records:inPool {"organization":"jive-sh","pool":"jive-compute-test"}')
    jq -c '[.records[] | select(.machineRemovedAt == null or .endedAt == null)]' <<<"$world" ;;
  'run --component computeDigitalOcean connection:forOrganization {"organization":"jive-sh"}')
    jq -cn --arg status "$([[ $scenario == renewal ]] && echo SignInExpired || echo Connected)" \
      '[{connection:"jd77bzafvry012w90k8majqqed8ke9j3",account:{id:"team-1"},expiresAt:1,resources:[],status:{_tag:$status}}]' ;;
  'run workflows:createTask {"workflow":"computeCheck","event":"request","fields":{"requestedBy":"7-1"}}')
    jq -c --argjson clock "$clock" '.requests += [$clock]' <<<"$state" > "$HOME/state"
    jq -cn --argjson state "$(cat "$HOME/state")" '"task-\($state.requests | length)"' ;;
  'run workflows:task {"workflow":"computeCheck","task":"task-'[12]'"}')
    jq -ce --argjson asked "$3" '.tasks[] | select(.id == $asked.task)' <<<"$world" ;;
  'data computeLaunches --limit 20 --format jsonArray') jq -c '.launches' <<<"$world" ;;
  'run computeLauncher:launched {"worker":'*'}')
    [[ $3 =~ ^\{\"worker\":$worker\}$ ]] || exit 1
    jq -c --argjson asked "$3" '[.launches[] | select(.worker == $asked.worker)] | first' <<<"$world" ;;
  'run --component computeDigitalOcean records:find {"organization":"jive-sh","worker":'*'}')
    [[ $5 =~ ^\{\"organization\":\"jive-sh\",\"worker\":$worker\}$ ]] || exit 1
    jq -c --argjson asked "$5" '[.records[] | select(.worker == $asked.worker)] | first' <<<"$world" ;;
  'run computeLauncher:settle {"worker":'*'}')
    [[ $3 =~ ^\{\"worker\":$worker,\"ended\":false,\"result\":\"drained\ by\ the\ compute\ check:\ the\ machine\ did\ not\ stop\ by\ itself\"\}$ ]] || exit 1
    jq -c --argjson asked "$3" --argjson clock "$clock" '.drained[$asked.worker] //= $clock' <<<"$state" > "$HOME/state"
    echo null ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$work/bin/sleep" "$work/bin/date" "$task/node_modules/.bin/convex"
cp "$work/world.jq" "$task/home/world.jq"
runTask() {
  printf '%s\n' "$1" > "$task/home/scenario"
  : > "$task/home/calls"
  echo 1800000000000 > "$task/home/clock"
  echo '{"requests":[],"drained":{}}' > "$task/home/state"
  (cd "$task" && env -i PATH="$PATH" HOME="$task/home" GITHUB_ACTIONS=true GITHUB_REPOSITORY=jive-sh/organization \
    GITHUB_REPOSITORY_ID=1477074706 GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=workflow_dispatch \
    GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_RUN_ID=7 GITHUB_RUN_ATTEMPT=1 COMPUTE_CHECK_APPROVED=jive-compute-test \
    COMPUTE_CHECK_ACCOUNT=team-1 CONVEX_DEPLOY_KEY='prod:fiery-rat-314|fixture' \
    ACTIONS_ID_TOKEN_REQUEST_URL=https://example.actions.githubusercontent.com/mock ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture \
    bash ci/compute-check-task.sh 2>/dev/null)
}
outcomeOf() { tail -n 1 <<<"$1"; }
w1=jive-compute-test/computecheck-0123456789abcdef
w2=jive-compute-test/computecheck-fedcba9876543210
# Success: the first task starts a new machine, the second runs on it 2 seconds after its request, made 30 seconds after
# the first ended, and the machine stops by itself 121 seconds after it and is removed. The pool is idle again.
output=$(runTask checked)
[[ $(grep -nm1 workflows:counts "$task/home/calls") == 1:* ]]
[[ $(grep -c '^{"task":"task-[12]"}$' <<<"$output") == 2 ]]
if grep -q computeLauncher:settle "$task/home/calls"; then exit 1; fi
outcomeOf "$output" | jq -e --arg w1 "$w1" '.outcome == "checked" and .failed == [] and all(.checks[]; .) and .machine == $w1 and
  [.tasks[] | {outcome, machine, endState: .step.endState}] == [range(2) | {outcome:"checked",machine:$w1,endState:"checked"}] and
  .seconds == {untilLaunch:40,untilFirstOnMachine:20,firstOnMachine:2,secondRequestedAfterFirst:30,untilSecondOnMachine:2,
    secondOnMachine:2,untilStopped:121,untilRemoved:125,total:221} and
  .launches == [{worker:$w1,state:"ended",result:"succeeded",exitCode:0}] and
  .removals == [{worker:$w1,launch:{state:"ended",result:"succeeded",exitCode:0},
    machine:{created:true,removed:true,state:"succeeded",exitCode:0,failure:null}}] and
  .drained == [] and .pool == {counts:{queued:0,running:0},launches:0,pendingRemoval:[]} and .signIn == "Connected"' >/dev/null
# Each failed check fails the run, names itself, and still leaves every machine removed and the pool as it is.
failsWith() {
  local scenario=$1 expected=$2 output
  if output=$(runTask "$scenario"); then echo "The $scenario scenario passed the check" >&2; exit 1; fi
  outcomeOf "$output" | jq -e --argjson expected "$expected" '.outcome == "failed" and .failed == $expected and
    all(.removals[]; .launch.state == "ended" and (.machine.removed or (.machine.created | not)))' >/dev/null ||
    { echo "The $scenario scenario reported $(outcomeOf "$output" | jq -c '{failed,removals}')" >&2; exit 1; }
  lastOutput=$output
}
# A failed renewal: the launch never reached a machine, and its reason is shown in the connector's own words.
failsWith renewal '["firstChecked","secondChecked","sameMachine","stoppedByItself","removedAfterIdle"]'
outcomeOf "$lastOutput" | jq -e --arg w1 "$w1" '.tasks == [{task:"task-1",outcome:"notStarted",machine:null,step:null},null] and
  .launches == [{worker:$w1,state:"ended",exitCode:null,
    result:"not started: refreshing the sign-in failed: the account'"'"'s sign-in is no longer accepted; sign in again"}] and
  .removals[0].machine == {created:false,removed:false} and .signIn == "SignInExpired"' >/dev/null
# The second task runs on a second machine, after the first has gone.
failsWith otherMachine '["sameMachine","oneMachine","removedAfterIdle"]'
outcomeOf "$lastOutput" | jq -e --arg w2 "$w2" '.tasks[1].machine == $w2 and (.removals | length) == 2' >/dev/null
# A second machine starts beside the warm one.
failsWith extraMachine '["oneMachine"]'
# The second task's step fails on the warm machine.
failsWith secondFailed '["secondChecked"]'
outcomeOf "$lastOutput" | jq -e '.tasks[1] | .outcome == "stepFailed" and .step.error != null' >/dev/null
# The machine ends with exit code 1, as its watchdog ends it.
failsWith exit1 '["stoppedByItself"]'
# The machine stops 5 seconds after its last task instead of waiting for another.
failsWith noIdle '["removedAfterIdle"]'
outcomeOf "$lastOutput" | jq -e '.seconds.untilStopped == 5' >/dev/null
# The machine never stops by itself: 300 seconds after its last task the check drains it through the launcher, once,
# and waits until it is removed.
failsWith stuck '["stoppedByItself","removedAfterIdle"]'
[[ $(grep -c '^run computeLauncher:settle ' "$task/home/calls") == 1 ]]
outcomeOf "$lastOutput" | jq -e --arg w1 "$w1" '.drained == [$w1] and
  .launches == [{worker:$w1,state:"ended",result:"drained by the compute check: the machine did not stop by itself",exitCode:0}]' >/dev/null
# A task left queued at the end keeps the pool from being idle.
failsWith busyAfter '["poolIdle"]'
outcomeOf "$lastOutput" | jq -e '.pool.counts.queued == 1' >/dev/null
# Both tasks run on a machine none of this check's launches started.
failsWith unknownMachine '["firstChecked","removedAfterIdle"]'
# The machine stops after its wait but is never confirmed removed: the check drains it, waits until its deadline and
# fails, naming the machine that is left.
if output=$(runTask notRemoved); then exit 1; fi
outcomeOf "$output" | jq -e --arg w1 "$w1" '.failed == ["stoppedByItself","removedAfterIdle","poolIdle"] and .drained == [$w1] and
  .removals == [{worker:$w1,launch:{state:"running",result:null,exitCode:null},
    machine:{created:true,removed:false,state:"succeeded",exitCode:0,failure:null}}]' >/dev/null
# A queued task or a live machine in the pool stops the check before it requests anything.
if runTask busy >/dev/null; then exit 1; fi
if grep -q workflows:createTask "$task/home/calls"; then exit 1; fi
# No line the check prints holds the deployment's key.
output=$(runTask checked)
if grep -qF 'fiery-rat-314' <<<"$output"; then exit 1; fi
echo "Compute check tasks report a warm machine's reuse, self-stop and removal, each failed check, and drain a stuck machine."
