#!/usr/bin/env bash
# The always check's script, ci/compute-warm-task.sh, against a Convex CLI stand-in that plays a scenario out on a clock of
# its own: `sleep` moves the clock and `date` reads it. It answers each call from the scenario as it stands at that moment
# and fails any other. No external program can authenticate.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
task=$work/task
mkdir -p "$work/bin" "$task/node_modules/.bin" "$task/home"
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
# What the lease, the launcher and the connector hold at `$clock`. The lease's machine starts 40 seconds after `begin`,
# runs from 60 seconds, and renews its session 1500 seconds after it started, which moves its deadline from 2400 seconds
# after its start to 2400 seconds after the renewal. A task runs on it from 2 to 4 seconds after its request. Once the
# lease ends, every machine of it stops 10 seconds later and is removed 4 seconds after that.
cat > "$task/home/world.jq" <<'WORLD'
def s: . * 1000;
"jive-compute-test/computealwayscheck-0123456789abcdef" as $w1 | "jive-compute-test/computealwayscheck-fedcba9876543210" as $w2 |
$state.began as $began | $state.endedAt as $endedAt | $state.requests[0] as $r1 |
(if $began == null or $scenario == "noStart" then [] else [{worker: $w1, startedAt: ($began + (40 | s))}] end +
  (if $r1 != null and $scenario == "otherMachine" then [{worker: $w2, startedAt: ($r1 + (1 | s))}] else [] end)
) | map(select($endedAt == null or .startedAt < $endedAt)) as $machines |
(if $r1 == null then [] else
  [{task: "task-1", worker: (if $scenario == "otherMachine" then $w2 else $w1 end), start: ($r1 + (2 | s)), end: ($r1 + (4 | s)),
    ok: ($scenario != "taskFailed")}] end) as $runs |
