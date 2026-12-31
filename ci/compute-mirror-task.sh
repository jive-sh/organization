#!/usr/bin/env bash
# The `mirror` dispatch, after its readback: the git mirror proof of jive-sh/workflow-platform#60. computeMirrorCheck
# keeps bare git mirrors on a share that its machines mount, two at a time. Its CPU budget is 0 until
# computeMirrorCheck:begin, which binds `source` to jive-sh/workflow-platform through the GitHub connection this run is
# given, creates the one share the repository's grant allows, binds it once it is ready and raises the budget to 2. The
# organization ends that lease by itself 45 minutes later, and the end removes the share. The run asks for four tasks on
# main: a first one that fills the mirror, a second on the same warm machine that only fetches, then one that holds the
# mirror's lock and one that must wait for it; it removes the holder's machine while it holds the lock, and the waiter
# must then get the lock and finish. It ends its lease as soon as the tasks are done, and at once on any failure, an
# unexpected error included; then it waits until every machine and the share are confirmed gone. It prints one line per
# part as it goes, and one outcome line: each check, the timings in seconds and each reason in the launcher's or the
# connector's own words, which hold no credential. Never echo a whole response.
source ci/compute-ci.sh
source ci/compute-team.sh
[[ ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ ]] || exit 1
[[ ${COMPUTE_MIRROR_REGION:-} =~ ^[a-z]+[0-9]+$ && ${COMPUTE_MIRROR_SOURCE:-} =~ ^[a-z0-9]{16,64}$ ]] || exit 1
# The mirror check's machines run on the same pool as the other compute checks.
jq -e --arg pool "$pool" '[.jive.organization.resources[] | select(.workflow == "computeMirrorCheck")] ==
  [{workflow:"computeMirrorCheck",resource:"machines",provider:"compute",name:"computeCheckWorkers",type:"worker"}]' package.json >/dev/null
now() { date +%s%3N; }
workflow=computeMirrorCheck
repo=jive-sh/workflow-platform
branch=main
requestedBy=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT
# How long each part may take before the run gives up on it: the share to be ready, one task to end (a machine to start
# and install git, a fetch, a fresh clone and a read on a second machine), the holder to have its lock, the waiter's run
# to be taken, and the removal of every machine and the share once the lease has ended.
shareMs=900000
taskMs=1200000
lockMs=600000
removalMs=1800000
# The holder holds the lock 540 seconds, the most its step allows. The waiter is asked for 90 seconds after the holder's
# run is taken, once it has fetched, cloned once more and taken the lock; the holder's machine is removed 30 seconds after
# the waiter's run is taken. A waiter that gets the lock before 540 seconds have passed got it because the machine died.
holdSeconds=540
holdAfterMs=90000
killAfterMs=30000

stoppedAt=null lease=null ended=null view=null killed=null killedAt=null launches=[] removals=[] tasks={} pool=null
began=$(now)
leaseEnded=$began
say() { printf '[+%ss] %s\n' "$((($(now) - began) / 1000))" "$*"; }
# The part of the run where it stopped before its end, if it did: begin, share, first, warm, lock, end.
stopAt() { if [[ $stoppedAt == null ]]; then stoppedAt=$(jq -cn --arg phase "$1" '$phase'); fi; }
workflowArgs=$(jq -cn --arg workflow "$workflow" '{workflow:$workflow}')
leaseView() { jq -ce 'select(type == "object" and (.lease | type) == "string") | {lease,active,region,share,shareId,readyAt,readyChecks,removalAttempts,nextRemovalAt,endedAs,removedAt,reason}'; }
readLease() { convex computeMirrorCheck:lease "$(jq -cn --argjson lease "$lease" '{lease:$lease.lease}')" | leaseView; }
queued() { convex workflows:counts "$workflowArgs" | jq -e '([.lines[].tasks] | add // 0) + ([.steps[].tasks] | add // 0)'; }

# A launch names no task. The pool was idle at begin, so each computeMirrorCheck launch since then is this lease's.
readLaunches() {
  convexCli data computeLaunches --limit 20 --format jsonArray | jq -cse --argjson since "$began" --arg workflow "$workflow" '
    if length == 0 then [] else select(length == 1 and (.[0] | type == "array")) | .[0] end |
    [.[] | select(.workflow == $workflow and .startedAt >= $since) | {worker,state,result,exitCode,startedAt,endedAt}]'
}

