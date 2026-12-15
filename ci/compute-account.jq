# Report only fixed status codes and counts. Only the successful caller receives an account ID.
if length != 1 or (.[0] | type != "array") then
  {state:"invalidRoster"}
else
  .[0] as $roster |
  if any($roster[]; (.account.id | type != "string" or length == 0) or
      (.connection | type != "string" or length == 0)) then
    {state:"invalidRoster"}
  else
    [$roster[] | select(.connection == $id)] as $exact |
    if ($exact | length) != 1 then
      {state:"attachmentCount",matching:($exact | length),visible:($roster | length)}
    else
      $exact[0] as $selected |
      [$roster[] | select(.account.id == $selected.account.id)] as $team |
      if ($team | length) != 1 then
        {state:"teamCount",matching:($team | length)}
      elif ($selected.account.id | test("^[a-zA-Z0-9-]{1,80}\\z") | not) then
        {state:"invalidTeam"}
      elif ($selected | has("expiresAt") | not) or
          ($selected.expiresAt != null and ($selected.expiresAt | type != "number")) then
        {state:"invalidExpiry"}
      elif $selected.expiresAt != null and $selected.expiresAt <= now * 1000 then
        {state:"verified",account:$selected.account.id, accessToken:"expired"}
      else
        {state:"verified",account:$selected.account.id}
      end
    end
  end
end |
if $ARGS.named.details == "yes" then .
else select(.state == "verified") | .account end
