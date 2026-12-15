#!/usr/bin/env bash
# GitHub CI only. Exercise the same recovery code with no deployment key, cloud account or network calls.
set -euo pipefail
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
plan='{"organization":"jive-sh","pool":"jive-compute-test","account":"fixture","connection":"computeDigitalOcean:fixture",
  "run":"42","attempt":"1","region":"nyc2","vpc":"default","complete":true,
  "reservations":[{"id":"jive-compute-test/fixture","exclusive":true,"region":"nyc2","vpc":"default","sizeGib":50}]}'
for changed in '.reservations[0].vpc="wrong"' '.reservations[0].exclusive=false' '.reservations=[]' \
  '.reservations += .reservations' '.account="wrong"' '.complete=false' '.attempt="2"' \
  '.reservations[0].region="wrong"' '.reservations[0].id="another-pool/fixture"'; do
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
  [[ $3 == filesystems:get ]] || exit 1
  echo lookup >> "$work/calls"
  jq -e '.id == "jive-compute-test/fixture" and .connection == "fixture" and
    .caller == {organization:"jive-sh",holder:"repository:fixture"}' <<<"$4" >/dev/null || exit 1
  jq -cn --arg id "$readId" '{status:"found", resource:{id:$id,pool:"jive-compute-test",name:"fixture",
    region:"nyc2",sizeGib:50,state:"ready"}}'
}
# The paid job refuses ambiguous attachments before the first call and on each recheck.
# The installed workflow fixture still exercises two sign-ins to the same team.
(
  trap - EXIT
  verifyScope() { :; }
  post() {
    [[ $1 == compute/run ]] || return 1
    jq -e --arg c "$connection" '. == {connection:$c,spec:{}}' <<<"$2" >/dev/null || return 1
    echo post >> "$work/calls"
  }
  readId=$share
  : > "$work/calls"
  verifyProofAttachment
  compute run '{"spec":{}}'
  readShare
  [[ $(cat "$work/calls") == $'post\nlookup' ]]
  : > "$work/calls"
  sibling='{"connection":"shared","account":{"id":"fixture"},"expiresAt":1,"resources":[]}'
  rebound='{"connection":"fixture","account":{"id":"other-team"},"expiresAt":null}'
  for roster in "[$rebound]" '[]' "[$foreign]" "[$sibling]" "[$selected,$selected]" "[$sibling,$selected]" \
    "[$selected,$sibling]" "[$selected,{}]" "[$selected] [$selected]"; do
    if verifyProofAttachment 2>/dev/null; then exit 1; fi
    if compute run '{"spec":{}}' 2>/dev/null; then exit 1; fi
    if readShare 2>/dev/null; then exit 1; fi
    [[ ! -s $work/calls ]]
  done
)
readId=another-pool/fixture
if readShare; then exit 1; fi
readId=$share
readShare
# Run the actual helper commands against an isolated runner directory, preserving unrelated content.
mkdir "$work/share"
echo keep > "$work/share/other"
sh -ec "${seedScript/\/mnt\/compute-check/$work\/share}" sh "$fixture" "$job"
if sh -ec "${seedScript/\/mnt\/compute-check/$work\/share}" sh "$fixture" "$job" 2>/dev/null; then exit 1; fi
if sh -ec "${cleanScript/\/mnt\/compute-check/$work\/share}" sh "$fixture" another-job 2>/dev/null; then exit 1; fi
[[ -e $work/share/$fixture/known.txt ]]
echo unexpected > "$work/share/$fixture/write-probe"
sh -ec "${cleanScript/\/mnt\/compute-check/$work\/share}" sh "$fixture" "$job"
[[ ! -e $work/share/$fixture && $(cat "$work/share/other") == keep ]]
rm "$work/share/other"
rmdir "$work/share"

# Losing the submission response must still fence only the proof before the cleaner runs.
(
  trap - EXIT
  proofArgs='{}'
  fixtureArmed=true
  helper=seed
  cleaner=clean
  disableProof() { echo disable; }
  removeHelper() { echo stop-helper; helper=; }
  bash() { [[ $1 == ci/compute-quiescence.sh && $2 == --proof-stopped ]] || return 1; echo drained >&3; }
  runHelper() { [[ $1 == clean && $2 == "$cleanScript" ]] || return 1; echo clean; }
  readShare() { echo preserved; }
  convex() { [[ $1 == computeProof:finish ]] || return 1; echo finish >&3; }
  record() { :; }
  false
  cleanup
) 3>"$work/calls" >&3 && exit 1
[[ $(cat "$work/calls") == $'disable\nstop-helper\ndrained\nclean\npreserved\nfinish' ]]

