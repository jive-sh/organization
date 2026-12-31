#!/usr/bin/env bash
# The `warm` dispatch, after its readback: computeAlwaysCheck, whose machine `keepWarm: { kind: "always" }` keeps, proves
# on one droplet that a kept machine starts with no task waiting, renews its session (about 25 minutes after it starts)
# and then still takes a task. Its CPU budget is 0 until computeAlwaysCheck:begin raises it to 1 for one lease, which the
# organization ends by itself 45 minutes later. The check ends its lease as soon as the task has run, and at once on any
# failure, an unexpected error included, which drains the machine; then it waits until the droplet is confirmed gone, and
# prints one outcome line: each check, the timings in seconds and each reason in the launcher's or the
# connector's own words, which hold no credential. Never echo a whole response.
source ci/compute-ci.sh
source ci/compute-team.sh
[[ ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ ]] || exit 1
now() { date +%s%3N; }
workflow=computeAlwaysCheck
requestedBy=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT
# A warm machine's session reaches 30 minutes past one task's limit (600 seconds), and a renewal sets it to that again
# from the moment the machine renews: a moved deadline minus this is when it renewed.
sessionMs=$(((600 + 30 * 60) * 1000))
# How long each part may take before the check gives up on it: a machine to start, its renewal after it started (25
# minutes, and 3 more for the launcher's turn and the machine's own), the task, and the removal once the lease ended.
startMs=600000
renewalMs=1680000
taskMs=600000
removalMs=600000

stoppedAt=null lease=null ended=null machine=null initialDeadline=null renewedAt=null current=null launches=[] removals=[]
began=$(now)
leaseEnded=$began
# The part of the check where it stopped before its end, if it did: begin, start, renewal, task or end.
stopAt() { if [[ $stoppedAt == null ]]; then stoppedAt=$(jq -cn --arg phase "$1" '$phase'); fi; }
workflowArgs=$(jq -cn --arg workflow "$workflow" '{workflow:$workflow}')
requestArgs=$(jq -cn --arg by "$requestedBy" '{requestedBy:$by}')
leaseView() { jq -ce 'select(type == "object" and (.lease | type) == "string") | {lease,active,startedAt,expiresAt,endedAt,endedAs}'; }
queued() { convex workflows:counts "$workflowArgs" | jq -e '([.lines[].tasks] | add // 0) + ([.steps[].tasks] | add // 0)'; }

# A launch names no task. The pool was idle at begin, so each computeAlwaysCheck launch since then is this lease's.
readLaunches() {
  convexCli data computeLaunches --limit 20 --format jsonArray | jq -cse --argjson since "$began" --arg workflow "$workflow" '
    if length == 0 then [] else select(length == 1 and (.[0] | type == "array")) | .[0] end |
    [.[] | select(.workflow == $workflow and .startedAt >= $since) | {worker,state,result,exitCode,startedAt,endedAt,deadline}]'
}

# The machines' states, one per launch of the lease: the launcher's record of the launch and the connector's record of
# when the droplet and firewall were confirmed gone.
readRemovals() {
  local worker launch record read=[]
  while IFS= read -r worker; do
    [[ $worker =~ ^jive-compute-test/[a-z0-9-]{1,40}$ ]] || return 1
    launch=$(convex computeLauncher:launched "$(jq -cn --arg worker "$worker" '{worker:$worker}')") || return 1
    record=$(convex --component computeDigitalOcean records:find "$(jq -cn --arg worker "$worker" '{organization:"jive-sh",worker:$worker}')") || return 1
    read=$(jq -cn --argjson read "$read" --arg worker "$worker" --argjson launch "$launch" --argjson record "$record" '
      $read + [{worker: $worker, launch: ($launch | {state,result,exitCode}),
        machine: (if $record == null then {created:false,removed:false}
          else {created:true,removed:($record.machineRemovedAt != null),removedAt:$record.machineRemovedAt,
            state:$record.state,exitCode:$record.exitCode,failure:$record.failure} end)}]') || return 1
  done < <(jq -r '.[].worker' <<<"$launches")
  removals=$read
}

# Ends this job's lease, which sets the budget back to 0 so that the launcher drains the machine. Once only.
endLease() {
  local args attempt
  [[ $lease != null && $ended == null ]] || return 0
  args=$(jq -cn --argjson lease "$lease" --arg endedAs "$1" '{lease:$lease.lease,endedAs:$endedAs}')
  for attempt in 1 2 3; do
    if ended=$(convex computeAlwaysCheck:end "$args" | leaseView); then
      leaseEnded=$(now)
      return 0
    fi
    ended=null
    sleep 15
  done
  return 1
}

# Waits until every machine of the lease has ended and is confirmed removed, or `removalMs` after the lease ended.
awaitRemoval() {
  local seen until=$((leaseEnded + removalMs))
  while true; do
    if seen=$(readLaunches); then launches=$seen; fi
    if readRemovals && jq -e 'all(.[]; .launch.state == "ended" and (.machine.removed or (.machine.created | not)))' <<<"$removals" >/dev/null; then
      return 0
    fi
    if (($(now) >= until)); then return 1; fi
    sleep 15
  done
}

# Whatever stops this script before its lease has ended (an unexpected error, or a signal sent to the script itself) ends
# the lease first and still waits for the removal. A cancelled job is left to the lease's own expiry, as a runner that dies
# is: the runner signals only the step's own process, a few levels above this one, and then kills the rest.
onExit() {
  local status=$?
  if [[ $lease != null && $ended == null ]]; then
    set +e
    endLease failed
    awaitRemoval
    jq -cn --argjson ended "$ended" --argjson removals "$removals" \
      '{outcome:"failed",stoppedAt:"interrupted",lease:($ended | if . == null then null else {active,endedAs} end),
        removals:[$removals[] | {worker, launch, machine: (.machine | del(.removedAt))}]}'
    ((status != 0)) || status=1
  fi
  exit "$status"
}
trap onExit EXIT
trap 'exit 130' INT TERM

