# Input is the exact sequence of query responses from legacy-compute-fence.sh.
def require($ok; $why): if $ok then . else error($why) end;
def countTasks:
  require(type == "array" and length > 0 and all(.[]; .tasks | type == "number" and . >= 0 and . == floor);
    "Invalid task counts") | map(.tasks) | add // 0;
def keyed:
  require(type == "array" and all(.[]; .worker | test("^jive-compute-test/[^/]+$")) and
    (length == (unique_by(.worker) | length)); "Missing or duplicate worker identity") | INDEX(.worker);
def timestamp: type == "number" and . > 0;

require(length == (if $mode == "--before" then 1 else 3 end); "Incomplete readback") |
.[0] as $plans |
require(($plans | type == "array") and
    ([$plans[] | select(.status != "checks")] | length == 1) and
    ([$plans[] | select(.status == "ready" and .workflow == "computeCheck" and .resource == "machines" and
      .connection == $id and .pool == $pool)] | length == 1);
  "Expected exactly the installed computeCheck/machines attachment") |
($plans[] | select(.status == "ready")) as $plan |
{queued: ($plan.counts.lines | countTasks), running: ($plan.counts.steps | countTasks)} as $counts |
if $mode == "--before" then $counts
else
  .[1] as $fence |
  require($fence.organization == "jive-sh" and $fence.fencedPool == $pool and $fence.active == false and
    ($plans | length == 1) and $plan.live == []; "Unfenced or active legacy launches") |
  require($counts.queued == 0 and $counts.running == 0; "computeCheck still has queued or running tasks") |
  ($fence.launches | keyed) as $launches |
  (.[2] | keyed) as $workers |
  require(all($launches[]; .connection == $id and .state == "ended" and (.endedAt | timestamp) and
    ((.holder == "workflow:computeCheck" and .workflow == "computeCheck" and .resource == "machines") or
     (.holder == "organization:compute-check" and .workflow == null and .resource == null)) and
    (.refused == true or $workers[.worker] != null)); "Ambiguous launch or missing connector record") |
  require(all($workers[]; .account == $team and .caller.organization == "jive-sh" and
    $launches[.worker] != null and .caller.holder == $launches[.worker].holder and
    (.state == "succeeded" or .state == "failed" or .state == "timedOut") and
    (.endedAt | timestamp) and (.machineRemovedAt | timestamp)); "Unmatched, active or unremoved connector worker") |
  $counts + {inventory:[$launches,$workers], fencedPool:$pool, active:0, launches:($launches | length), removed:($workers | length),
    refusedBeforeInsert:([$launches[] | select($workers[.worker] == null)] | length)}
end
