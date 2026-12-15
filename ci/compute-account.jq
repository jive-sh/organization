# Slurp exactly one response. Count every sibling, even an expired or shared sign-in.
select(length == 1) | .[0] |
select(type == "array" and all(.[];
  (.account.id | type == "string" and length > 0) and
  (.connection | type == "string" and length > 0))) as $roster |
[$roster[] | select(.connection == $id)] | select(length == 1) | .[0] |
select(has("expiresAt") and (.expiresAt == null or (.expiresAt | type == "number" and . > now * 1000))) |
.account.id | select(test("^[a-zA-Z0-9-]{1,80}\\z")) as $team |
select([$roster[] | select(.account.id == $team)] | length == 1) | $team
