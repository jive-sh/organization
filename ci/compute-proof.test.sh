#!/usr/bin/env bash
# GitHub CI only. Exercise the same recovery code with no deployment key, cloud account or network calls.
set -Eeuo pipefail
trap 'printf "Synthetic proof assertion failed at %s:%s\n" "${BASH_SOURCE[0]}" "$LINENO" >&2' ERR
source ci/compute-team.sh
source ci/compute-storage.sh
source ci/compute-temporary.sh
source ci/compute-cleanup.sh
pool=jive-compute-test
share=$pool/fixture
connection=computeDigitalOcean:fixture
providerName=jive-jive-compute-test-fixture
fixture=proof-0123456789abcdef0123456789abcdef
COMPUTE_CHECK_REGION=nyc2
COMPUTE_CHECK_ACCOUNT=fixture
deadline=$((SECONDS + 30))
work=$(mktemp -d)
GITHUB_STEP_SUMMARY="$work/evidence"
trap 'rm -f "$work/evidence" "$work/calls" "$work/allocated"; rmdir "$work"' EXIT
GITHUB_RUN_ID=42
GITHUB_RUN_ATTEMPT=1
job=42-1
holder=repository:fixture
reservedId=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa
createdId=bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb
vpcId=cccccccc-cccc-cccc-cccc-cccccccccccc
plan='{"organization":"jive-sh","pool":"jive-compute-test","account":"fixture","connection":"computeDigitalOcean:fixture",
  "run":"42","attempt":"1","region":"nyc2","vpc":"default","complete":true,
  "reservations":[{"id":"jive-compute-test/fixture","shareId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    "exclusive":true,"region":"nyc2","vpc":"default","sizeGib":50}]}'
for changed in '.reservations[0].vpc="wrong"' '.reservations[0].exclusive=false' '.reservations=[]' \
  '.reservations += .reservations' '.account="wrong"' '.complete=false' '.attempt="2"' \
  '.reservations[0].region="wrong"' '.reservations[0].id="another-pool/fixture"' 'del(.reservations[0].shareId)'; do
  if chooseStorage "$(jq -c "$changed" <<<"$plan")" 2>/dev/null; then exit 1; fi
done
chooseStorage "$plan"
[[ $temporary == false && $share == jive-compute-test/fixture ]]
selected='{"connection":"fixture","account":{"id":"fixture"},"expiresAt":null}'
foreign='{"connection":"other","account":{"id":"other-team"}}'
roster="[$foreign,$selected]"
convex() {
  [[ $1 == --component && $2 == computeDigitalOcean ]] || exit 1
  if [[ $3 == connection:forOrganization ]]; then
    [[ $4 == '{"organization":"jive-sh"}' ]] || exit 1
    printf '%s\n' "$roster"
    return
  fi
  [[ $3 == filesystems:getExact ]] || exit 1
  echo lookup >> "$work/calls"
  jq -e --arg id "$reservedId" '.id == "jive-compute-test/fixture" and .connection == "fixture" and .shareId == $id and
    .caller == {organization:"jive-sh",holder:"repository:fixture"}' <<<"$4" >/dev/null || exit 1
  jq -cn --arg id "$readId" --arg vpc "$vpcId" '{status:"found",shareId:$id,region:"nyc2",vpcIds:[$vpc],ready:true}'
}
# The paid job refuses ambiguous attachments before the first call and on each recheck.
# The installed workflow fixture still exercises two sign-ins to the same team.
(
  trap - EXIT
  readId=$reservedId
  : > "$work/calls"
  verifyProofAttachment
  readShare
  [[ $(cat "$work/calls") == lookup ]]
  : > "$work/calls"
  sibling='{"connection":"shared","account":{"id":"fixture"},"expiresAt":1,"resources":[]}'
  rebound='{"connection":"fixture","account":{"id":"other-team"},"expiresAt":null}'
  for roster in "[$rebound]" '[]' "[$foreign]" "[$sibling]" "[$selected,$selected]" "[$sibling,$selected]" \
    "[$selected,$sibling]" "[$selected,{}]" "[$selected] [$selected]"; do
    if verifyProofAttachment 2>/dev/null; then exit 1; fi
    if readShare 2>/dev/null; then exit 1; fi
    [[ ! -s $work/calls ]]
  done
)
readId=$createdId
if readShare; then exit 1; fi
readId=$reservedId
if readShare; then exit 1; fi
chooseStorage "$plan"
readShare

# Reserved fixtures are cleaned only by the bound workflow; CI reads the exact preserved share.
(
  trap - EXIT
  proofArgs='{}'
  disableProof() { fixtureCleaned=true; echo disable; }
  bash() { [[ $2 == --proof-stopped ]] || return 1; echo drained >&3; }
  readShare() { echo preserved; }
  convex() {
    [[ $1 == computeProof:finish ]] || return 1
    jq -e --arg id "$reservedId" '. == {preserved:$id}' <<<"$2" >/dev/null || return 1
    echo finish >&3
  }
  record() { :; }
  false
  cleanup
) 3>"$work/calls" >&3 && exit 1
[[ $(cat "$work/calls") == $'disable\ndrained\npreserved\nfinish' ]]

# Only the temporary region hint comes from the old mountless worker.
(
  trap - EXIT
  convex() {
    [[ $1 == computeProof:priorPlacement ]] || return 1
    jq -c "$change" <<<'{"worker":"jive-compute-test/prior","legacy":false}'
  }
  helperRecord() {
    [[ $1 == prior ]] || return 1
    jq -cn --arg region "$region" '{worker:"jive-compute-test/prior",account:"fixture",region:$region,
      caller:{organization:"jive-sh",holder:"workflow:computeCheck"},connection:"fixture",state:"succeeded",exitCode:0,
      endedAt:3,machineRemovedAt:4}' | jq -c "$providerChange"
  }
  region=nyc2
  providerChange=.
  for change in 'null' '.legacy=null' '.worker="other/prior"' '.,.'; do
    if measurePlacement; then exit 1; fi
  done
  change=.
  region=ams3
  if measurePlacement; then exit 1; fi
  region=nyc2
  measurePlacement
  [[ $placementWorker == "$pool/prior" ]]
  for providerChange in '.connection="sibling"' 'del(.connection)' '.account="other"' '.worker="other/prior"' \
    '.caller.holder="workflow:other"' '.state="failed"' '.exitCode=1' '.endedAt=null' '.machineRemovedAt=null' \
    '.region="nyc2\n"' '.,.' 'null'; do
    if measurePlacement; then exit 1; fi
    [[ $COMPUTE_CHECK_REGION == nyc2 ]]
  done
  providerChange=.
  measurePlacement
  [[ $COMPUTE_CHECK_REGION == nyc2 ]]
  change='.legacy=true'
  providerChange='del(.connection)'
  measurePlacement
  [[ $COMPUTE_CHECK_REGION == nyc2 ]]
  providerChange='.connection="sibling"'
  if measurePlacement; then exit 1; fi
)

# Exercise storage priority, changes under the lock and rate parsing without network access.
(
  trap - EXIT
  localRoot=$work/storage
  mkdir -p "$localRoot/ci"
  cp ci/compute-account.jq "$localRoot/ci/"
  trap 'rm -rf -- "$localRoot"' EXIT
  cd "$localRoot"
  page='<p>Standard NFS shares cost $0.15 per GiB per month, with no additional surcharge.</p><p>Minimum share size: 50 GiB (Standard) or 500 GiB (High Performance).</p>'
  [[ $(standardPriceFromPage <<<"$page") == 750 ]]
  for bad in "${page/0.15/0.16}" "${page/Standard/Unknown}" "${page/500 GiB/50 GiB}" 'unavailable'; do
    if standardPriceFromPage <<<"$bad" >/dev/null; then exit 1; fi
  done
  standardPrice() { touch priced; standardPriceFromPage <<<"$page"; }
  COMPUTE_PROOF_MODE=proof-temporary
  if selectProofStorage; then exit 1; fi
  jq 'del(.run,.attempt)' <<<"$plan" > ci/compute-reservations.json
  placementWorker=$pool/prior
  selectProofStorage
  [[ $temporary == false && $share == "$pool/fixture" && ! -e priced ]]
  jq 'del(.run,.attempt) | .reservations[0].exclusive=false' <<<"$plan" > ci/compute-reservations.json
  if verifyStorageSelection; then exit 1; fi
  if selectProofStorage; then exit 1; fi
  [[ ! -e priced ]]
  jq 'del(.run,.attempt)' <<<"$plan" > ci/compute-reservations.json
  COMPUTE_PROOF_MODE=proof-reserved
  selectProofStorage
  [[ $temporary == false && $share == "$pool/fixture" ]]
  rm ci/compute-reservations.json
  if selectProofStorage; then exit 1; fi
  [[ ! -e priced ]]
  COMPUTE_PROOF_MODE=proof-temporary
  jq 'del(.run,.attempt) | .reservations=[]' <<<"$plan" > ci/compute-reservations.json
  selectProofStorage
  [[ $temporary == true && $share == "$pool/compute-check-temporary" && $sizeGib == 50 && -e priced ]]
  [[ $placementWorker == "$pool/prior" && $allocationArmed == false ]]
  verifyStorageSelection
  proofGrants() { printf '%s\n' "$ownerGrants"; }
  ownerGrants='[]'
  if verifyProofGrants; then exit 1; fi
  ownerGrants=$(jq -cn --arg holder "$holder" --arg pool "$pool" --arg share "$share" '[
    {holder:"workflow:computeMountCheck",resourceType:"worker",permission:"run",instance:$pool,names:"createdIn"},
    {holder:$holder,resourceType:"filesystem",permission:"administer",instance:$share,names:"resource"}
  ]')
  verifyProofGrants
  ownerGrants=$(jq -c '.[1].instance = "jive-compute-test/another-share"' <<<"$ownerGrants")
  if verifyProofGrants; then exit 1; fi
  jq 'del(.run,.attempt)' <<<"$plan" > ci/compute-reservations.json
  if verifyStorageSelection; then exit 1; fi
)

# Missing or conflicting reservation evidence cannot fall through to a paid allocation.
COMPUTE_CHECK_TEMPORARY=$pool
candidate=$(jq -c '.temporary={id:"jive-compute-test/compute-check-temporary",exclusive:true,monthCents:750}' <<<"$plan")
chooseStorage "$candidate"
[[ $temporary == false && $share == "$pool/fixture" ]]
for change in '.reservations[0].exclusive=false' '.reservations += .reservations' \
  '.reservations=[] | .temporary.monthCents=751' '.reservations=[] | .temporary.exclusive=false' '.reservations=[] | .temporary.id="jive-compute-test/compute-check-43-1"'; do
  if chooseStorage "$(jq "$change" <<<"$candidate")"; then exit 1; fi
done
chooseStorage "$(jq '.reservations=[]' <<<"$candidate")"
[[ $temporary == true && $providerName == jive-jive-compute-test-compute-check-temporary ]]
proofArgs=$(jq -cn --arg fixture "$fixture" '{fixture:$fixture}')
: > "$work/calls"
createdReply=$(jq -cn --arg id "$createdId" '{status:"created",shareId:$id,region:"nyc2"}')
convex() {
  case "$1" in
    computeProof:arm)
      [[ $2 == "$proofArgs" ]] || return 1
      echo 1 ;;
    computeProof:allocated)
      jq -e --arg f "$fixture" --argjson receipt "$createdReply" \
        '. == {fixture:$f,creation:$receipt}' <<<"$2" >/dev/null || return 1
      jq -cn --arg id "$createdId" '$id' ;;
    computeProof:removing)
      jq -e --arg f "$fixture" --arg id "$createdId" '. == {fixture:$f,shareId:$id}' <<<"$2" >/dev/null || return 1
      echo 2 ;;
    *) return 1 ;;
  esac
  echo "$1" >> "$work/calls"
}
filesystemCall() {
  case "$1" in
    createFresh)
      jq -e '. == {region:"nyc2",sizeGib:50}' <<<"$2" >/dev/null || return 1
      [[ ! -e $work/allocated ]] || return 1
      : > "$work/allocated"
      echo "$1" >> "$work/calls"
      if [[ $response == lost ]]; then return 1; fi
      jq -c "$response" <<<"$createdReply" ;;
    getExact)
      jq -e --arg id "$createdId" '. == {shareId:$id}' <<<"$2" >/dev/null || return 1
      if [[ -e $work/allocated ]]; then
        jq -cn --arg id "$createdId" --arg vpc "$vpcId" '{status:"found",shareId:$id,region:"nyc2",vpcIds:[$vpc],ready:true}' | jq -c "$change"
      else
        echo '{"status":"missing"}' | jq -c "$change"
      fi ;;
    removeExact)
      jq -e --arg id "$createdId" '. == {shareId:$id}' <<<"$2" >/dev/null || return 1
      rm "$work/allocated"
      echo "$1" >> "$work/calls"
      return 1 ;; # Deletion succeeded but the response never arrived.
    *) return 1 ;;
  esac
}
change=.
for response in lost '.status="refused"' '.status="ready"' 'del(.shareId)' '.shareId="name-only"' '.region="ams3"' '.,.'; do
  (
    trap - EXIT
    if allocateTemporary; then exit 1; fi
    [[ $allocationArmed == true && $owned == false && -e $work/allocated ]]
    if allocateTemporary || removeTemporary; then exit 1; fi
    [[ $(cat "$work/calls") == $'computeProof:arm\ncreateFresh' && -e $work/allocated ]]
  )
  rm "$work/allocated"
  : > "$work/calls"
done
response=.
allocateTemporary
[[ $owned == true && -e $work/allocated ]]
if allocateTemporary; then exit 1; fi
(
  trap - EXIT
  change='.shareId="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"'
  if removeTemporary; then exit 1; fi
  change=.
  if removeTemporary; then exit 1; fi
  [[ -e $work/allocated ]]
)
removeTemporary
[[ ! -e $work/allocated ]]
jq -e --arg id "$createdId" '.removed == {shareId:$id,status:"missing"}' <<<"$proofArgs" >/dev/null
[[ $(cat "$work/calls") == $'computeProof:arm\ncreateFresh\ncomputeProof:allocated\ncomputeProof:removing\nremoveExact' ]]

# Disable the proof and wait for its workers before deleting the temporary share.
(
  trap - EXIT
  disableProof() { echo disable; }
  bash() { [[ $2 == --proof-stopped ]] || return 1; echo drained >&3; }
  removeTemporary() { echo remove-share; }
  convex() { [[ $1 == computeProof:finish ]] || return 1; echo finish >&3; }
  false
  cleanup
) 3>"$work/calls" >&3 && exit 1
[[ $(cat "$work/calls") == $'disable\ndrained\nremove-share\nfinish' ]]