# The machines' states, one per launch of the lease: the launcher's record and the connector's record of when the
# droplet and firewall were confirmed gone.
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

# Asks for one task on main, with `$2` as its fields beyond requestedBy, and records it under the name `$1`.
requestTask() {
  local task
  task=$(convex workflows:createTask "$(jq -cn --arg workflow "$workflow" --arg by "$requestedBy" --argjson more "$2" \
    --arg repo "$repo" --arg branch "$branch" \
    '{workflow:$workflow,event:"request",fields:({requestedBy:$by} + $more),affinityBranch:{repo:$repo,branch:$branch}}')" |
    jq -ce 'select(type == "string" and length > 0)') || return 1
  tasks=$(jq -c --arg name "$1" --argjson task "$task" '.[$name] = {task:$task,read:null,reports:[]}' <<<"$tasks")
}
taskId() { jq -c --arg name "$1" '.[$name].task' <<<"$tasks"; }
# The task `$1`'s ID, as the lines the run prints show it.
taskName() { jq -r --arg name "$1" '.[$name].task' <<<"$tasks"; }
# Reads the task `$1` and what its steps kept, into `tasks`.
readTask() {
  local id reading reports
  id=$(taskId "$1")
  reading=$(convex workflows:task "$(jq -cn --arg workflow "$workflow" --argjson task "$id" '{workflow:$workflow,task:$task}')") || return 1
  reports=$(convex computeMirrorCheck:reports "$(jq -cn --argjson task "$id" '{task:$task}')" | jq -ce 'select(type == "array")') || reports=[]
  tasks=$(jq -c --arg name "$1" --argjson reading "$reading" --argjson reports "$reports" '
    .[$name].read = ($reading | {endedAs, stepRuns: [.stepRuns[] | {step,status,worker,startedAt,endedAt,endState,error,note}]}) |
    .[$name].reports = $reports' <<<"$tasks")
}
# Whether the task `$1` has ended, or a step of it failed.
isOver() { jq -e --arg name "$1" '.[$name].read | . != null and (.endedAs != null or any(.stepRuns[]; .status == "failed"))' <<<"$tasks" >/dev/null; }
# Waits until the task `$1` is over, or `$2` milliseconds from now.
awaitTask() {
  local until=$(($(now) + $2))
  while true; do
    sleep 15
    if readTask "$1" && isOver "$1"; then return 0; fi
    if (($(now) >= until)); then return 1; fi
  done
}
# The newest run of the step `$2` of the task `$1`, or null.
runOf() { jq -c --arg name "$1" --arg step "$2" '[.[$name].read.stepRuns[]? | select(.step == $step)] | last' <<<"$tasks"; }

# Ends this job's lease, which lowers the budget so that the launcher drains the machines, and schedules the share's
# removal. Once only.
endLease() {
  local args attempt
  [[ $lease != null && $ended == null ]] || return 0
  args=$(jq -cn --argjson lease "$lease" --arg endedAs "$1" '{lease:$lease.lease,endedAs:$endedAs}')
  for attempt in 1 2 3; do
    if ended=$(convex computeMirrorCheck:end "$args" | leaseView); then
      leaseEnded=$(now)
      return 0
    fi
    ended=null
    sleep 15
  done
  return 1
}

# Waits until every machine of the lease has ended and is confirmed removed and the share is confirmed removed, or
# `removalMs` after the lease ended. The organization goes on removing the share after that, each hour, until it is gone.
awaitRemoval() {
  local seen reading until=$((leaseEnded + removalMs))
  while true; do
    if seen=$(readLaunches); then launches=$seen; fi
    if reading=$(readLease); then view=$reading; fi
    if readRemovals && jq -e 'all(.[]; .launch.state == "ended" and (.machine.removed or (.machine.created | not)))' <<<"$removals" >/dev/null &&
      jq -e '.share == "removed"' <<<"$view" >/dev/null; then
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
    jq -cn --argjson view "$view" --argjson removals "$removals" \
      '{outcome:"failed",stoppedAt:"interrupted",lease:($view | if . == null then null else {active,share,endedAs} end),
        removals:[$removals[] | {worker, launch, machine: (.machine | del(.removedAt))}]}'
    ((status != 0)) || status=1
  fi
  exit "$status"
}
trap onExit EXIT
trap 'exit 130' INT TERM

