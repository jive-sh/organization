#!/usr/bin/env bash
# The `check` dispatch, after its readback: two ordinary computeCheck tasks on one warm machine. computeCheck keeps its
# machine 120 seconds after each task, so the first task starts a new machine, a second task requested 30 seconds after
# the first ends runs on that same machine, and the machine then exits by itself with code 0 and is removed. Waits until
# every machine the tasks started is confirmed gone, then prints one outcome line: each check, the timings in seconds,
# fixed states and each reason in the launcher's or the connector's own words, which hold no credential. Never echo a
# whole response.
source ci/compute-ci.sh
source ci/compute-team.sh
[[ ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ ]] || exit 1
now() { date +%s%3N; }
deadline=$(($(now) + 1800000))
# How long computeCheck's machine waits for another task (its keepWarm), how long after its first task ends the second
# is requested, and how much longer than its wait a machine may take to exit and report before it is drained.
idleMs=120000
pauseMs=30000
stopMarginMs=180000
# An empty queue and pool make these tasks' launches the only ones, with no older machine left to blame.
bash ci/compute-quiescence.sh --require-idle
verifyProofAttachment
requested=$(now)

# A launch names no task. The pool was idle at the first request, so each computeCheck launch since then is this check's.
readLaunches() {
  convexCli data computeLaunches --limit 20 --format jsonArray | jq -cse --argjson since "$requested" '
    if length == 0 then [] else select(length == 1 and (.[0] | type == "array")) | .[0] end |
    [.[] | select(.workflow == "computeCheck" and .startedAt >= $since) | {worker,state,result,exitCode,startedAt,endedAt}]'
}

requestTask() {
  convex workflows:createTask "$(jq -cn --arg by "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" \
    '{workflow:"computeCheck",event:"request",fields:{requestedBy:$by}}')" | jq -er 'select(type == "string" and length > 0)'
}

# Waits on the task `$1` until it ends, its step fails, or a launch ends before reaching a machine, and leaves it in
# `current` as last read (null if never). After a failed launch the task stays queued, and the launcher starts another
# launch for it on its next wake.
current=null launches=[]
awaitTask() {
  local args reading seen
  args=$(jq -cn --arg task "$1" '{workflow:"computeCheck",task:$task}')
  current=null
  while (($(now) < deadline)); do
    sleep 15
    if ! reading=$(convex workflows:task "$args") || ! seen=$(readLaunches); then continue; fi
    current=$reading launches=$seen
    if jq -e '.endedAs != null or any(.stepRuns[]; .step == "onMachine" and .status == "failed")' <<<"$current" >/dev/null; then return; fi
    if jq -e 'any(.[]; .state == "ended" and ((.result // "") | startswith("not started:")))' <<<"$launches" >/dev/null; then return; fi
  done
}

first=null second=null secondRequested=null
task=$(requestTask)
jq -cn --arg task "$task" '{task:$task}'
awaitTask "$task"
first=$current
if jq -e '.endedAs == "checked"' <<<"$first" >/dev/null; then
  firstEnded=$(jq -er '[.stepRuns[] | select(.step == "onMachine")] | last | .endedAt | numbers' <<<"$first")
  pause=$(((firstEnded + pauseMs - $(now)) / 1000))
  if ((pause > 0)); then sleep "$pause"; fi
  secondRequested=$(now)
  if task=$(requestTask); then
    jq -cn --arg task "$task" '{task:$task}'
    awaitTask "$task"
    second=$current
  fi
fi