[$machines[] | . as $m |
  ($m.startedAt + (1500 | s)) as $renewAt |
  (if $scenario == "endedEarly" then $m.startedAt + (600 | s) elif $endedAt == null then null else $endedAt + (10 | s) end) as $stopAt |
  (if $stopAt == null or $scenario == "notRemoved" then null else $stopAt + (4 | s) end) as $removedAt |
  select($clock >= $m.startedAt) |
  ($stopAt != null and $clock >= $stopAt) as $stopped | ($removedAt != null and $clock >= $removedAt) as $removed |
  {launch: ({worker: $m.worker, workflow: "computeAlwaysCheck", startedAt: $m.startedAt,
      deadline: (if $scenario != "noRenewal" and $clock >= $renewAt then $renewAt + (2400 | s) else $m.startedAt + (2400 | s) end)} +
     if $removed then {state: "ended", exitCode: 0, endedAt: $removedAt,
       result: (if $scenario == "endedEarly" then "drained: its assignment changed" else "drained: a lower budget" end)}
     elif $clock < $m.startedAt + (20 | s) then {state: "starting", result: null, exitCode: null, endedAt: null}
     else {state: "running", result: null, exitCode: null, endedAt: null} end),
   record: {worker: $m.worker, caller: {organization: "jive-sh", holder: "workflow:computeAlwaysCheck"},
     state: (if $stopped then "succeeded" else "running" end), exitCode: (if $stopped then 0 else null end),
     endedAt: (if $stopped then $stopAt else null end), machineRemovedAt: (if $removed then $removedAt else null end)}}
] as $live |
{
  launches: [$live[].launch],
  records: [$live[].record],
  queued: (([$runs[] | select($clock < .start)] | length) + ([$state.waiting // empty] | length)),
  running: ([$runs[] | select($clock >= .start and $clock < .end)] | length),
  tasks: ([$runs[] | select($clock >= .start) | ($clock >= .end) as $ended |
    {step: "onMachine", worker: ("compute:" + .worker), startedAt: .start, endedAt: (if $ended then .end else null end),
     status: (if $ended | not then "running" elif .ok then "ended" else "failed" end),
     endState: (if $ended and .ok then "checked" else null end),
     error: (if $ended and (.ok | not) then "a file read back from the organization differs from what was written" else null end),
     note: (if $ended and .ok then "ran on the fixture" else null end)}] as $stepRuns |
    [{id: "task-1", workflow: "computeAlwaysCheck", fields: {requestedBy: "7-1"}, files: [], places: [], stepRuns: $stepRuns} |
      if any($stepRuns[]; .endState == "checked") then .endedAs = "checked" | .fields.machine = ($stepRuns[0].worker | ltrimstr("compute:"))
      else .endedAs = null end]),
  lease: (if $state.lease == null then null else {lease: $state.lease, active: ($endedAt == null), startedAt: $began,
    expiresAt: ($began + (2700 | s))} + (if $endedAt == null then {} else {endedAt: $endedAt, endedAs: $state.endedAs} end) end)
}
WORLD
cat > "$task/node_modules/.bin/convex" <<'STUB'
#!/usr/bin/env bash
scenario=$(cat "$HOME/scenario")
clock=$(cat "$HOME/clock")
printf '%s %s\n' "$clock" "$*" >> "$HOME/calls"
state=$(cat "$HOME/state")
world=$(jq -cn --arg scenario "$scenario" --argjson clock "$clock" --argjson state "$state" -f "$HOME/world.jq")
worker='"jive-compute-test/computealwayscheck-[0-9a-f]{16}"'
case "$*" in
  'run workflows:counts {"workflow":"computeCheck"}')
    queued=0
    [[ $scenario == busy ]] && queued=1
    jq -cn --argjson queued "$queued" '{lines:[{line:"toOnMachine",tasks:$queued}],steps:[{step:"onMachine",tasks:0}]}' ;;
  'run workflows:counts {"workflow":"computeAlwaysCheck"}')
    jq -c '{lines:[{line:"toOnMachine",tasks:.queued}],steps:[{step:"onMachine",tasks:.running}]}' <<<"$world" ;;
  'run computeProof:activeWorkers {"proofOnly":false}') jq -c '[.launches[] | select(.state != "ended") | {worker}]' <<<"$world" ;;
  'run --component computeDigitalOcean records:inPool {"organization":"jive-sh","pool":"jive-compute-test"}')
    jq -c '[.records[] | select(.machineRemovedAt == null or .endedAt == null)]' <<<"$world" ;;
  'run --component computeDigitalOcean connection:forOrganization {"organization":"jive-sh"}')
    echo '[{"connection":"jd77bzafvry012w90k8majqqed8ke9j3","account":{"id":"team-1"},"expiresAt":1,"resources":[],"status":{"_tag":"Connected"}}]' ;;
  'run computeAlwaysCheck:begin {"requestedBy":"7-1"}')
    if [[ $scenario == refused ]]; then echo '{"status":"refused","reason":"another lease of the always check is active"}'; exit 0; fi
    jq -c --argjson clock "$clock" '.began = $clock | .lease = "lease-1"' <<<"$state" > "$HOME/state"
    # A lost reply: the lease began, but the job never hears so.
    [[ $scenario != lostBegin ]] || exit 1
    jq -cn --argjson clock "$clock" '{status:"begun",lease:"lease-1",expiresAt:($clock + 2700000)}' ;;
  'run computeAlwaysCheck:leaseOfRequest {"requestedBy":"7-1"}') jq -c '.lease' <<<"$world" ;;
  'run computeAlwaysCheck:end {"lease":"lease-1","endedAs":"'*'"}')
    jq -c --argjson clock "$clock" --argjson asked "$3" 'if .endedAt == null then .endedAt = $clock | .endedAs = $asked.endedAs else . end' \
      <<<"$state" > "$HOME/state"
    jq -cn --arg scenario "$scenario" --argjson clock "$clock" --argjson state "$(cat "$HOME/state")" -f "$HOME/world.jq" | jq -c '.lease' ;;
  'run workflows:createTask {"workflow":"computeAlwaysCheck","event":"request","fields":{"requestedBy":"7-1"}}')
    jq -c --argjson clock "$clock" '.requests += [$clock]' <<<"$state" > "$HOME/state"
    # A signal reaches the script while it waits for this call.
    [[ $scenario != signalled ]] || kill -TERM "$(cat "$HOME/pid")"
    echo '"task-1"' ;;
  'run workflows:task {"workflow":"computeAlwaysCheck","task":"task-1"}') jq -ce '.tasks[0]' <<<"$world" ;;
  'data computeLaunches --limit 20 --format jsonArray') jq -c '.launches' <<<"$world" ;;
  'run computeLauncher:launched {"worker":'*'}')
    [[ $3 =~ ^\{\"worker\":$worker\}$ ]] || exit 1
    jq -c --argjson asked "$3" '[.launches[] | select(.worker == $asked.worker)] | first' <<<"$world" ;;
  'run --component computeDigitalOcean records:find {"organization":"jive-sh","worker":'*'}')
    [[ $5 =~ ^\{\"organization\":\"jive-sh\",\"worker\":$worker\}$ ]] || exit 1
    jq -c --argjson asked "$5" '[.records[] | select(.worker == $asked.worker)] | first' <<<"$world" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$work/bin/sleep" "$work/bin/date" "$task/node_modules/.bin/convex"
export PATH="$work/bin:$PATH"

begin=1800000000000
runTask() {
  printf '%s\n' "$1" > "$task/home/scenario"
  : > "$task/home/calls"
  echo "$begin" > "$task/home/clock"
  jq -cn --arg scenario "$1" '{began:null,lease:null,endedAt:null,endedAs:null,requests:[]} +
    (if $scenario == "taskWaiting" then {waiting:true} else {} end)' > "$task/home/state"
  (cd "$task" && env -i PATH="$PATH" HOME="$task/home" GITHUB_ACTIONS=true GITHUB_REPOSITORY=jive-sh/organization \
    GITHUB_REPOSITORY_ID=1477074706 GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=workflow_dispatch \
    GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_RUN_ID=7 GITHUB_RUN_ATTEMPT=1 COMPUTE_CHECK_APPROVED=jive-compute-test \
    COMPUTE_CHECK_ACCOUNT=team-1 CONVEX_DEPLOY_KEY='prod:fiery-rat-314|fixture' \
    ACTIONS_ID_TOKEN_REQUEST_URL=https://example.actions.githubusercontent.com/mock ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture \
    bash -c 'bash ci/compute-warm-task.sh 2>/dev/null & echo $! > "$HOME/pid"; wait $!')
}
outcomeOf() { tail -n 1 <<<"$1"; }
# The seconds after `begin` at which each call named `$1` was made.
callsAt() { awk -v name="$1" -v begin="$begin" '$3 == name { print ($1 - begin) / 1000 }' "$task/home/calls"; }
ends() { grep -o 'computeAlwaysCheck:end {.*}' "$task/home/calls" || true; }
w1=jive-compute-test/computealwayscheck-0123456789abcdef

# Success: the machine starts 40 seconds after begin with no task waiting, renews 1500 seconds after it started, and the
# task, requested once the renewal is seen, runs on it 7 seconds after the renewal. The lease ends as checked as soon as
# the task has ended, and the machine is removed 14 seconds later. The pool is idle again.
output=$(runTask checked)
[[ $(head -n 1 "$task/home/calls") == *' run workflows:counts {"workflow":"computeCheck"}' ]]
[[ $(callsAt computeAlwaysCheck:begin) == 0 ]]
[[ $(callsAt workflows:createTask) == 1545 ]]
[[ $(ends) == 'computeAlwaysCheck:end {"lease":"lease-1","endedAs":"checked"}' && $(callsAt computeAlwaysCheck:end) == 1560 ]]
if grep -q computeAlwaysCheck:leaseOfRequest "$task/home/calls"; then exit 1; fi
outcomeOf "$output" | jq -e --arg w1 "$w1" '.outcome == "checked" and .stoppedAt == null and .failed == [] and all(.checks[]; .) and
  .machine == $w1 and .task == {task:"task-1",outcome:"checked",machine:$w1,step:{status:"ended",endState:"checked",error:null,note:"ran on the fixture"}} and
  .seconds == {untilLaunch:40,untilRenewed:1500,untilTaskOnMachine:7,taskOnMachine:2,untilRemoved:14,total:1574} and
  .lease == {active:false,endedAs:"checked"} and
  .launches == [{worker:$w1,state:"ended",result:"drained: a lower budget",exitCode:0}] and
  .removals == [{worker:$w1,launch:{state:"ended",result:"drained: a lower budget",exitCode:0},
    machine:{created:true,removed:true,state:"succeeded",exitCode:0,failure:null}}] and
  .pool == {counts:{queued:0,running:0},launches:0,pendingRemoval:[]} and .signIn == "Connected"' >/dev/null

# Each failure stops the check where it happens, ends the lease as failed at once, still waits until every machine of
# the lease is removed, and fails the run naming where it stopped and each check that failed.
stopsAt() {
  local scenario=$1 stoppedAt=$2 failed=$3 output
  if output=$(runTask "$scenario"); then echo "The $scenario scenario passed the check" >&2; exit 1; fi
  outcomeOf "$output" | jq -e --argjson stoppedAt "$stoppedAt" --argjson failed "$failed" '.outcome == "failed" and
    .stoppedAt == $stoppedAt and .failed == $failed and .lease == {active:false,endedAs:"failed"} and
    all(.removals[]; .launch.state == "ended" and (.machine.removed or (.machine.created | not)))' >/dev/null ||
    { echo "The $scenario scenario reported $(outcomeOf "$output" | jq -c '{stoppedAt,failed,lease,removals}')" >&2; exit 1; }
  [[ $(ends) == 'computeAlwaysCheck:end {"lease":"lease-1","endedAs":"failed"}' ]]
  lastOutput=$output
}
# No machine starts: the lease ends 600 seconds after begin, when the check stops waiting for one.
stopsAt noStart '"start"' '["startedWithNoTask","renewed","tookTaskAfterRenewal","oneMachine","removed"]'
[[ $(callsAt computeAlwaysCheck:end) == 600 ]]
# The machine never renews: the lease ends 1680 seconds after the machine started, with no task requested.
stopsAt noRenewal '"renewal"' '["renewed","tookTaskAfterRenewal"]'
[[ $(callsAt computeAlwaysCheck:end) == 1725 ]]
if grep -q workflows:createTask "$task/home/calls"; then exit 1; fi
# The machine is drained for another reason before it renews.
stopsAt endedEarly '"renewal"' '["renewed","tookTaskAfterRenewal"]'
outcomeOf "$lastOutput" | jq -e '.launches[0].result == "drained: its assignment changed"' >/dev/null
# The task runs on a second machine.
stopsAt otherMachine '"task"' '["tookTaskAfterRenewal","oneMachine"]'
outcomeOf "$lastOutput" | jq -e '(.removals | length) == 2' >/dev/null
# The task's step fails on the kept machine.
stopsAt taskFailed '"task"' '["tookTaskAfterRenewal"]'
outcomeOf "$lastOutput" | jq -e '.task.step.error != null' >/dev/null
# The reply to begin is lost: the check finds its lease by its job and ends it at once, before any machine starts.
stopsAt lostBegin '"begin"' '["startedWithNoTask","renewed","tookTaskAfterRenewal","oneMachine","removed"]'
[[ $(callsAt computeAlwaysCheck:leaseOfRequest) == 0 && $(callsAt computeAlwaysCheck:end) == 0 ]]

# The machine is never confirmed removed: the check waits 600 seconds after the lease ended and fails, naming it.
if output=$(runTask notRemoved); then exit 1; fi
outcomeOf "$output" | jq -e --arg w1 "$w1" '.stoppedAt == null and .failed == ["removed","poolIdle"] and .lease == {active:false,endedAs:"checked"} and
  .removals == [{worker:$w1,launch:{state:"running",result:null,exitCode:null},machine:{created:true,removed:false,state:"succeeded",exitCode:0,failure:null}}]' >/dev/null
[[ $(awk -v begin="$begin" 'END { print ($1 - begin) / 1000 }' "$task/home/calls") -ge 2160 ]]

# A script stopped by a signal ends its lease as failed while it stops, and still waits for the removal.
if output=$(runTask signalled); then exit 1; fi
outcomeOf "$output" | jq -e --arg w1 "$w1" '.outcome == "failed" and .stoppedAt == "interrupted" and .lease == {active:false,endedAs:"failed"} and
  .removals == [{worker:$w1,launch:{state:"ended",result:"drained: a lower budget",exitCode:0},machine:{created:true,removed:true,state:"succeeded",exitCode:0,failure:null}}]' >/dev/null
[[ $(ends) == 'computeAlwaysCheck:end {"lease":"lease-1","endedAs":"failed"}' ]]

# A refused begin raises nothing, so nothing is ended or requested.
if output=$(runTask refused); then exit 1; fi
outcomeOf "$output" | jq -e '. == {outcome:"failed",stoppedAt:"begin",begin:{status:"refused",reason:"another lease of the always check is active"}}' >/dev/null
if grep -qE 'computeAlwaysCheck:end|workflows:createTask' "$task/home/calls"; then exit 1; fi
# A task already waiting for the always check, or a busy pool, stops the check before it begins a lease.
for scenario in taskWaiting busy; do
  if runTask "$scenario" >/dev/null; then exit 1; fi
  if grep -q computeAlwaysCheck:begin "$task/home/calls"; then exit 1; fi
done
# No line the check prints holds the deployment's key.
output=$(runTask checked)
if grep -qF 'fiery-rat-314' <<<"$output"; then exit 1; fi
echo "The always check reports a kept machine's start, renewal, task and removal, ends its lease at once on each failure, and waits for the removal."