# An empty queue and pool make this lease's machine the only one, with no older machine left to blame.
bash ci/compute-quiescence.sh --require-idle
[[ $(queued) == 0 ]]
verifyProofAttachment

began=$(now)
if begun=$(convex computeAlwaysCheck:begin "$requestArgs"); then
  if ! lease=$(jq -ce 'select(.status == "begun") | {lease,expiresAt}' <<<"$begun"); then
    # Refused: nothing was raised, so there is nothing to end or remove.
    lease=null
    jq -c '{outcome:"failed",stoppedAt:"begin",begin:{status,reason}}' <<<"$begun"
    exit 1
  fi
else
  lease=null
  stopAt begin
  # A lost reply may still have begun the lease: find it by this job, to end it at once below.
  if found=$(convex computeAlwaysCheck:leaseOfRequest "$requestArgs" | leaseView); then lease=$(jq -c '{lease,expiresAt}' <<<"$found"); fi
fi
unset begun

# 1. A machine starts with no task waiting.
if [[ $stoppedAt == null ]]; then
  until=$((began + startMs))
  while true; do
    sleep 15
    if seen=$(readLaunches); then
      launches=$seen
      if jq -e 'any(.[]; .state == "ended")' <<<"$launches" >/dev/null; then stopAt start; break; fi
      if jq -e 'length == 1 and .[0].state == "running"' <<<"$launches" >/dev/null && waiting=$(queued) && [[ $waiting == 0 ]]; then
        machine=$(jq -c '.[0].worker' <<<"$launches")
        initialDeadline=$(jq -c '.[0].deadline' <<<"$launches")
        break
      fi
    fi
    if (($(now) >= until)); then stopAt start; break; fi
  done
fi

# 2. Its deadline moves: it renewed its session. The task waits until then.
if [[ $stoppedAt == null ]]; then
  until=$(($(jq -r '.[0].startedAt' <<<"$launches") + renewalMs))
  while true; do
    sleep 15
    if seen=$(readLaunches); then
      launches=$seen
      if jq -e --argjson machine "$machine" 'length != 1 or .[0].worker != $machine or .[0].state != "running"' <<<"$launches" >/dev/null; then
        stopAt renewal
        break
      fi
      if jq -e --argjson initial "$initialDeadline" '.[0].deadline > $initial' <<<"$launches" >/dev/null; then
        renewedAt=$(jq -c --argjson session "$sessionMs" '.[0].deadline - $session' <<<"$launches")
        break
      fi
    fi
    if (($(now) >= until)); then stopAt renewal; break; fi
  done
fi

