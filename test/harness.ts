import { ConvexHttpClient } from "convex/browser";
import { Array, Option } from "effect";

/** What .env.local, given as text, sets `name` to. */
const valueOf = (env: string, name: string) =>
  Option.getOrThrowWith(
    Option.map(
      Array.findFirst(env.split("\n"), (line) => line.startsWith(`${name}=`)),
      (line) => line.slice(name.length + 1).trimEnd(),
    ),
    () => new Error(`.env.local doesn't set ${name}; the tests only run against an anonymous local deployment`),
  );

/**
 * The tests run against the anonymous local deployment `convex dev` wrote to `.env.local`, and refuse any other, so no
 * test can write to a cloud deployment.
 */
const localDeploymentUrl = async (): Promise<string> => {
  const env = await Bun.file(new URL("../dist/.env.local", import.meta.url)).text();
  const deployment = valueOf(env, "CONVEX_DEPLOYMENT");
  const url = valueOf(env, "CONVEX_URL");
  if (!deployment.startsWith("anonymous:") || !url.startsWith("http://127.0.0.1:")) {
    throw new Error(`.env.local names ${deployment} at ${url}; the tests only run against an anonymous local deployment`);
  }
  return url;
};

export const url = await localDeploymentUrl();

export const newClient = () => new ConvexHttpClient(url);
