#!/usr/bin/env bash

retry() {
  local tries=$1
  shift
  until "$@"; do
    (( --tries > 0 && SECONDS < deadline )) || return 1
    sleep 10
  done
}

helperRecord() {
  # Only validated, run-specific names enter this query. Never print the worker's report or credentials.
  convex --component computeDigitalOcean --inline-query "
    const row = await ctx.db.query('workers').withIndex('by_organization_and_worker',
      q => q.eq('organization', 'jive-sh').eq('worker', '$pool/$1')).unique()
    if (!row) return null
    const {worker, account, region, caller, machineRemovedAt, state, exitCode, endedAt} = row
    return {worker, account, region, caller, machineRemovedAt, state, exitCode, endedAt, connection:row.connection ?? null}"
}

removeHelper() {
  local workerRow
  workerRow=$(helperRecord "$helper") || return 1
  jq -e --arg worker "$pool/$helper" --arg account "$COMPUTE_CHECK_ACCOUNT" --arg region "$COMPUTE_CHECK_REGION" \
    --arg holder "$holder" '.worker == $worker and .account == $account and .region == $region and
    .caller == {holder:$holder,organization:"jive-sh"}' <<<"$workerRow" >/dev/null || return 1
  compute remove "$helperArgs" >/dev/null || true
  compute get "$helperArgs" | jq -e --arg id "$pool/$helper" '
    .status == "found" and .resource.id == $id and .resource.machines == 0' >/dev/null || return 1
  helperRecord "$helper" | jq -e '.machineRemovedAt != null' >/dev/null || return 1
  record "Verified removal of $pool/$helper"
  helper=
}

runHelper() {
  local name=$1 command=$2 spec state reply
  helperRecord "$name" | jq -e '. == null' >/dev/null || return 1
  readShare || return 1
  spec=$(jq -cn --arg pool "$pool" --arg name "$name" --arg fs "$share" --arg script "$command" \
    --arg fixture "$fixture" --arg job "$job" '{spec:{pool:$pool,name:$name,image:"alpine:3.20",cpus:1,memoryGib:1,timeoutSeconds:600,
    environment:{},network:{kind:"none"},filesystems:[{filesystem:$fs,path:"/mnt/compute-check",readOnly:false}],
    command:["sh","-ec",$script,"sh",$fixture,$job]}}') || return 1
  helperArgs=$(jq -cn --arg id "$pool/$name" '{id:$id}') || return 1
  helper=$name
  record "Starting $pool/$name on $share"
  reply=$(compute run "$spec") || return 1
  if jq -e '.status == "refused"' <<<"$reply" >/dev/null &&
     helperRecord "$name" | jq -e '. == null' >/dev/null; then
    helper=
    if [[ $name == "$seed" ]]; then fixtureArmed=false; fi
    return 1
  fi
  jq -e '.status == "ready" or .status == "inProgress"' <<<"$reply" >/dev/null || return 1
  for attempt in {1..70}; do
    (( SECONDS < deadline )) || return 1
    state=$(compute get "$helperArgs" | jq -er --arg id "$pool/$name" '
      select(.status == "found" and .resource.id == $id) | .resource.state') || return 1
    case "$state" in
      succeeded) break ;;
      running|starting) sleep 10 ;;
      *) return 1 ;;
    esac
  done
  [[ $state == succeeded ]] || return 1
  compute get "$helperArgs" | jq -e '.status == "found" and .resource.exitCode == 0' >/dev/null || return 1
  retry 6 removeHelper || return 1
}

seedScript='cd /mnt/compute-check
set -C
mkdir "$1"
cd "$1"
printf "%s:%s\n" "$1" "$2" > owner
printf "jive-compute-check\n" > known.txt'
cleanScript='cd /mnt/compute-check
test ! -L "$1"
if test -d "$1"; then
  test ! -L "$1/owner"
  test "$(cat "$1/owner")" = "$1:$2"
  rm -f "$1/known.txt" "$1/write-probe" "$1/owner"
  rmdir "$1"
fi
test ! -e "$1"'

disableProof() {
  convex computeProof:disable "$proofArgs" | jq -e '.disabled == true' >/dev/null
}

cleanup() {
  local status=$?
  trap - EXIT
  trap '' INT TERM
  set +e
  deadline=$((SECONDS + 1500))
  retry 4 disableProof || { echo "::error::Cannot confirm proof isolation for $fixture" >&2; exit 1; }
  if [[ -n $helper ]]; then
    retry 10 removeHelper || { echo "::error::Unconfirmed worker $pool/$helper for $fixture" >&2; exit 1; }
  fi
  # A lost submission can leave a queued task. Without the proof input it cannot start.
  retry 80 bash ci/compute-quiescence.sh --proof-stopped >/dev/null ||
    { echo "::error::Proof workers have not drained for $fixture on $share" >&2; exit 1; }
  if ${allocationArmed:-false}; then
    if [[ -z ${creation:-} ]]; then
      echo "::error::Ambiguous create for $fixture $share ($providerName). No deletion or second create." >&2
      exit 1
    fi
    retry 12 removeTemporary ||
      { echo "::error::Reconcile $fixture $share ($providerName). Never repeat creation." >&2; exit 1; }
  elif $fixtureArmed; then
    if ! runHelper "$cleaner" "$cleanScript"; then
      if [[ -n $helper ]]; then retry 8 removeHelper || record "Unconfirmed removal of $pool/$helper"; fi
      echo "::error::Unconfirmed reserved fixture cleanup for $share/$fixture" >&2
      exit 1
    fi
    readShare || exit 1
    record "Removed only $fixture from reserved $share"
  fi
  retry 3 convex computeProof:finish "$proofArgs" >/dev/null || exit 1
  exit "$status"
}