# Placement reads retained records only, on the same installed connection.
(
  trap - EXIT
  convex() {
    [[ $1 == --inline-query ]] || return 1
    jq -c "$change" <<<'{"worker":"jive-compute-test/prior","connection":"fixture","holder":"workflow:computeCheck",
      "resource":"machines","succeeded":true,"mountless":true,"legacy":false}'
  }
  helperRecord() {
    [[ $1 == prior ]] || return 1
    jq -cn --arg region "$region" '{worker:"jive-compute-test/prior",account:"fixture",region:$region,
      caller:{organization:"jive-sh",holder:"workflow:computeCheck"},connection:"fixture",state:"succeeded",exitCode:0,
      endedAt:3,machineRemovedAt:4}' | jq -c "$providerChange"
  }
  region=nyc2
  providerChange=.
  for change in '.mountless=false' '.connection="another"' '.worker="other/prior"' '.succeeded=false'; do
    if measurePlacement; then exit 1; fi
  done
  change=.
  region=ams3
  if measurePlacement; then exit 1; fi
  region=nyc2
  measurePlacement
  [[ $placementWorker == "$pool/prior" ]]
  unset COMPUTE_CHECK_REGION
  for providerChange in '.connection="sibling"' 'del(.connection)' '.account="other"' '.worker="other/prior"' \
    '.caller.holder="workflow:other"' '.state="failed"' '.exitCode=1' '.endedAt=null' '.machineRemovedAt=null' \
    '.region="nyc2\n"' '.,.' 'null'; do
    if measurePlacement; then exit 1; fi
    [[ -z ${COMPUTE_CHECK_REGION:-} ]]
  done
  providerChange=.
  measurePlacement
  [[ $COMPUTE_CHECK_REGION == nyc2 ]]
  change='.legacy=true'
  providerChange='del(.connection)'
  unset COMPUTE_CHECK_REGION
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
  trap 'rm -rf -- "$localRoot"' EXIT
  cd "$localRoot"
  echo '{"jive":{"organization":{"resources":[],"namedResources":[]}}}' > package.json
  page='<p>Standard NFS shares cost $0.15 per GiB per month, with no additional surcharge.</p><p>Minimum share size: 50 GiB (Standard) or 500 GiB (High Performance).</p>'
  [[ $(standardPriceFromPage <<<"$page") == 750 ]]
  for bad in "${page/0.15/0.16}" "${page/Standard/Unknown}" "${page/500 GiB/50 GiB}" 'unavailable'; do
    if standardPriceFromPage <<<"$bad" >/dev/null; then exit 1; fi
  done
  standardPrice() { touch priced; standardPriceFromPage <<<"$page"; }
  mountableIds() { printf '%s\n' "$ids"; }
  COMPUTE_PROOF_MODE=proof-temporary
  ids='["jive-compute-test/compute-check-42-1","jive-compute-test/fixture"]'
  if selectProofStorage; then exit 1; fi
  jq 'del(.run,.attempt)' <<<"$plan" > ci/compute-reservations.json
  placementWorker=$pool/prior
  selectProofStorage
  [[ $temporary == false && $share == "$pool/fixture" && ! -e priced ]]
  readShare() { return 1; }
  if verifyStorageSelection; then exit 1; fi
  [[ ! -e priced ]]
  COMPUTE_PROOF_MODE=proof-reserved
  selectProofStorage
  [[ $temporary == false && $share == "$pool/fixture" ]]
  ids='["jive-compute-test/compute-check-42-1"]'
  if selectProofStorage; then exit 1; fi
  rm ci/compute-reservations.json
  if selectProofStorage; then exit 1; fi
  [[ ! -e priced ]]
  COMPUTE_PROOF_MODE=proof-temporary
  selectProofStorage
  [[ $temporary == true && $share == "$pool/compute-check-42-1" && $sizeGib == 50 && -e priced ]]
  [[ $placementWorker == "$pool/prior" && $allocationArmed == false ]]
  verifyStorageSelection
  ids='["jive-compute-test/compute-check-42-1","jive-compute-test/new"]'
  if verifyStorageSelection; then exit 1; fi
)

