#!/usr/bin/env bash
# Post-deployment readback. Output only aggregate counts and booleans from the authenticated deployment.
source ci/compute-ci.sh
[[ ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ ]] || exit 1
verifyScope
team=$(teamSelection)
app=$(convex --inline-query '
  const preparation = await ctx.db.query("computePreparation").unique()
  const migrations = await ctx.db.query("computeMigrations").collect()
  const bindings = await ctx.db.query("resourceBindings")
    .withIndex("by_workflow_resource", q => q.eq("workflow", "computeCheck")).collect()
  const legacy = await ctx.db.query("resourceBindings")
    .withIndex("by_provider_type", q => q.eq("provider", "compute").eq("type", "volume")).collect()
  return {
    active: preparation?.active === true && preparation.organization === "jive-sh" &&
      preparation.mount === "computeDigitalOcean" && preparation.workerScopedPool === "jive-compute-test",
    preparations: migrations.length,
    migratedGrants: migrations.reduce((sum, row) => sum + row.grants, 0),
    migratedSelections: migrations.reduce((sum, row) => sum + row.resources, 0),
    legacyBindings: legacy.filter(row => row.connection.startsWith("computeDigitalOcean:")).length,
    workerBindings: bindings.filter(row => row.provider === "compute" && row.type === "worker" &&
      row.resource === "machines" && row.instance === "jive-compute-test" &&
      row.connection === "computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3").length,
    filesystemBindings: bindings.filter(row => row.provider === "compute" && row.type === "filesystem").length,
  }')
provider=$(convex --component computeDigitalOcean --inline-query "
  const id = ctx.db.normalizeId('connections', '${connection#*:}')
  const row = id && await ctx.db.get(id)
  if (!row || row.system !== 'digitalocean' || row.account.id !== '$COMPUTE_CHECK_ACCOUNT') return null
  if (row.organization !== 'jive-sh') {
    if (!row.organization.startsWith('account:')) return null
    const use = await ctx.db.query('connectionUses').withIndex('by_organization_system_and_connection',
      q => q.eq('organization','jive-sh').eq('system','digitalocean').eq('connection',id)).unique()
    if (!use) return null
  }
  const grants = await ctx.db.query('grants').withIndex('by_connection_and_holder', q => q.eq('connection',id)).collect()
  const resources = (row.resources ?? []).filter(r => r.provider === 'compute')
  return {
    legacyGrants: grants.filter(r => r.resourceType === 'volume').length,
    legacySelections: resources.filter(r => r.resourceType === 'volume').length,
    filesystemGrants: grants.filter(r => r.resourceType === 'filesystem').length,
    filesystemSelections: resources.filter(r => r.resourceType === 'filesystem').length,
    implicitSelection: row.resources === undefined,
  }")
jq -en --argjson app "$app" --argjson provider "$provider" --argjson team "$team" '
  {application:$app,connector:$provider,selection:$team},
  ($team.selectedTeamConnections == 1 and $team.selectedConnectionMatches and
    $app.active and $app.preparations > 0 and $app.legacyBindings == 0 and $app.filesystemBindings == 0 and $app.workerBindings == 1 and
    $provider != null and $provider.legacyGrants == 0 and $provider.legacySelections == 0 and
    ($provider.implicitSelection or $provider.filesystemSelections == 1))'
