#!/usr/bin/env bash
# The git mirror proof's script, ci/compute-mirror-task.sh, against a Convex CLI stand-in that plays a scenario out on a
# clock of its own: `sleep` moves the clock and `date` reads it. It answers each call from the scenario as it stands at
# that moment and fails any other. No external program can authenticate.
set -Eeuo pipefail
# A check that fails says where, and from where it was called, instead of ending the test silently.
trap 'echo "compute-mirror.test.sh: the check at line $LINENO failed (called from lines ${BASH_LINENO[*]}); the run printed:" >&2; tail -n 12 <<<"${output:-}" >&2' ERR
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
# What the lease, the launcher, the tasks and the connector hold at `$clock`. The share is ready 60 seconds after
# `begin`. The first task's fetch is taken on w1 30 seconds after its request and its step starts 20 seconds later; it
# is read on w2. The second fetches on w1 again, its step starting 3 seconds after it is taken. The holder runs on w1 and
# holds the lock 540 seconds; the waiter runs on w3 and enters its step 20 seconds after w1 is removed (or after the hold
# ends, when the lock isn't released). Once the lease ends, each machine stops 10 seconds later and is removed 4
# seconds after that, and the share is removed 120 seconds after the end.
cat > "$task/home/world.jq" <<'WORLD'
def s: . * 1000;
"jive-compute-test/computemirrorcheck-1111111111111111" as $w1 |
"jive-compute-test/computemirrorcheck-2222222222222222" as $w2 |
"jive-compute-test/computemirrorcheck-3333333333333333" as $w3 |
$state.began as $began | $state.endedAt as $endedAt | $state.settled[$w1] as $killedAt |
(reduce $state.requests[] as $r ({}; .[$r.name] = $r.at)) as $at |
[
  (if $at.first == null then empty else $at.first as $r |
    {name: "first", step: "fetchFromMirror", worker: $w1, start: ($r + (30 | s)), entered: ($r + (50 | s)), end: ($r + (60 | s)),
     ok: ($scenario != "firstFails"), endState: "checked"},
    (if $scenario == "firstFails" then empty else
      {name: "first", step: "readFromMirror", worker: $w2, start: ($r + (90 | s)), entered: ($r + (92 | s)), end: ($r + (100 | s)), ok: true, endState: "checked"} end) end),
  (if $at.warm == null then empty else $at.warm as $r |
    {name: "warm", step: "fetchFromMirror", worker: $w1, start: ($r + (5 | s)), entered: ($r + (8 | s)), end: ($r + (15 | s)), ok: true, endState: "checked"},
    {name: "warm", step: "readFromMirror", worker: $w2, start: ($r + (20 | s)), entered: ($r + (21 | s)), end: ($r + (25 | s)), ok: true, endState: "checked"} end),
  (if $at.holder == null then empty else $at.holder as $r |
    {name: "holder", step: "fetchFromMirror", worker: $w1, start: ($r + (5 | s)), entered: ($r + (10 | s)),
     end: (if $killedAt == null then $r + (555 | s) else $killedAt + (30 | s) end), ok: ($killedAt == null), endState: "held"} end),
  (if $at.waiter == null then empty else $at.waiter as $r | ($at.holder + (5 | s)) as $holderStart |
    (if $scenario == "lockNotReleased" or $killedAt == null then $holderStart + (545 | s) else $killedAt + (20 | s) end) as $entered |
    {name: "waiter", step: "fetchFromMirror", worker: $w3, start: ($r + (40 | s)), entered: $entered, end: ($entered + (10 | s)), ok: true, endState: "checked"},
    {name: "waiter", step: "readFromMirror", worker: $w2, start: ($entered + (20 | s)), entered: ($entered + (21 | s)), end: ($entered + (30 | s)), ok: true, endState: "checked"} end)
] as $plan |
[$plan[] | select($clock >= .start) | . + {over: ($clock >= .end)}] as $runs |
[$w1, $w2, $w3 | . as $w | [$plan[] | select(.worker == $w) | .start] | select(length > 0) | {worker: $w, startedAt: (min - (20 | s))}] |
  map(select($clock >= .startedAt)) as $machines |