# An empty queue and pool make this lease's machines the only ones, with no older machine left to blame.
bash ci/compute-quiescence.sh --require-idle >/dev/null
[[ $(queued) == 0 ]]
verifyProofAttachment

began=$(now)
beginArgs=$(jq -cn --arg by "$requestedBy" --arg region "$COMPUTE_MIRROR_REGION" --arg source "$COMPUTE_MIRROR_SOURCE" \
  '{requestedBy:$by,region:$region,source:$source}')
if begun=$(convex computeMirrorCheck:begin "$beginArgs"); then
  if ! lease=$(jq -ce 'select(.status == "begun") | {lease,expiresAt}' <<<"$begun"); then
    # Refused: nothing was bound or created, so there is nothing to end or remove.
    lease=null
    jq -c '{outcome:"failed",stoppedAt:"begin",begin:{status,reason}}' <<<"$begun"
    exit 1
  fi
  say "Began lease $(jq -r .lease <<<"$lease"): source bound to $repo; creating jive-compute-test/compute-mirror-temporary in $COMPUTE_MIRROR_REGION. The organization ends the lease by itself in 45 minutes."
else
  lease=null
  stopAt begin
  # A lost reply may still have begun the lease: find it by this job, to end it at once below.
  if found=$(convex computeMirrorCheck:leaseOfRequest "$(jq -cn --arg by "$requestedBy" '{requestedBy:$by}')" | leaseView); then
    lease=$(jq -c '{lease}' <<<"$found")
  fi
  say "The reply to begin was lost; ending the lease it may have begun."
fi
unset begun

# 1. The share is created and ready, bound to `mirrors`, and the budget is 2.
if [[ $stoppedAt == null ]]; then
  until=$((began + shareMs))
  while true; do
    sleep 15
    if reading=$(readLease); then
      view=$reading
      if jq -e '.active and .share == "ready"' <<<"$view" >/dev/null; then
        say "Share $(jq -r .shareId <<<"$view") is ready after $((($(jq -r .readyAt <<<"$view") - began) / 1000)) s; mirrors is bound to it and the budget is 2."
        break
      fi
      if jq -e '.active | not' <<<"$view" >/dev/null; then
        say "The lease ended before the share was ready: $(jq -r '.reason // "no reason given"' <<<"$view")"
        stopAt share
        break
      fi
    fi
    if (($(now) >= until)); then
      say "The share wasn't ready within $((shareMs / 60000)) minutes."
      stopAt share
      break
    fi
  done
fi

# 2. A first task fills the mirror on one machine and reads it on another, read-only.
if [[ $stoppedAt == null ]]; then
  if requestTask first '{}' && awaitTask first "$taskMs" && jq -e '.first.read.endedAs == "checked"' <<<"$tasks" >/dev/null; then
    say "First task $(taskName first): fetched on $(runOf first fetchFromMirror | jq -r .worker), read on $(runOf first readFromMirror | jq -r .worker), checked."
  else
    say "The first task didn't end checked: $(runOf first fetchFromMirror | jq -c '. // {} | {status,error}') $(runOf first readFromMirror | jq -c '. // {} | {status,error}')"
    stopAt first
  fi
fi

# 3. A second task fetches on the same warm machine, which has the mirror already.
if [[ $stoppedAt == null ]]; then
  if requestTask warm '{}' && awaitTask warm "$taskMs" && jq -e '.warm.read.endedAs == "checked"' <<<"$tasks" >/dev/null; then
    say "Second task $(taskName warm): fetched on $(runOf warm fetchFromMirror | jq -r .worker), checked."
  else
    say "The second task didn't end checked: $(runOf warm fetchFromMirror | jq -c '. // {} | {status,error}')"
    stopAt warm
  fi
fi

