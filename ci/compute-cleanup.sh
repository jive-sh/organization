#!/usr/bin/env bash

retry() {
  local tries=$1 result
  shift
  while true; do
    if "$@"; then return 0; else result=$?; fi
    [[ $result != 2 ]] || return 2
    (( --tries > 0 && SECONDS < deadline )) || return 1
    sleep 10
  done
}

helperRecord() {
  local args
  [[ $1 =~ ^[a-z0-9-]{1,40}$ ]] || return 1
  verifyProofAttachment || return 1
  args=$(jq -cn --arg worker "$pool/$1" '{organization:"jive-sh",worker:$worker}') || return 1
  convex --component computeDigitalOcean records:find "$args" | jq -cse '
    select(length <= 1) | .[0] |
    if . == null then null else {worker, account, region, caller, machineRemovedAt, state, exitCode, endedAt, connection} end'
}

disableProof() {
  local reply
  reply=$(convex computeProof:disable "$proofArgs" | jq -cse 'select(length == 1 and .[0].disabled) | .[0]') || return 1
  fixtureCleaned=$(jq -r .fixtureCleaned <<<"$reply") || return 1
  cleanupWorker=$(jq -r '.placedWorker // ""' <<<"$reply")
}

cleanup() {
  local status=$?
  trap - EXIT
  trap '' INT TERM
  set +e
  deadline=$((SECONDS + 1500))
  retry 4 disableProof || { echo "::error::Cannot confirm proof isolation for $fixture" >&2; exit 1; }
  # A lost submission can leave a queued task. Without the proof input it cannot start.
  retry 80 bash ci/compute-quiescence.sh --proof-stopped >/dev/null ||
    { echo "::error::Proof workers have not drained for $fixture on $share" >&2; exit 1; }
  if [[ -n ${cleanupWorker:-} ]]; then
    local drained
    drained=$(helperRecord "${cleanupWorker#*/}" | jq -ce --arg worker "$cleanupWorker" \
      --arg c "${connection#*:}" --arg a "$COMPUTE_CHECK_ACCOUNT" --arg region "$COMPUTE_CHECK_REGION" '
      select(.worker == $worker and .connection == $c and .account == $a and .region == $region and
        .caller == {organization:"jive-sh",holder:"workflow:computeMountCheck"} and
        (.machineRemovedAt | type == "number" and . > 0)) | {worker,machineRemovedAt}') || exit 1
    proofArgs=$(jq -ce --argjson drained "$drained" '. + {drained:$drained}' <<<"$proofArgs") || exit 1
  fi
  if ${allocationArmed:-false}; then
    if [[ -z ${creation:-} ]]; then
      echo "::error::Ambiguous create for $fixture $share ($providerName). No deletion or second create." >&2
      exit 1
    fi
    retry 12 removeTemporary ||
      { echo "::error::Reconcile $fixture $share ($providerName). Never repeat creation." >&2; exit 1; }
  elif [[ $temporary == false && ${fixtureCleaned:-false} == true ]]; then
    readShare || exit 1
    proofArgs=$(jq -ce --arg id "$shareId" '. + {preserved:$id}' <<<"$proofArgs") || exit 1
    record "Verified exact reserved share $shareId after the bound cleanup step"
  fi
  retry 3 convex computeProof:finish "$proofArgs" >/dev/null || exit 1
  exit "$status"
}