[$machines[] | . as $m |
  (if $m.worker == $w1 and $killedAt != null then $killedAt + (5 | s) elif $endedAt == null then null else $endedAt + (10 | s) end) as $stopAt |
  (if $stopAt == null then null else $stopAt + (4 | s) end) as $removedAt |
  ($stopAt != null and $clock >= $stopAt) as $stopped | ($removedAt != null and $clock >= $removedAt) as $removed |
  {launch: ({worker: $m.worker, workflow: "computeMirrorCheck", startedAt: $m.startedAt} +
     if $removed then {state: "ended", exitCode: 0, endedAt: $removedAt,
       result: (if $m.worker == $w1 and $killedAt != null then "drained by the mirror proof: removed while it holds the mirror lock" else "drained: a lower budget" end)}
     else {state: "running", result: null, exitCode: null, endedAt: null} end),
   record: {worker: $m.worker, caller: {organization: "jive-sh", holder: "workflow:computeMirrorCheck"},
     state: (if $stopped then "succeeded" else "running" end), exitCode: (if $stopped then 0 else null end),
     endedAt: (if $stopped then $stopAt else null end), machineRemovedAt: (if $removed then $removedAt else null end)}}
] as $live |
def stepRunsOf($name): [$runs[] | select(.name == $name) |
  {step, worker: ("compute:" + .worker), startedAt: .start, endedAt: (if .over then .end else null end),
   status: (if .over | not then "running" elif .ok then "ended" else "failed" end),
   endState: (if .over and .ok then .endState else null end),
   error: (if .over and (.ok | not) then "the run's machine stopped answering" else null end), note: null}];
def endedAsOf($name): ($name | if . == "holder" then "fetchFromMirror" else "readFromMirror" end) as $last |
  if any($runs[]; .name == $name and .over and (.ok | not)) then "failed"
  else [$runs[] | select(.name == $name and .step == $last and .over and .ok) | .endState] | first end;
