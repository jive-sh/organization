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

[[ $(GITHUB_EVENT_NAME=push bash "$router") == normal-deploy ]]
echo '{"inputs":{"compute_mode":"normal","package":"","version":"","expected_head":""}}' > "$GITHUB_EVENT_PATH"
[[ $(GITHUB_EVENT_NAME=workflow_dispatch bash "$router") == normal-deploy ]]

refused() {
  echo "$1" > "$GITHUB_EVENT_PATH"
  local output
  if output=$(GITHUB_EVENT_NAME=workflow_dispatch GITHUB_ACTIONS=true GITHUB_REPOSITORY=jive-sh/organization        GITHUB_REPOSITORY_ID=1477074706 GITHUB_WORKFLOW_REF=jive-sh/organization/.github/workflows/pipeline.yml@refs/heads/main        GITHUB_REF=refs/heads/main GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=1        RUNNER_ENVIRONMENT=github-hosted JIVE_DEPLOY_ENVIRONMENT=Production        ACTIONS_ID_TOKEN_REQUEST_URL=https://example.actions.githubusercontent.com/mock        ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture        JIVE_PIPELINE_CONTEXT='{"provider":"Github","repository":{"owner":"jive-sh","name":"organization"},"sourceBranch":"main","sourceCommitSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","event":{"type":"DIRECT_WORKFLOW_RUN"}}'        bash "$router" 2>&1); then
    echo "Expected an invalid compute dispatch to stop" >&2
    exit 1
  fi
  [[ $output != *normal-deploy* && ! -e "$COMPUTE_FIXTURE_AUTH_ATTEMPT" ]]
}

refused '{"inputs":{"compute_mode":"unexpected"}}'
refused '{"inputs":{"compute_mode":"normal","compute_approval":"jive-compute-test"}}'
refused '{"inputs":{"compute_mode":"readback","compute_head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","compute_team":"team","compute_approval":"jive-compute-test"}}'
refused '{"inputs":{"compute_mode":"drain","compute_head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compute_team":"team","compute_approval":"jive-compute-test","package":"jive-connector-digitalocean","version":"0.3.0"}}'
refused '{"inputs":{"compute_mode":"proof-temporary","compute_head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compute_team":"team","compute_approval":"wrong-pool"}}'
echo "Compute dispatch preserves normal deployment and refuses invalid verification before authentication."
