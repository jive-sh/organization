# Match the Jive deployer's environment: one managed key, a temporary home, and the installed CLI.
convexCli() (
  local variable
  while IFS= read -r variable; do
    case "$variable" in
      PATH|HOME|CONVEX_DEPLOY_KEY) ;;
      *) unset "$variable" ;;
    esac
  done < <(compgen -e)
  export CONVEX_DEPLOYMENT=
  if [[ -f dist/convex.json && ! -f convex.json ]]; then
    cd dist
    exec timeout -k 5s 35s ../node_modules/.bin/convex "$@"
  fi
  exec timeout -k 5s 35s node_modules/.bin/convex "$@"
)

# The CLI returns an empty stream for an empty table. Reject a possibly truncated inventory.
readComputeTable() {
  local rows
  rows=$(convexCli data "$@" --limit 1000 --format jsonArray) || return 1
  jq -cse 'if length == 0 then [] else
    select(length == 1 and (.[0] | type == "array" and length < 1000)) | .[0]
  end' <<<"$rows"
}
