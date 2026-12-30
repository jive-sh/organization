import { makeFunctionReference, type FunctionReference } from "convex/server";
import type { TestConvex } from "convex-test";
import { Option } from "effect";
import { deriveOrgSessionToken, sha256Hex, type SessionSyncEvent } from "jive-abstract-organization/app/index.js";
import { organization } from "../dist/convex/organization";
import type schema from "../dist/convex/schema";

type App = TestConvex<typeof schema>;

export const sessionModules = {
  "./app/sessionSync.ts": () => import("../dist/convex/sessionSync"),
  "./app/teams.ts": () => import("../dist/convex/teams"),
};

const applyEvent = makeFunctionReference<"mutation", { seq: number; sentAt: number; event: SessionSyncEvent }>("sessionSync:_applyEvent");

export async function syncEvent(t: App, event: SessionSyncEvent) {
  const maybeState = Option.fromNullOr(
    await t.run((ctx) =>
      ctx.db
        .query("sessionSyncState")
        .withIndex("by_organization", (q) => q.eq("organization", organization))
        .unique(),
    ),
  );
  const maybePrevious = Option.flatMap(maybeState, (row) => Option.fromUndefinedOr(row.lastAppliedSeq));
  const seq = Option.getOrElse(maybePrevious, () => 0) + 1;
  await t.mutation(applyEvent, { seq, sentAt: Date.now(), event });
}

type SessionInput = { account: string } | { account: string; deviceId: string };

export async function adminSession(t: App, input: SessionInput) {
  await t.mutation(makeFunctionReference<"mutation">("teams:bootstrapAdmin"), { account: input.account });
  return session(t, input);
}

export async function session(t: App, input: SessionInput) {
  const sessionId = crypto.randomUUID();
  const sessionToken = await deriveOrgSessionToken(sessionId, organization);
  await syncEvent(t, {
    kind: "upsert",
    session: {
      sessionId,
      accountId: input.account,
      orgTokenHash: await sha256Hex(sessionToken),
      expiresAt: Date.now() + 86_400_000,
      ...("deviceId" in input ? { deviceId: input.deviceId } : {}),
    },
  });
  return { sessionToken };
}

/** Send the same organization session through the worker RPC and HTTP interfaces. */
export function workerClient(t: App, { sessionToken }: { sessionToken: string }) {
  return {
    query: (ref: FunctionReference<"query">, args: Record<string, unknown>): Promise<unknown> => t.query(ref, { ...args, sessionToken }),
    mutation: (ref: FunctionReference<"mutation">, args: Record<string, unknown>): Promise<unknown> => t.mutation(ref, { ...args, sessionToken }),
    action: (ref: FunctionReference<"action">, args: Record<string, unknown>): Promise<unknown> => t.action(ref, { ...args, sessionToken }),
    fetch: (path: string, init: RequestInit = {}) => {
      const headers = new Headers(Option.getOrElse(Option.fromUndefinedOr(init.headers), () => ({})));
      headers.set("x-jive-session-token", sessionToken);
      return t.fetch(path, { ...init, headers });
    },
  };
}
