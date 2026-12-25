import type { Connection, ConnectionId } from "@tranzfer/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import { action, createOptimistic, createOptimisticStore, refresh } from "solid-js";

import { ApiClient } from "../api/client";
import { appError } from "../api/errors";
import type { ApiError } from "../api/errors";
import { retryTransport } from "../api/retry";
import { runEffect } from "../api/solid-effect";
import type { AppServices } from "../api/solid-effect";

/**
 * The people this account is connected to, invited, was invited by or
 * blocked, and the actions that change them. Each action resolves to a
 * problem to show, or undefined when it went through.
 */
export const createPeople = (runtime: ManagedRuntime.ManagedRuntime<AppServices, never>) => {
  const [people, setPeople] = createOptimisticStore<Connection[]>(
    () =>
      runEffect(
        ApiClient.use((api) =>
          retryTransport(api.ListConnections()).pipe(Effect.map((list) => [...list])),
        ),
      ),
    [],
    { key: "id" },
  );

  // Shows `next` for the row at once (undefined takes it off the list), then
  // the re-read reconciles. The API's answers carry no state of their own.
  const change = action(async function* change(
    connectionId: ConnectionId,
    next: Connection["status"] | undefined,
    call: (api: ApiClient["Service"]) => Effect.Effect<void, ApiError>,
  ) {
    setPeople((list) => {
      if (next === undefined) {
        return list.filter((person) => person.id !== connectionId);
      }
      // Object.assign because the contract types are readonly.
      const row = list.find((person) => person.id === connectionId);
      if (row !== undefined) {
        Object.assign(row, { status: next });
      }
      return list;
    });
    const exit = await runtime.runPromiseExit(ApiClient.use(call));
    yield;
    void refresh(people);
    return Exit.isFailure(exit) ? appError(exit.cause).message : undefined;
  });

  const [inviting, setInviting] = createOptimistic(false);
  const invite = action(async function* invite(email: string) {
    setInviting(true);
    const exit = await runtime.runPromiseExit(
      ApiClient.use((api) => api.InviteConnection({ email })),
    );
    yield;
    void refresh(people);
    return Exit.isFailure(exit) ? appError(exit.cause).message : undefined;
  });

  return {
    accept: async (connectionId: ConnectionId) =>
      await change(connectionId, "connected", (api) => api.AcceptConnection({ connectionId })),
    block: async (connectionId: ConnectionId) =>
      await change(connectionId, "blocked", (api) => api.BlockConnection({ connectionId })),
    invite,
    inviting,
    people,
    remove: async (connectionId: ConnectionId) =>
      await change(connectionId, undefined, (api) => api.RemoveConnection({ connectionId })),
    unblock: async (connectionId: ConnectionId) =>
      await change(connectionId, undefined, (api) => api.UnblockConnection({ connectionId })),
  };
};
