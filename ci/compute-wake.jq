# Identify only the job pointed to by the installed platform scheduler row.
[.[] | select(._id == $schedule.job)] as $matched |
if ($matched | length) != 1 then
  {verified:false,state:"recordAbsent"}
else
  $matched[0] as $job |
  ($job.name == "computeLauncher:wake" or $job.name == "computeLauncher.js:wake") as $name |
  ($job.args == [{generation:$schedule.generation}]) as $generation |
  (["pending","inProgress"] | index($job.state.kind) != null) as $live |
  {
    verified:($name and $generation and $live),
    nameMatches:$name,
    generationMatches:$generation,
    state:($job.state.kind | if IN("pending","inProgress","success","failed","canceled") then . else "unknown" end)
  }
end
