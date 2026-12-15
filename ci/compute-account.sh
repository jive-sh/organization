# The roster identifies an attachment without opening its OAuth credential. The connector renews
# refreshable credentials inside an authorized operation. A database read doesn't require renewal.
readInstalledAccount() {
  local id=$1 roster
  [[ $id =~ ^[a-z0-9]+$ ]] || return 1
  if ! roster=$(convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}'); then
    printf '%s\n' '{"state":"unreadableRoster"}'
    return
  fi
  jq -cs --arg id "$id" --arg details yes -f ci/compute-account.jq <<<"$roster"
}