# 3. A task runs on that same machine, with no other launch.
if [[ $stoppedAt == null ]]; then
  if task=$(convex workflows:createTask "$(jq -cn --arg workflow "$workflow" --arg by "$requestedBy" \
    '{workflow:$workflow,event:"request",fields:{requestedBy:$by}}')" | jq -ce 'select(type == "string" and length > 0)'); then
    args=$(jq -cn --arg workflow "$workflow" --argjson task "$task" '{workflow:$workflow,task:$task}')
    until=$(($(now) + taskMs))
    while true; do
      sleep 15
      if reading=$(convex workflows:task "$args"); then
        current=$reading
        if jq -e '.endedAs != null or any(.stepRuns[]; .step == "onMachine" and .status == "failed")' <<<"$current" >/dev/null; then break; fi
      fi
      if (($(now) >= until)); then break; fi
    done
    if seen=$(readLaunches); then launches=$seen; fi
    if ! jq -e --argjson machine "$machine" '.endedAs == "checked" and
        ([.stepRuns[] | select(.step == "onMachine")] | last | .worker) == ("compute:" + $machine)' <<<"$current" >/dev/null ||
      ! jq -e --argjson machine "$machine" '[.[].worker] == [$machine]' <<<"$launches" >/dev/null; then
      stopAt task
    fi
  else
    stopAt task
  fi
fi

# 4. The lease ends, as checked, or as failed at once after any failure above: the budget is 0 again, and the launcher
# drains the machine and removes it. Wait until every machine of the lease is confirmed gone.
if [[ $lease != null ]]; then
  endedAs=checked
  [[ $stoppedAt == null ]] || endedAs=failed
  endLease "$endedAs" || stopAt end
  awaitRemoval || true
fi

if ! signIn=$(convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}' |
  jq -ce --arg id "${connection#*:}" '[.[] | select(.connection == $id) | .status._tag] | select(length == 1) | .[0]'); then
  signIn='"unreadable"'
fi
# The pool must be idle again: no queued or running task, no live launch and no machine left to remove.
if pool=$(bash ci/compute-quiescence.sh --require-idle); then poolIdle=true; else poolIdle=false; fi
pool=$(jq -cs 'map(objects) | first // null' <<<"$pool" 2>/dev/null) || pool=null

summary=$(jq -cn --argjson stoppedAt "$stoppedAt" --argjson lease "$lease" --argjson ended "$ended" --argjson machine "$machine" \
  --argjson renewedAt "$renewedAt" --argjson current "$current" --argjson launches "$launches" --argjson removals "$removals" \
  --argjson pool "$pool" --argjson poolIdle "$poolIdle" --argjson signIn "$signIn" --argjson began "$began" \
  --argjson leaseEnded "$leaseEnded" '
  def seconds($from; $to): if ($from | type) == "number" and ($to | type) == "number" then (($to - $from) / 1000 | round) else null end;
  ([$launches[] | select(.worker == $machine)] | first) as $launch |
  (if $current == null then null else [$current.stepRuns[] | select(.step == "onMachine")] | last end) as $run |
  ([$removals[].machine.removedAt | numbers] | max) as $removedAt |
  {
    startedWithNoTask: ($machine != null),
    renewed: ($renewedAt != null),
    tookTaskAfterRenewal: ($run != null and $current.endedAs == "checked" and $machine != null and $run.worker == ("compute:" + $machine) and
      ($run.startedAt | type) == "number" and $renewedAt != null and $run.startedAt > $renewedAt),
    oneMachine: (($launches | length) == 1),
    leaseEnded: ($ended != null and ($ended.active | not)),
    removed: (($removals | length) > 0 and all($removals[]; .launch.state == "ended" and (.machine.removed or (.machine.created | not)))),
    poolIdle: $poolIdle
  } as $checks |
  {
    outcome: (if $stoppedAt == null and all($checks[]; .) then "checked" else "failed" end),
    stoppedAt: $stoppedAt,
    failed: [$checks | to_entries[] | select(.value | not) | .key],
    checks: $checks,
    machine: $machine,
    task: (if $current == null then null else {task: $current.id, outcome: $current.endedAs, machine: $current.fields.machine,
      step: ($run | if . == null then null else {status,endState,error,note} end)} end),
    seconds: {
      untilLaunch: seconds($began; $launch.startedAt),
      untilRenewed: seconds($launch.startedAt; $renewedAt),
      untilTaskOnMachine: seconds($renewedAt; $run.startedAt),
      taskOnMachine: seconds($run.startedAt; $run.endedAt),
      untilRemoved: seconds($leaseEnded; $removedAt),
      total: seconds($began; $removedAt)
    },
    lease: (if $ended == null then null else ($ended | {active,endedAs}) end),
    launches: [$launches[] | {worker,state,result,exitCode}],
    removals: [$removals[] | {worker, launch, machine: (.machine | del(.removedAt))}],
    pool: ($pool | if type == "object" then {counts, launches: (.launches | length), pendingRemoval} else null end),
    signIn: $signIn
  }')
echo "$summary"
jq -e '.outcome == "checked"' <<<"$summary" >/dev/null
