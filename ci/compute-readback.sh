#!/usr/bin/env bash
# Post-deployment readback. Output only aggregate counts and booleans from the authenticated deployment.
source ci/compute-ci.sh
[[ ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ ]] || exit 1
verifyScope
# The proof-only installation can enable the input later. Both workflow holders already have a pool.
for workflow in computeCheck computeMountCheck; do
  convex workflows:resourceRequirements "$(jq -cn --arg workflow "$workflow" '{workflow:$workflow}')" |
    jq -e --arg w "$workflow" --arg c "$connection" --arg p "$pool" '
      [.[] | select(.name == "machines" and .provider == "compute" and .type == "worker" and
        .permissions == ["run"] and .status == "bound" and .binding.instance == $p and .binding.connection == $c)] as $workers |
      ($workers | length) == 1 and
      (if $w == "computeCheck" then length == 1 else
        length == 2 and any(.[]; .name == "inputs" and .provider == "compute" and .type == "filesystem" and
        .permissions == ["mount"] and .status == "unbound") end)' >/dev/null
done
app=$(convex --inline-query '
  const preparation = await ctx.db.query("computePreparation").unique()
  const migrations = await ctx.db.query("computeMigrations").collect()
  const schedule = await ctx.db.query("computeSchedules").withIndex("by_module", q => q.eq("module", "computeLauncher")).unique()
  const job = schedule && await ctx.db.system.get(schedule.job)
  const bindings = await ctx.db.query("resourceBindings")
    .withIndex("by_workflow_resource", q => q.eq("workflow", "computeCheck")).collect()
  const legacy = await ctx.db.query("resourceBindings")
    .withIndex("by_provider_type", q => q.eq("provider", "compute").eq("type", "volume")).collect()
  return {
    active: preparation?.active === true && preparation.organization === "jive-sh" &&
      preparation.mount === "computeDigitalOcean" && preparation.workerScopedPool === "jive-compute-test",
    scheduled: job?.name === "computeLauncher:wake" && ["pending", "inProgress"].includes(job.state.kind),
    preparations: migrations.length,
    migratedGrants: migrations.reduce((sum, row) => sum + row.grants, 0),
    migratedSelections: migrations.reduce((sum, row) => sum + row.resources, 0),
    legacyBindings: legacy.filter(row => row.connection.startsWith("computeDigitalOcean:")).length,
    workerBindings: bindings.filter(row => row.provider === "compute" && row.type === "worker" &&
      row.resource === "machines" && row.instance === "jive-compute-test").length,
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
jq -en --argjson app "$app" --argjson provider "$provider" '
  {application:$app,connector:$provider},
  ($app.active and $app.scheduled and $app.preparations > 0 and $app.legacyBindings == 0 and $app.filesystemBindings == 0 and $app.workerBindings == 1 and
    $provider != null and $provider.legacyGrants == 0 and $provider.legacySelections == 0 and
    ($provider.implicitSelection or $provider.filesystemSelections == 1))'
