import { Array, Option } from "effect";

/** What the manifest says of the resources installed for workflows, and of the ones that have a name. */
interface InstalledResources {
  readonly resources: ReadonlyArray<{
    readonly workflow: string;
    readonly resource: string;
    readonly provider: string;
    readonly type: string;
    readonly name: string;
  }>;
  readonly namedResources: ReadonlyArray<{
    readonly name: string;
    readonly provider: string;
    readonly type: string;
    readonly instance: string;
    readonly connection: string;
  }>;
}

const maybeOnly = <One>(all: ReadonlyArray<One>) => Option.filter(Array.head(all), () => all.length === 1);

/** The connection of the one worker pool that the manifest declares as `workflow`'s machines. None when it declares none, several, or another pool. */
export const maybePoolConnectionOf = (
  { resources, namedResources }: InstalledResources,
  { workflow, pool }: { readonly workflow: string; readonly pool: string },
) => {
  const maybeMachines = maybeOnly(
    resources.filter((entry) => entry.workflow === workflow && entry.resource === "machines" && entry.provider === "compute" && entry.type === "worker"),
  );
  const maybeNamed = Option.flatMap(maybeMachines, ({ name }) =>
    maybeOnly(namedResources.filter((entry) => entry.name === name && entry.provider === "compute" && entry.type === "worker" && entry.instance === pool)),
  );
  return Option.map(maybeNamed, ({ connection }) => connection);
};
