#!/usr/bin/env bash
# The legacy rollout snapshot covers the test pool. Proof cleanup looks only at its own workflow holder.
source ci/compute-ci.sh
[[ $# -le 1 ]] || exit 1
case ${1:-} in
  ""|--require-idle) workflow=computeCheck; proof=false ;;
  --proof-idle|--proof-stopped) workflow=computeMountCheck; proof=true ;;
  *) exit 1 ;;
esac
counts=$(convex workflows:counts "$(jq -cn --arg workflow "$workflow" '{workflow:$workflow}')" |
  jq -ce '{queued: ([.lines[].tasks] | add // 0), running: ([.steps[].tasks] | add // 0)}')
launches=$(convex --inline-query "
  const rows = await Promise.all(['starting', 'running'].map(state =>
    ctx.db.query('computeLaunches').withIndex('by_state', q => q.eq('state', state)).collect()))
  return rows.flat().filter(row => row.worker.startsWith('jive-compute-test/') &&
    (!$proof || row.workflow === 'computeMountCheck'))
    .map(({worker, workflow, state, deadline}) => ({worker, workflow, state, deadline}))")
pending=$(convex --component computeDigitalOcean --inline-query "
  const rows = await ctx.db.query('workers').withIndex('by_organization_and_worker',
    q => q.eq('organization', 'jive-sh').gte('worker', 'jive-compute-test/').lt('worker', 'jive-compute-test0')).collect()
  return rows.filter(row => (!$proof || row.caller.holder === 'workflow:computeMountCheck') &&
    (row.machineRemovedAt === null || row.endedAt === null)).map(({worker, state}) => ({worker, state}))")
jq -en --argjson counts "$counts" --argjson launches "$launches" --argjson pending "$pending" --arg mode "${1:-}" '
  {counts:$counts, launches:$launches, pendingRemoval:$pending},
  ($mode == "" or
    (($mode == "--proof-stopped" or ($counts.queued == 0 and $counts.running == 0)) and
      ($launches | length) == 0 and ($pending | length) == 0))'