(if $state.lease == null then null
 elif $scenario == "noShare" and $clock >= $began + (60 | s) then
   {lease: "lease-1", active: false, region: "nyc2", share: "removed", readyChecks: 0, removalAttempts: 0, endedAs: "failed",
    reason: "DigitalOcean has no NFS in that region"}
 else
   {lease: "lease-1", region: "nyc2", readyChecks: 1, removalAttempts: 0, active: ($endedAt == null)} +
   (if $clock < $began + (60 | s) and $endedAt == null then {share: "creating"}
    elif $endedAt == null then {share: "ready", shareId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", readyAt: ($began + (60 | s))}
    elif $scenario == "shareStays" and $clock >= $endedAt + (60 | s) then {share: "removing", shareId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", readyAt: ($began + (60 | s)), removalAttempts: 31, reason: "DigitalOcean is busy"}
    elif $clock < $endedAt + (120 | s) then {share: "removing", shareId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", readyAt: ($began + (60 | s))}
    else {share: "removed", shareId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", readyAt: ($began + (60 | s)), removedAt: ($endedAt + (120 | s))} end) +
   (if $endedAt == null then {} else {endedAs: $state.endedAs} end) end) as $lease |
{
  launches: [$live[].launch],
  records: [$live[].record],
  queued: (([$state.requests[] | .name as $name | select(all($runs[]; .name != $name))] | length) + ([$state.waiting // empty] | length)),
  running: ([$runs[] | select(.over | not)] | length),
  tasks: ([$state.requests[] | .name as $name | {key: ("task-" + $name), value: {endedAs: endedAsOf($name), stepRuns: stepRunsOf($name)}}] | from_entries),
  reports: ([$state.requests[] | .name as $name | {key: ("task-" + $name), value: [$runs[] | select(.name == $name and .over and .ok) |
    if .step == "fetchFromMirror" then {step, writtenAt: .end, worker, commit: "c0ffee", enteredAt: .entered, mirrorPackKib: 900, freshCloneMs: 4000}
    else {step, writtenAt: .end, worker, commit: "c0ffee", refusedWrite: true} end]}] | from_entries),
  lease: $lease
}
WORLD
cat > "$task/node_modules/.bin/convex" <<'STUB'
#!/usr/bin/env bash
scenario=$(cat "$HOME/scenario")
clock=$(cat "$HOME/clock")
printf '%s %s\n' "$clock" "$*" >> "$HOME/calls"
state=$(cat "$HOME/state")
world=$(jq -cn --arg scenario "$scenario" --argjson clock "$clock" --argjson state "$state" -f "$HOME/world.jq")
worker='"jive-compute-test/computemirrorcheck-[0-9]{16}"'
case "$*" in
  'run workflows:counts {"workflow":"computeCheck"}')
    queued=0
    [[ $scenario == busy ]] && queued=1
    jq -cn --argjson queued "$queued" '{lines:[{line:"toOnMachine",tasks:$queued}],steps:[{step:"onMachine",tasks:0}]}' ;;
  'run workflows:counts {"workflow":"computeMirrorCheck"}')
    jq -c '{lines:[{line:"toFetchFromMirror",tasks:.queued}],steps:[{step:"fetchFromMirror",tasks:.running}]}' <<<"$world" ;;
  'run computeProof:activeWorkers {"proofOnly":false}') jq -c '[.launches[] | select(.state != "ended") | {worker}]' <<<"$world" ;;
  'run --component computeDigitalOcean records:inPool {"organization":"jive-sh","pool":"jive-compute-test"}')
    jq -c '[.records[] | select(.machineRemovedAt == null or .endedAt == null)]' <<<"$world" ;;
  'run --component computeDigitalOcean connection:forOrganization {"organization":"jive-sh"}')
    echo '[{"connection":"jd77bzafvry012w90k8majqqed8ke9j3","account":{"id":"team-1"},"expiresAt":1,"resources":[],"status":{"_tag":"Connected"}}]' ;;
  'run computeMirrorCheck:begin {"requestedBy":"7-1","region":"nyc2","source":"k17aaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}')
    if [[ $scenario == refused ]]; then echo '{"status":"refused","reason":"another lease of the mirror check is active"}'; exit 0; fi
    jq -c --argjson clock "$clock" '.began = $clock | .lease = "lease-1"' <<<"$state" > "$HOME/state"
    # A lost reply: the lease began, but the job never hears so.
    [[ $scenario != lostBegin ]] || exit 1
    jq -cn --argjson clock "$clock" '{status:"begun",lease:"lease-1",expiresAt:($clock + 2700000)}' ;;
  'run computeMirrorCheck:leaseOfRequest {"requestedBy":"7-1"}') jq -c '.lease' <<<"$world" ;;
  'run computeMirrorCheck:lease {"lease":"lease-1"}') jq -ce '.lease' <<<"$world" ;;
  'run computeMirrorCheck:end {"lease":"lease-1","endedAs":"'*'"}')
    jq -c --argjson clock "$clock" --argjson asked "$3" 'if .endedAt == null then .endedAt = $clock | .endedAs = $asked.endedAs else . end' \
      <<<"$state" > "$HOME/state"
    jq -cn --arg scenario "$scenario" --argjson clock "$clock" --argjson state "$(cat "$HOME/state")" -f "$HOME/world.jq" | jq -c '.lease' ;;
  'run workflows:createTask '*)
    name=$(jq -r '["first","warm","holder","waiter"][.requests | length] // empty' <<<"$state")
    [[ -n $name ]] || exit 1
    # Every task starts from main of the repository bound to source; only the holder holds the lock.
    jq -e --arg name "$name" '.workflow == "computeMirrorCheck" and .event == "request" and
      .affinityBranch == {repo:"jive-sh/workflow-platform",branch:"main"} and
      .fields == ({requestedBy:"7-1"} + (if $name == "holder" then {holdSeconds:540} else {} end))' <<<"$3" >/dev/null || exit 1
    jq -c --argjson clock "$clock" --arg name "$name" '.requests += [{name:$name,at:$clock}]' <<<"$state" > "$HOME/state"
    # A signal reaches the script while it waits for this call.
    [[ $scenario != signalled || $name != warm ]] || kill -TERM "$(cat "$HOME/pid")"
    jq -cn --arg name "$name" '"task-" + $name' ;;
  'run workflows:task {"workflow":"computeMirrorCheck","task":'*'}')
    jq -ce --argjson asked "$3" '.tasks[$asked.task] | select(. != null) | . + {id: $asked.task}' <<<"$world" ;;
  'run computeMirrorCheck:reports {"task":'*'}') jq -ce --argjson asked "$3" '.reports[$asked.task] // []' <<<"$world" ;;
  'run computeLauncher:settle {"worker":'*'}')
    [[ $3 =~ ^\{\"worker\":$worker,\"ended\":false,\"result\":\"drained\ by\ the\ mirror\ proof:\ removed\ while\ it\ holds\ the\ mirror\ lock\"\}$ ]] || exit 1
    jq -c --argjson asked "$3" --argjson clock "$clock" '.settled[$asked.worker] //= $clock' <<<"$state" > "$HOME/state" ;;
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
  jq -cn --arg scenario "$1" '{began:null,lease:null,endedAt:null,endedAs:null,requests:[],settled:{}} +
    (if $scenario == "taskWaiting" then {waiting:true} else {} end)' > "$task/home/state"
  (cd "$task" && env -i PATH="$PATH" HOME="$task/home" GITHUB_ACTIONS=true GITHUB_REPOSITORY=jive-sh/organization \
    GITHUB_REPOSITORY_ID=1477074706 GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=workflow_dispatch \
    GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_RUN_ID=7 GITHUB_RUN_ATTEMPT=1 COMPUTE_CHECK_APPROVED=jive-compute-test \
    COMPUTE_CHECK_ACCOUNT=team-1 CONVEX_DEPLOY_KEY='prod:fiery-rat-314|fixture' \
    COMPUTE_MIRROR_REGION=nyc2 COMPUTE_MIRROR_SOURCE=k17aaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
    ACTIONS_ID_TOKEN_REQUEST_URL=https://example.actions.githubusercontent.com/mock ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture \
    bash -c 'bash ci/compute-mirror-task.sh 2>/dev/null & echo $! > "$HOME/pid"; wait $!')
}
outcomeOf() { tail -n 1 <<<"$1"; }
# The seconds after `begin` at which each call named `$1` was made.
callsAt() { awk -v name="$1" -v begin="$begin" '$3 == name { print ($1 - begin) / 1000 }' "$task/home/calls"; }
ends() { grep -o 'computeMirrorCheck:end {.*}' "$task/home/calls" || true; }
w1=jive-compute-test/computemirrorcheck-1111111111111111
w3=jive-compute-test/computemirrorcheck-3333333333333333

# Success: the share is ready, the first task fills the mirror on w1 and reads it on w2, the second fetches on w1 with a
# shorter checkout, the holder's machine is removed while the waiter waits, and the waiter gets the lock 20 seconds
# later, long before the hold would have ended. The lease ends as checked, and every machine and the share are removed.
output=$(runTask checked)
[[ $(head -n 1 "$task/home/calls") == *' run workflows:counts {"workflow":"computeCheck"}' ]]
[[ $(callsAt computeMirrorCheck:begin) == 0 ]]
[[ $(callsAt computeLauncher:settle) != "" ]]
[[ $(ends) == 'computeMirrorCheck:end {"lease":"lease-1","endedAs":"checked"}' ]]
if grep -q computeMirrorCheck:leaseOfRequest "$task/home/calls"; then exit 1; fi
# One line per part, then the outcome.
grep -q 'Began lease lease-1: source bound to jive-sh/workflow-platform; creating jive-compute-test/compute-mirror-temporary in nyc2' <<<"$output"
grep -q 'Share bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb is ready after 60 s' <<<"$output"
grep -q "First task task-first: fetched on compute:$w1, read on compute:jive-compute-test/computemirrorcheck-2222222222222222, checked." <<<"$output"
grep -q "Removed the holder's machine $w1 while it holds the lock; the waiter runs on compute:$w3." <<<"$output"
grep -q 'Every machine and the share are confirmed removed.' <<<"$output"
outcomeOf "$output" | jq -e --arg w1 "$w1" '.outcome == "checked" and .stoppedAt == null and .failed == [] and all(.checks[]; .) and
  .mirror == {commit:"c0ffee",packKib:900,freshCloneSeconds:4} and
  .seconds.untilShareReady == 60 and .seconds.firstCheckout == 20 and .seconds.warmCheckout == 3 and .seconds.waiterAfterRemoval == 20 and
  .killed == $w1 and .lease == {active:false,share:"removed",shareId:"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",endedAs:"checked",removalAttempts:0,reason:null} and
  .tasks.holder.outcome == "failed" and .tasks.waiter.outcome == "checked" and (.launches | length) == 3 and
  all(.removals[]; .machine.removed) and .pool == {counts:{queued:0,running:0},launches:0,pendingRemoval:[]} and .signIn == "Connected"' >/dev/null

# Each failure stops the run where it happens, ends the lease as failed at once, still waits until every machine and the
# share are removed, and fails the run naming where it stopped and each check that failed.
stopsAt() {
  local scenario=$1 stoppedAt=$2 output
  if output=$(runTask "$scenario"); then echo "The $scenario scenario passed the check" >&2; exit 1; fi
  outcomeOf "$output" | jq -e --argjson stoppedAt "$stoppedAt" '.outcome == "failed" and .stoppedAt == $stoppedAt and
    .lease.active == false and .lease.endedAs == "failed" and all(.removals[]; .launch.state == "ended" and (.machine.removed or (.machine.created | not)))' >/dev/null ||
    { echo "The $scenario scenario reported $(outcomeOf "$output" | jq -c '{stoppedAt,failed,lease,removals}')" >&2; exit 1; }
  [[ $(ends) == 'computeMirrorCheck:end {"lease":"lease-1","endedAs":"failed"}' ]]
  lastOutput=$output
}
# The share is never made: the lease ends by itself, and the run asks for no task.
stopsAt noShare '"share"'
grep -q 'The lease ended before the share was ready: DigitalOcean has no NFS in that region' <<<"$lastOutput"
if grep -q workflows:createTask "$task/home/calls"; then exit 1; fi
# The first task fails: no other task is asked for.
stopsAt firstFails '"first"'
[[ $(grep -c workflows:createTask "$task/home/calls") == 1 ]]
outcomeOf "$lastOutput" | jq -e '.tasks.first.steps[0].error == "the run'"'"'s machine stopped answering"' >/dev/null
# The waiter gets the lock only once the hold has run out, not when the holder's machine was removed.
if output=$(runTask lockNotReleased); then exit 1; fi
outcomeOf "$output" | jq -e '.stoppedAt == null and .failed == ["waiterGotLockAfterRemoval"] and .lease.endedAs == "checked"' >/dev/null
# The reply to begin is lost: the run finds its lease by its job and ends it at once.
stopsAt lostBegin '"begin"'
[[ $(callsAt computeMirrorCheck:leaseOfRequest) == 0 && $(callsAt computeMirrorCheck:end) == 0 ]]

# DigitalOcean keeps refusing the removal: the run stops waiting 30 minutes after the lease ended and fails, showing that
# the organization is still removing the share, how many times it tried, and why it isn't gone.
if output=$(runTask shareStays); then exit 1; fi
outcomeOf "$output" | jq -e '.stoppedAt == null and .failed == ["shareRemoved"] and .lease.share == "removing" and .lease.removalAttempts == 31 and
  .lease.reason == "DigitalOcean is busy"' >/dev/null
grep -q 'Not everything was confirmed removed within 30 minutes; the organization keeps removing the share, each hour, until it is gone' <<<"$output"
[[ $(awk -v begin="$begin" 'END { print ($1 - begin) / 1000 }' "$task/home/calls") -ge 1800 ]]

# A script stopped by a signal ends its lease as failed while it stops, and still waits for the removal.
if output=$(runTask signalled); then exit 1; fi
outcomeOf "$output" | jq -e '.outcome == "failed" and .stoppedAt == "interrupted" and .lease == {active:false,share:"removed",endedAs:"failed"} and
  all(.removals[]; .machine.removed)' >/dev/null
[[ $(ends) == 'computeMirrorCheck:end {"lease":"lease-1","endedAs":"failed"}' ]]

# A refused begin binds and creates nothing, so nothing is ended or requested.
if output=$(runTask refused); then exit 1; fi
outcomeOf "$output" | jq -e '. == {outcome:"failed",stoppedAt:"begin",begin:{status:"refused",reason:"another lease of the mirror check is active"}}' >/dev/null
if grep -qE 'computeMirrorCheck:end|workflows:createTask' "$task/home/calls"; then exit 1; fi
# A task already waiting for the mirror check, or a busy pool, stops the run before it begins a lease.
for scenario in taskWaiting busy; do
  if runTask "$scenario" >/dev/null; then exit 1; fi
  if grep -q computeMirrorCheck:begin "$task/home/calls"; then exit 1; fi
done
# No line the run prints holds the deployment's key or the GitHub connection.
output=$(runTask checked)
if grep -qF -e 'fiery-rat-314' -e 'k17aaaaaaaaaaaaaaaaaaaaaaaaaaaaa' <<<"$output"; then exit 1; fi
echo "The mirror proof reports the share, both fetches, the lock held across a removed machine and every removal, ends its lease at once on each failure, and waits for the removal."
