#!/usr/bin/env bash
# Call the verification router with fixed synthetic events. No external programs can authenticate.
set -euo pipefail
router=$PWD/ci/compute-dispatch.sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/bin"
cat > "$work/bin/jive-organization" <<'STUB'
#!/usr/bin/env bash
[[ "$*" == "cicd deploy" ]] || exit 91
[[ -z ${COMPUTE_CHECK_ACCOUNT+x}${COMPUTE_CHECK_REGION+x}${COMPUTE_CHECK_APPROVED+x}${COMPUTE_CHECK_TEMPORARY+x}${COMPUTE_PROOF_MODE+x} ]] || exit 93
echo normal-deploy
STUB
cat > "$work/bin/bun" <<'STUB'
#!/usr/bin/env bash
touch "$COMPUTE_FIXTURE_AUTH_ATTEMPT"
exit 92
STUB
chmod +x "$work/bin/"{bun,jive-organization}
export PATH="$work/bin:$PATH"
export GITHUB_EVENT_PATH="$work/event.json"
export COMPUTE_FIXTURE_AUTH_ATTEMPT="$work/auth-attempted"
export COMPUTE_CHECK_ACCOUNT=stale COMPUTE_CHECK_REGION=stale COMPUTE_CHECK_APPROVED=stale COMPUTE_CHECK_TEMPORARY=stale COMPUTE_PROOF_MODE=stale

[[ $(GITHUB_EVENT_NAME=push bash "$router") == normal-deploy ]]
echo '{"inputs":{"compute_mode":"normal","package":"","version":"","expected_head":""}}' > "$GITHUB_EVENT_PATH"
[[ $(GITHUB_EVENT_NAME=workflow_dispatch bash "$router") == normal-deploy ]]

stopped() {
  printf '%s\n' "$1" > "$GITHUB_EVENT_PATH"
  local output
  if output=$(RUNNER_TEMP="$work" GITHUB_STEP_SUMMARY="$work/summary" GITHUB_EVENT_NAME=workflow_dispatch GITHUB_ACTIONS=true GITHUB_REPOSITORY=jive-sh/organization \
      GITHUB_REPOSITORY_ID=1477074706 GITHUB_WORKFLOW_REF=jive-sh/organization/.github/workflows/pipeline.yml@refs/heads/main \
      GITHUB_REF=refs/heads/main GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=1 \
      RUNNER_ENVIRONMENT=github-hosted JIVE_DEPLOY_ENVIRONMENT=Production \
      ACTIONS_ID_TOKEN_REQUEST_URL=https://example.actions.githubusercontent.com/mock \
      ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture \
      JIVE_PIPELINE_CONTEXT='{"provider":"Github","repository":{"owner":"jive-sh","name":"organization"},"sourceBranch":"main","sourceCommitSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","event":{"type":"DIRECT_WORKFLOW_RUN"}}' \
      bash "$router" 2>&1); then
    echo "Expected the synthetic dispatch to stop before provisioning" >&2
    exit 1
  fi
  [[ $output != *normal-deploy* ]]
  if [[ ${2:-} == expect-stub ]]; then
    [[ -e $COMPUTE_FIXTURE_AUTH_ATTEMPT ]]
    rm "$COMPUTE_FIXTURE_AUTH_ATTEMPT"
  else
    [[ ! -e $COMPUTE_FIXTURE_AUTH_ATTEMPT ]]
  fi
}

stopped '{"inputs":{"compute_mode":"unexpected"}}'
stopped '{"inputs":{"compute_mode":"normal","compute_approval":"jive-compute-test"}}'
stopped '{"inputs":{"compute_mode":"readback","compute_head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","compute_approval":"jive-compute-test"}}'
stopped '{"inputs":{"compute_mode":"drain","compute_head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compute_approval":"jive-compute-test","package":"jive-connector-digitalocean","version":"0.3.0"}}'
stopped '{"inputs":{"compute_mode":"proof-temporary","compute_head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compute_approval":"wrong-pool"}}'
stopped '{"inputs":{"compute_mode":"normal\n"}}'
stopped '{"inputs":{"compute_mode":"normal","compute_price":"standard-50gib-max-750-cents"}}'
paid='{"inputs":{"compute_mode":"proof-temporary","compute_head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compute_approval":"jive-compute-test"}}'
for changed in '.compute_mode="proof-unknown"' '.compute_price="standard-50gib-max-751-cents"' \
  '.compute_team="sibling"' '.compute_region="nyc2"' '.compute_inventory="{}"' '.compute_cleanup_run="1"' \
  '.compute_head="$(exit 0)"' '.compute_approval=["jive-compute-test"]'; do
  stopped "$(jq -c ".inputs |= ($changed)" <<<"$paid")"
