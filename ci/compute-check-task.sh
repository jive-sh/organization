#!/usr/bin/env bash
# The `check` dispatch, after its readback: one ordinary computeCheck task, waited on until it ends and its machine is
# confirmed gone. Prints only the outcome, timings in seconds, fixed states, and each reason in the launcher's or the
# connector's own words, which hold no credential. Never echo a whole response.
source ci/compute-ci.sh
source ci/compute-team.sh
[[ ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ ]] || exit 1
deadline=$((SECONDS + 1800))
# An empty queue and pool make this task's launch the only one, with no older machine left to blame.
bash ci/compute-quiescence.sh --require-idle
verifyProofAttachment
requested=$(date +%s%3N)
task=$(convex workflows:createTask "$(jq -cn --arg by "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" \
  '{workflow:"computeCheck",event:"request",fields:{requestedBy:$by}}')" | jq -er 'select(type == "string" and length > 0)')
jq -cn --arg task "$task" '{task:$task}'
taskArgs=$(jq -cn --arg task "$task" '{workflow:"computeCheck",task:$task}')

# A launch names no task. The pool was idle at the request, so each computeCheck launch since then is this task's.
readLaunches() {
  convexCli data computeLaunches --limit 20 --format jsonArray | jq -cse --argjson since "$requested" '
    if length == 0 then [] else select(length == 1 and (.[0] | type == "array")) | .[0] end |
    [.[] | select(.workflow == "computeCheck" and .startedAt >= $since) | {worker,state,result,exitCode,startedAt,endedAt}]'
}

# Stop when the task ends, when its step fails, or when a launch ends before reaching a machine. After a failed
# launch the task stays queued, and the launcher starts another launch for it on its next wake.
current=null launches=[]
while (( SECONDS < deadline )); do
  sleep 15
  if ! reading=$(convex workflows:task "$taskArgs") || ! seen=$(readLaunches); then continue; fi
  current=$reading launches=$seen
  if jq -e '.endedAs != null or any(.stepRuns[]; .step == "onMachine" and .status == "failed")' <<<"$current" >/dev/null; then break; fi
  if jq -e 'any(.[]; .state == "ended" and ((.result // "") | startswith("not started:")))' <<<"$launches" >/dev/null; then break; fi
done
[[ $current != null ]] || exit 1

worker=$(jq -nr --argjson task "$current" --argjson launches "$launches" '
  ([$task.stepRuns[] | select(.step == "onMachine" and .worker != null) | .worker | ltrimstr("compute:")] | last) //
  ($launches | first | .worker) // ""')
# The launcher ends the launch and the connector records when the droplet and firewall were confirmed gone.
removal=null
if [[ $worker =~ ^jive-compute-test/[a-z0-9-]{1,40}$ ]]; then
  workerArgs=$(jq -cn --arg worker "$worker" '{worker:$worker}')
  recordArgs=$(jq -cn --arg worker "$worker" '{organization:"jive-sh",worker:$worker}')
  while true; do
    if launch=$(convex computeLauncher:launched "$workerArgs") &&
      record=$(convex --component computeDigitalOcean records:find "$recordArgs"); then
      removal=$(jq -cn --argjson launch "$launch" --argjson record "$record" '
        {launch: ($launch | {state,result,exitCode,startedAt,endedAt}),
         machine: (if $record == null then {created:false,removed:false}
           else {created:true,removed:($record.machineRemovedAt != null),removedAt:$record.machineRemovedAt,
             state:$record.state,exitCode:$record.exitCode,failure:$record.failure} end)}')
      if jq -e '.launch.state == "ended" and (.machine.removed or (.machine.created | not))' <<<"$removal" >/dev/null; then break; fi
    fi
    (( SECONDS < deadline )) || break
    sleep 15
  done
fi
if ! signIn=$(convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}' |
  jq -ce --arg id "${connection#*:}" '[.[] | select(.connection == $id) | .status._tag] | select(length == 1) | .[0]'); then
  signIn='"unreadable"'
fi

summary=$(jq -cn --argjson task "$current" --argjson launches "$launches" --argjson removal "$removal" \
  --argjson signIn "$signIn" --argjson requested "$requested" '
  def seconds($from; $to): if ($from | type) == "number" and ($to | type) == "number" then (($to - $from) / 1000 | round) else null end;
  ([$task.stepRuns[] | select(.step == "onMachine")] | last) as $run |
  (if $removal == null then ($launches | first) else $removal.launch end) as $launch |
  {
    outcome: (if $task.endedAs != null then $task.endedAs
      elif $run.status == "failed" then "stepFailed"
      elif any($launches[]; .state == "ended" and ((.result // "") | startswith("not started:"))) then "notStarted"
      else "notEndedInTime" end),
    task: $task.id,
    machine: $task.fields.machine,
    seconds: {
      untilLaunch: seconds($requested; $launch.startedAt),
      untilOnMachine: seconds($launch.startedAt; $run.startedAt),
      onMachine: seconds($run.startedAt; $run.endedAt),
      untilRemoved: seconds($run.endedAt; $removal.machine.removedAt),
      total: seconds($requested; $removal.machine.removedAt)
    },
    launches: [$launches[] | {worker,state,result,exitCode}],
    step: (if $run == null then null else {status:$run.status,endState:$run.endState,error:$run.error,note:$run.note} end),
    removal: $removal,
    signIn: $signIn
  }')
echo "$summary"
if ! jq -e '.outcome == "checked" and .removal.launch.state == "ended" and .removal.machine.removed' <<<"$summary" >/dev/null; then
  bash ci/compute-quiescence.sh
  exit 1
fi
bash ci/compute-quiescence.sh --require-idle