# Missing or conflicting reservation evidence cannot fall through to a paid allocation.
COMPUTE_CHECK_TEMPORARY=$pool
candidate=$(jq -c '.temporary={id:"jive-compute-test/compute-check-42-1",exclusive:true,monthCents:750}' <<<"$plan")
chooseStorage "$candidate"
[[ $temporary == false && $share == "$pool/fixture" ]]
for change in '.reservations[0].exclusive=false' '.reservations += .reservations' \
  '.reservations=[] | .temporary.monthCents=751' '.reservations=[] | .temporary.exclusive=false' '.reservations=[] | .temporary.id="jive-compute-test/compute-check-43-1"'; do
  if chooseStorage "$(jq "$change" <<<"$candidate")"; then exit 1; fi
done
chooseStorage "$(jq '.reservations=[]' <<<"$candidate")"
[[ $temporary == true && $providerName == jive-jive-compute-test-compute-check-42-1 ]]
proofArgs=$(jq -cn --arg fixture "$fixture" '{fixture:$fixture}')
: > "$work/calls"
resource=$(jq -cn --arg id "$share" '{id:$id,pool:"jive-compute-test",name:"compute-check-42-1",
    region:"nyc2",state:"ready",sizeGib:50}')
lookupShare() {
  if [[ -e $work/allocated ]]; then
    jq -cn --argjson resource "$resource" '{status:"found",resource:$resource}' | jq -c "$change"
  else
    echo '{"status":"missing"}' | jq -c "$change"
  fi
}
convex() {
  case "$1" in
    computeProof:arm) [[ $2 == "$proofArgs" ]] || return 1 ;;
    computeProof:allocated)
      jq -e --arg f "$fixture" --argjson resource "$resource" \
        '. == {fixture:$f,creation:{status:"ready",resource:$resource}}' <<<"$2" >/dev/null || return 1
      jq -cn --arg id "$share" '$id' ;;
    *) return 1 ;;
  esac
  echo "$1" >> "$work/calls"
}
compute() {
  case "$1" in
    create-filesystem)
      jq -e '. == {spec:{pool:"jive-compute-test",name:"compute-check-42-1",region:"nyc2",sizeGib:50}}' \
        <<<"$2" >/dev/null || return 1
      : > "$work/allocated"
      echo "$1" >> "$work/calls"
      if [[ $response == lost ]]; then return 1; fi
      jq -cn --argjson resource "$resource" '{status:"ready",resource:$resource}' | jq -c "$response" ;;
    remove-filesystem)
      jq -e --arg id "$share" '. == {id:$id}' <<<"$2" >/dev/null || return 1
      rm "$work/allocated"
      echo "$1" >> "$work/calls"
      return 1 ;; # Deletion succeeded but the response never arrived.
    *) return 1 ;;
  esac
}
response=.
for change in '.status="refused"' '.status="found"' '.,.'; do
  if allocateTemporary; then exit 1; fi
  [[ $allocationArmed == false && ! -s $work/calls ]]
done
change=.
for response in lost '.resource.id="jive-compute-test/sibling"' '.resource.sizeGib=51' '.resource.region="ams3"'; do
  (
    trap - EXIT
    if allocateTemporary; then exit 1; fi
    [[ $allocationArmed == true && $owned == false && -e $work/allocated ]]
    if allocateTemporary || removeTemporary; then exit 1; fi
    [[ $(cat "$work/calls") == $'computeProof:arm\ncreate-filesystem' && -e $work/allocated ]]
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
  change='.resource.id="jive-compute-test/sibling"'
  if removeTemporary; then exit 1; fi
  change=.
  if removeTemporary; then exit 1; fi
  [[ -e $work/allocated ]]
)
removeTemporary
[[ ! -e $work/allocated ]]
jq -e --arg id "$share" '.removed == $id' <<<"$proofArgs" >/dev/null
[[ $(cat "$work/calls") == $'computeProof:arm\ncreate-filesystem\ncomputeProof:allocated\nremove-filesystem' ]]

# Disable the proof and wait for its workers before deleting the temporary share.
(
  trap - EXIT
  helper=seed
  fixtureArmed=false
  disableProof() { echo disable; }
  removeHelper() { echo stop-helper; helper=; }
  bash() { [[ $2 == --proof-stopped ]] || return 1; echo drained >&3; }
  removeTemporary() { echo remove-share; }
  convex() { [[ $1 == computeProof:finish ]] || return 1; echo finish >&3; }
  false
  cleanup
) 3>"$work/calls" >&3 && exit 1
[[ $(cat "$work/calls") == $'disable\nstop-helper\ndrained\nremove-share\nfinish' ]]