done

# Use the actual policy and installed package metadata. The login stub always fails before provisioning.
(
  trap - EXIT
  mkdir -p "$work/repo/ci"
  cp package.json "$work/repo/"
  for dir in node_modules/{@jive-sh/workflow-platform,jive-abstract-organization,jive-connector-digitalocean,jive-resource-provider-compute} \
    node_modules/jive-agentic-workflow-{skill-refinement,command-doc-maintenance,comment-answering,compute-check}; do
    mkdir -p "$work/repo/$dir"
    cp "$dir/package.json" "$work/repo/$dir/"
  done
  connector=node_modules/jive-connector-digitalocean/node_modules/jive-abstract-connector
  [[ -d $connector ]] || connector=node_modules/jive-abstract-connector
  mkdir -p "$work/repo/node_modules/jive-connector-digitalocean/node_modules/jive-abstract-connector"
  cp "$connector/package.json" "$work/repo/node_modules/jive-connector-digitalocean/node_modules/jive-abstract-connector/"
  provider=node_modules/jive-resource-provider-compute/node_modules/jive-abstract-resource-provider
  [[ -d $provider ]] || provider=node_modules/jive-abstract-resource-provider
  mkdir -p "$work/repo/node_modules/jive-resource-provider-compute/node_modules/jive-abstract-resource-provider"
  cp "$provider/package.json" "$work/repo/node_modules/jive-resource-provider-compute/node_modules/jive-abstract-resource-provider/"
  cd "$work/repo"
  stopped "$paid"
  stopped "$(jq -c '.inputs.compute_mode="proof-reserved"' <<<"$paid")"
  readback=$(jq -c '.inputs.compute_mode="readback"' <<<"$paid")
  stopped "$readback" expect-stub
  # An installed package of another version, under another name or not there at all stops it, whichever of them it is.
  installed=0
  while read -r manifest; do
    cp "$manifest" "$work/installed.json"
    for changed in '.version="0.0.1"' '.name="another"'; do
      jq "$changed" "$work/installed.json" > "$manifest"
      stopped "$readback"
    done
    rm "$manifest"
    stopped "$readback"
    cp "$work/installed.json" "$manifest"
    installed=$((installed + 1))
  done < <(find node_modules -name package.json | sort)
  [[ $installed == 10 ]]
  # So does a pin that isn't what is installed, and one that is no version but a range.
  cp package.json "$work/package.json"
  for changed in '.dependencies["jive-abstract-organization"]="0.0.1"' '.dependencies["jive-abstract-organization"] |= "^" + .' \
    'del(.dependencies["jive-abstract-organization"])' '.jive.organization.namedResources=[]'; do
    jq "$changed" "$work/package.json" > package.json
    stopped "$readback"
  done
  cp "$work/package.json" package.json
  stopped "$readback" expect-stub
)

# The selected row supplies the raw ID. A sibling on this team blocks even when expired.
account() { jq -ser --arg id installed -f ci/compute-account.jq; }
roster='[{"account":{"id":"other"},"connection":"first","expiresAt":null},
  {"account":{"id":"team-1"},"connection":"installed","expiresAt":null}]'
[[ $(account <<<"$roster") == team-1 ]]
for changed in '.[1].connection="sibling"' '.[1].account.id="unsafe\n"' \
  'del(.[1].expiresAt)' '.[0].connection="installed"' '.[0].account.id="team-1" | .[0].expiresAt=1' \
  '. + [{}]' '.,.'; do
  if jq -c "$changed" <<<"$roster" | account >/dev/null; then exit 1; fi
done
echo "Compute dispatch preserves regular deployment and rejects invalid requests and ambiguous teams."

expired=$(jq -c '.[1].expiresAt=1' <<<"$roster")
[[ $(account <<<"$expired") == team-1 ]]

# The managed scheduler may report a .js path even when the typed reference omits it.
schedule='{"job":"expected","generation":"current"}'
wake='{"_id":"expected","name":"computeLauncher.js:wake","state":{"kind":"pending"},"args":[{"generation":"current"}]}'
wakeObservation() {
  jq -ce --argjson schedule "$schedule" -f ci/compute-wake.jq
}
wakeObservation <<<"[$wake]" | jq -e '.verified' >/dev/null
for changed in '.state.kind="failed"' '.args[0].generation="previous"' '.name="another:wake"' '._id="other"'; do
  changedWake=$(jq -c "$changed" <<<"$wake")
  wakeObservation <<<"[$changedWake]" | jq -e '.verified == false' >/dev/null
done