# 4. A holder takes the mirror's lock and keeps it; a waiter needs the lock to fetch; the holder's machine is removed
# while it holds the lock, and the waiter must then get it and finish.
if [[ $stoppedAt == null ]]; then
  holderRun=null waiterRun=null
  if requestTask holder "$(jq -cn --argjson seconds "$holdSeconds" '{holdSeconds:$seconds}')"; then
    until=$(($(now) + lockMs))
    while true; do
      sleep 15
      if readTask holder; then holderRun=$(runOf holder fetchFromMirror); fi
      if [[ $holderRun != null ]] && jq -e '.status == "running"' <<<"$holderRun" >/dev/null; then break; fi
      if isOver holder || (($(now) >= until)); then holderRun=null; break; fi
    done
  fi
  if [[ $holderRun == null ]]; then
    say "The holder's run was never taken, or ended before it held the lock."
    stopAt lock
  else
    say "Holder $(taskName holder) runs on $(jq -r .worker <<<"$holderRun"); it holds the lock $holdSeconds s once it has fetched."
    sleep $((holdAfterMs / 1000))
    if requestTask waiter '{}'; then
      until=$(($(now) + lockMs))
      while true; do
        sleep 15
        if readTask waiter; then waiterRun=$(runOf waiter fetchFromMirror); fi
        if [[ $waiterRun != null ]] && jq -e '.status == "running"' <<<"$waiterRun" >/dev/null; then break; fi
        if isOver waiter || (($(now) >= until)); then waiterRun=null; break; fi
      done
    fi
    if [[ $waiterRun == null ]]; then
      say "The waiter's run was never taken."
      stopAt lock
    else
      sleep $((killAfterMs / 1000))
      killed=$(jq -c '.worker | ltrimstr("compute:")' <<<"$holderRun")
      if convex computeLauncher:settle "$(jq -cn --argjson worker "$killed" \
        '{worker:$worker,ended:false,result:"drained by the mirror proof: removed while it holds the mirror lock"}')" >/dev/null; then
        killedAt=$(now)
        say "Removed the holder's machine $(jq -r . <<<"$killed") while it holds the lock; the waiter runs on $(jq -r .worker <<<"$waiterRun")."
      else
        stopAt lock
      fi
      if [[ $stoppedAt == null ]]; then
        if awaitTask waiter "$taskMs" && jq -e '.waiter.read.endedAs == "checked"' <<<"$tasks" >/dev/null; then
          say "Waiter $(taskName waiter) got the lock and ended checked."
        else
          say "The waiter didn't end checked: $(runOf waiter fetchFromMirror | jq -c '. // {} | {status,error}')"
          stopAt lock
        fi
        readTask holder || true
      fi
    fi
  fi
fi

# 5. The lease ends, as checked, or as failed at once after any failure above: the budget is 0 again, both resources are
# unbound, the launcher drains the machines and the organization removes the share. Wait until all are confirmed gone.
if [[ $lease != null ]]; then
  endedAs=checked
  [[ $stoppedAt == null ]] || endedAs=failed
  if endLease "$endedAs"; then say "Ended the lease as $endedAs; waiting for every machine and the share to be removed."; else stopAt end; fi
  if awaitRemoval; then say "Every machine and the share are confirmed removed."; else say "Not everything was confirmed removed within $((removalMs / 60000)) minutes; the organization keeps removing the share, each hour, until it is gone: see removals and lease below."; fi
fi

if ! signIn=$(convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}' |
  jq -ce --arg id "${connection#*:}" '[.[] | select(.connection == $id) | .status._tag] | select(length == 1) | .[0]'); then
  signIn='"unreadable"'
fi
# The pool must be idle again: no queued or running task, no live launch and no machine left to remove.
if pool=$(bash ci/compute-quiescence.sh --require-idle); then poolIdle=true; else poolIdle=false; fi
pool=$(jq -cs 'map(objects) | first // null' <<<"$pool" 2>/dev/null) || pool=null