# The machines' states, one per launch since the first request: the launcher's record of the launch and the connector's
# record of when the droplet and firewall were confirmed gone.
removals=[]
readRemovals() {
  local worker launch record read=[]
  while IFS= read -r worker; do
    [[ $worker =~ ^jive-compute-test/[a-z0-9-]{1,40}$ ]] || return 1
    launch=$(convex computeLauncher:launched "$(jq -cn --arg worker "$worker" '{worker:$worker}')") || return 1
    record=$(convex --component computeDigitalOcean records:find "$(jq -cn --arg worker "$worker" '{organization:"jive-sh",worker:$worker}')") || return 1
    read=$(jq -cn --argjson read "$read" --arg worker "$worker" --argjson launch "$launch" --argjson record "$record" '
      $read + [{worker: $worker, launch: ($launch | {state,result,exitCode,startedAt,endedAt}),
        machine: (if $record == null then {created:false,removed:false}
          else {created:true,removed:($record.machineRemovedAt != null),stoppedAt:$record.endedAt,removedAt:$record.machineRemovedAt,
            state:$record.state,exitCode:$record.exitCode,failure:$record.failure} end)}]') || return 1
  done < <(jq -r '.[].worker' <<<"$launches")
  removals=$read
}

# Every machine stops by itself once it has waited idleMs for a task. One still running stopMarginMs after that is drained
# through the launcher, which tells it to stop and then removes it, so a failed check leaves no machine behind.
lastEnded=$(jq -n --argjson first "$first" --argjson second "$second" '
  [$first, $second | select(. != null) | .stepRuns[] | select(.step == "onMachine") | .endedAt | numbers] | max // null')
if [[ $lastEnded == null ]]; then lastEnded=$(now); fi
stopBy=$((lastEnded + idleMs + stopMarginMs))
drained=[]
while true; do
  if seen=$(readLaunches); then launches=$seen; fi
  if readRemovals && jq -e 'all(.[]; .launch.state == "ended" and (.machine.removed or (.machine.created | not)))' <<<"$removals" >/dev/null; then
    break
  fi
  if (($(now) >= stopBy)); then
    while IFS= read -r worker; do
      [[ $worker =~ ^jive-compute-test/[a-z0-9-]{1,40}$ ]] || continue
      convex computeLauncher:settle "$(jq -cn --arg worker "$worker" \
        '{worker:$worker,ended:false,result:"drained by the compute check: the machine did not stop by itself"}')" >/dev/null || continue
      drained=$(jq -cn --argjson drained "$drained" --arg worker "$worker" '$drained + [$worker]')
    done < <(jq -r --argjson drained "$drained" '.[] | select(.state != "ended" and (.worker | IN($drained[]) | not)) | .worker' <<<"$launches")
  fi
  (($(now) < deadline)) || break
  sleep 15
done

if ! signIn=$(convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}' |
  jq -ce --arg id "${connection#*:}" '[.[] | select(.connection == $id) | .status._tag] | select(length == 1) | .[0]'); then
  signIn='"unreadable"'
fi
# The pool must be idle again: no queued or running task, no live launch and no machine left to remove.
if pool=$(bash ci/compute-quiescence.sh --require-idle); then poolIdle=true; else poolIdle=false; fi
pool=$(jq -cs 'map(objects) | first // null' <<<"$pool" 2>/dev/null) || pool=null

summary=$(jq -cn --argjson first "$first" --argjson second "$second" --argjson launches "$launches" --argjson removals "$removals" \
  --argjson drained "$drained" --argjson pool "$pool" --argjson poolIdle "$poolIdle" --argjson signIn "$signIn" \
  --argjson requested "$requested" --argjson secondRequested "$secondRequested" --argjson idleMs "$idleMs" --argjson stopMarginMs "$stopMarginMs" '
  def seconds($from; $to): if ($from | type) == "number" and ($to | type) == "number" then (($to - $from) / 1000 | round) else null end;
  def runOf($task): if $task == null then null else [$task.stepRuns[] | select(.step == "onMachine")] | last end;
  def outcomeOf($task): if $task == null then "notRequested"
    elif $task.endedAs != null then $task.endedAs
    elif runOf($task).status == "failed" then "stepFailed"
    elif any($launches[]; .state == "ended" and ((.result // "") | startswith("not started:"))) then "notStarted"
    else "notEndedInTime" end;
  def taskOf($task): if $task == null then null else {task: $task.id, outcome: outcomeOf($task), machine: $task.fields.machine,
    step: (runOf($task) | if . == null then null else {status,endState,error,note} end)} end;
  runOf($first) as $run1 | runOf($second) as $run2 |
  ($run1.worker // "" | ltrimstr("compute:")) as $machine |
  ([$removals[] | select(.worker == $machine)] | first) as $warm |
  {
    firstChecked: (outcomeOf($first) == "checked" and any($launches[]; .worker == $machine)),
    secondChecked: (outcomeOf($second) == "checked"),
    sameMachine: ($run2 != null and $machine != "" and $run2.worker == $run1.worker),
    oneMachine: (($launches | length) == 1),
    stoppedByItself: (($removals | length) > 0 and ($drained | length) == 0 and
      all($removals[]; .machine.exitCode == 0)),
    removedAfterIdle: ($warm != null and $warm.machine.removed and ($run2.endedAt | type) == "number" and ($warm.machine.stoppedAt | type) == "number" and
      ($warm.machine.stoppedAt - $run2.endedAt) >= $idleMs and ($warm.machine.stoppedAt - $run2.endedAt) <= $idleMs + $stopMarginMs),
    poolIdle: $poolIdle
  } as $checks |
  {
    outcome: (if all($checks[]; .) then "checked" else "failed" end),
    failed: [$checks | to_entries[] | select(.value | not) | .key],
    checks: $checks,
    tasks: [taskOf($first), taskOf($second)],
    machine: (if $machine == "" then null else $machine end),
    seconds: {
      untilLaunch: seconds($requested; ($launches | first | .startedAt)),
      untilFirstOnMachine: seconds(($launches | first | .startedAt); $run1.startedAt),
      firstOnMachine: seconds($run1.startedAt; $run1.endedAt),
      secondRequestedAfterFirst: seconds($run1.endedAt; $secondRequested),
      untilSecondOnMachine: seconds($secondRequested; $run2.startedAt),
      secondOnMachine: seconds($run2.startedAt; $run2.endedAt),
      untilStopped: seconds($run2.endedAt; $warm.machine.stoppedAt),
      untilRemoved: seconds($run2.endedAt; $warm.machine.removedAt),
      total: seconds($requested; ([$removals[].machine.removedAt | numbers] | max))
    },
    launches: [$launches[] | {worker,state,result,exitCode}],
    removals: [$removals[] | {worker, launch: (.launch | {state,result,exitCode}), machine: (.machine | del(.stoppedAt, .removedAt))}],
    drained: $drained,
    pool: ($pool | if type == "object" then {counts, launches: (.launches | length), pendingRemoval} else null end),
    signIn: $signIn
  }')
echo "$summary"
jq -e '.outcome == "checked"' <<<"$summary" >/dev/null
