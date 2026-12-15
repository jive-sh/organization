#!/usr/bin/env bash
# GitHub CI only. Exercise the same recovery code with no deployment key, cloud account or network calls.
set -euo pipefail
source ci/compute-team.sh
source ci/compute-storage.sh
source ci/compute-cleanup.sh
pool=jive-compute-test
share=$pool/fixture
connection=computeDigitalOcean:fixture
providerName=jive-jive-compute-test-fixture
fixture=proof-0123456789abcdef0123456789abcdef
COMPUTE_CHECK_REGION=nyc3
COMPUTE_CHECK_ACCOUNT=fixture
COMPUTE_CHECK_VPC=vpc
deadline=$((SECONDS + 30))
work=$(mktemp -d)
GITHUB_STEP_SUMMARY="$work/evidence"
trap 'rm -f "$work/evidence" "$work/calls"; rmdir "$work"' EXIT
GITHUB_RUN_ID=42
GITHUB_RUN_ATTEMPT=1
holder=repository:fixture
plan='{"organization":"jive-sh","pool":"jive-compute-test","account":"fixture","connection":"computeDigitalOcean:fixture",
  "run":"42","attempt":"1","region":"nyc3","vpc":"vpc","complete":true,
  "reservations":[{"id":"jive-compute-test/fixture","providerName":"jive-jive-compute-test-fixture",
    "shareId":"owned-id","exclusive":true,"region":"nyc3","state":"ready","vpcIds":["vpc"],"sizeGib":50}]}'
for changed in '.reservations[0].vpcIds=["wrong"]' '.reservations[0].exclusive=false' '.reservations=[]' \
  '.reservations += .reservations' '.account="wrong"' '.complete=false' '.attempt="2"' \
  '.reservations[0].providerName="wrong"' '.reservations[0].id="another-pool/fixture"'; do
  if storagePlan "$(jq -c "$changed" <<<"$plan")" 2>/dev/null; then exit 1; fi
done
storagePlan "$plan"
[[ $shareId == owned-id && $share == jive-compute-test/fixture ]]
connections='[{"connection":"fixture","account":{"id":"fixture"}},{"connection":"foreign","account":{"id":"foreign"}}]'
convex() {
  if [[ $1 == --component && $2 == computeDigitalOcean && $3 == connection:forOrganization ]]; then
    [[ $4 == '{"organization":"jive-sh"}' ]] || return 1
    printf '%s\n' "$connections"
    return
  fi
  [[ $1 == --component && $2 == computeDigitalOcean && $3 == filesystems:get ]] || exit 1
  jq -e '.id == "jive-compute-test/fixture" and .connection == "fixture" and
    .caller == {organization:"jive-sh",holder:"repository:fixture"}' <<<"$4" >/dev/null || exit 1
  jq -cn --arg id "$readId" '{status:"found", resource:{id:$id,pool:"jive-compute-test",name:"fixture",
    region:"nyc3",sizeGib:50,state:"ready"}}'
}
verifyTeam
original=$connections
for changed in '[]' '[{"connection":"different","account":{"id":"fixture"}}]' \
  '[{"connection":"fixture","account":{"id":"fixture"}},{"connection":"shared","account":{"id":"fixture"},"resources":[]}]' \
  '[{"connection":"fixture","account":{"id":"fixture"}},{"connection":"fixture","account":{"id":"fixture"}}]'; do
  connections=$changed
  if verifyTeam; then exit 1; fi
done
connections=$original
readId=another-pool/fixture
if readShare; then exit 1; fi
readId=$share
readShare
# Run the actual helper commands against an isolated runner directory, preserving unrelated content.
mkdir "$work/share"
echo keep > "$work/share/other"
sh -ec "${seedScript/\/mnt\/compute-check/$work\/share}" sh "$fixture"
if sh -ec "${seedScript/\/mnt\/compute-check/$work\/share}" sh "$fixture" 2>/dev/null; then exit 1; fi
echo unexpected > "$work/share/$fixture/write-probe"
sh -ec "${cleanScript/\/mnt\/compute-check/$work\/share}" sh "$fixture"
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
