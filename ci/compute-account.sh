# The roster is metadata. An expired access token is usable only if the exact attachment can
# refresh it through the connector's usual authorized operation. This check opens no credential.
readInstalledAccount() {
  local id=$1 roster selection refreshable
  [[ $id =~ ^[a-z0-9]+$ ]] || return 1
  if ! roster=$(convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}'); then
    printf '%s\n' '{"state":"unreadableRoster"}'
    return
  fi
  selection=$(jq -cs --arg id "$id" --arg details yes -f ci/compute-account.jq <<<"$roster") || return 1
  if jq -e '.state == "expired"' <<<"$selection" >/dev/null; then
    if ! refreshable=$(convex --component computeDigitalOcean --inline-query "
      const id = ctx.db.normalizeId('connections', '$id')
      const row = id && await ctx.db.get(id)
      return row?.system === 'digitalocean' && row.refreshable === true" |
      jq -cs 'select(length == 1 and (.[0] | type == "boolean")) | .[0]'); then
      printf '%s\n' '{"state":"unreadableRefreshMetadata"}'
      return
    fi
    if [[ $refreshable == true ]]; then
      selection=$(jq -c '.state = "verified" | .accessToken = "refreshable"' <<<"$selection") || return 1
    fi
  fi
  printf '%s\n' "$selection"
}