summary=$(jq -cn --argjson stoppedAt "$stoppedAt" --argjson view "$view" --argjson ended "$ended" --argjson tasks "$tasks" \
  --argjson launches "$launches" --argjson removals "$removals" --argjson pool "$pool" --argjson poolIdle "$poolIdle" \
  --argjson signIn "$signIn" --argjson began "$began" --argjson leaseEnded "$leaseEnded" --argjson killed "$killed" \
  --argjson killedAt "$killedAt" --argjson holdSeconds "$holdSeconds" '
  def seconds($from; $to): if ($from | type) == "number" and ($to | type) == "number" then (($to - $from) / 1000 | round) else null end;
  def run($name; $step): [$tasks[$name].read.stepRuns[]? | select(.step == $step)] | last;
  def report($name; $step): [$tasks[$name].reports[]? | select(.step == $step)] | last;
  # How long the task waited for its checkout: from when its fetch run was taken until its step started.
  def checkoutMs($name): (run($name; "fetchFromMirror").startedAt) as $taken | (report($name; "fetchFromMirror").enteredAt) as $entered |
    if ($taken | type) == "number" and ($entered | type) == "number" then $entered - $taken else null end;
  def fetched($name): report($name; "fetchFromMirror");
  ([$removals[].machine.removedAt | numbers] | max) as $removedAt |
  {
    shareReady: ($view != null and $view.readyAt != null),
    firstChecked: ($tasks.first.read.endedAs == "checked"),
    readOnlyRefusedWrite: ([$tasks[].reports[]? | select(.step == "readFromMirror")] as $reads | ($reads | length) > 0 and all($reads[]; .refusedWrite)),
    readSawFetchedCommit: ([$tasks[] | select(.read.endedAs == "checked") |
      (.reports | map(select(.step == "fetchFromMirror")) | last | .commit) as $fetched |
      (.reports | map(select(.step == "readFromMirror")) | last | .commit) as $read | $fetched != null and $fetched == $read] | length > 0 and all),
    warmOnSameMachine: (run("warm"; "fetchFromMirror").worker != null and run("warm"; "fetchFromMirror").worker == run("first"; "fetchFromMirror").worker),
    warmCheckoutFaster: (checkoutMs("warm") != null and checkoutMs("first") != null and checkoutMs("warm") < checkoutMs("first")),
    holderMachineRemoved: ($killed != null and any($removals[]; .worker == $killed and .machine.removed)),
    waiterGotLockAfterRemoval: ($killedAt != null and fetched("waiter").enteredAt != null and fetched("waiter").enteredAt > $killedAt and
      run("waiter"; "fetchFromMirror").startedAt < $killedAt and
      (fetched("waiter").enteredAt - run("holder"; "fetchFromMirror").startedAt) < ($holdSeconds * 1000)),
    waiterChecked: ($tasks.waiter.read.endedAs == "checked"),
    leaseEnded: ($ended != null and ($ended.active | not)),
    shareRemoved: ($view != null and $view.share == "removed"),
    machinesRemoved: (($removals | length) > 0 and all($removals[]; .launch.state == "ended" and (.machine.removed or (.machine.created | not)))),
    poolIdle: $poolIdle
  } as $checks |
  {
    outcome: (if $stoppedAt == null and all($checks[]; .) then "checked" else "failed" end),
    stoppedAt: $stoppedAt,
    failed: [$checks | to_entries[] | select(.value | not) | .key],
    checks: $checks,
    mirror: {commit: fetched("first").commit, packKib: fetched("warm").mirrorPackKib, freshCloneSeconds: (fetched("first").freshCloneMs | if . == null then null else ./1000 end)},
    seconds: {
      untilShareReady: seconds($began; $view.readyAt),
      firstCheckout: (checkoutMs("first") | if . == null then null else ./1000 end),
      warmCheckout: (checkoutMs("warm") | if . == null then null else ./1000 end),
      waiterCheckout: (checkoutMs("waiter") | if . == null then null else ./1000 end),
      waiterAfterRemoval: seconds($killedAt; fetched("waiter").enteredAt),
      untilRemoved: seconds($leaseEnded; $removedAt),
      total: seconds($began; $removedAt)
    },
    tasks: ($tasks | map_values({task, outcome: .read.endedAs,
      steps: [.read.stepRuns[]? | {step, worker, status, endState, error, note}]})),
    killed: $killed,
    lease: (if $view == null then null else ($view | {active,share,shareId,endedAs,removalAttempts,reason}) end),
    launches: [$launches[] | {worker,state,result,exitCode}],
    removals: [$removals[] | {worker, launch, machine: (.machine | del(.removedAt))}],
    pool: ($pool | if type == "object" then {counts, launches: (.launches | length), pendingRemoval} else null end),
    signIn: $signIn
  }')
echo "$summary"
jq -e '.outcome == "checked"' <<<"$summary" >/dev/null
