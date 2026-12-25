import type { DeliveryId, InboxDelivery } from "@tranzfer/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import { action, createOptimisticStore, onSettled, refresh } from "solid-js";

import { ApiClient } from "../api/client";
import { appError } from "../api/errors";
import { retryTransport } from "../api/retry";
import { runEffect } from "../api/solid-effect";
import type { AppServices } from "../api/solid-effect";

const POLL_MS = 30_000;

/** Deliveries connected people sent to this account, read again while the page is visible. */
export const createInbox = (runtime: ManagedRuntime.ManagedRuntime<AppServices, never>) => {
  const [inbox, setInbox] = createOptimisticStore<InboxDelivery[]>(
    () =>
      runEffect(
        ApiClient.use((api) =>
          retryTransport(api.ListInbox()).pipe(Effect.map((list) => [...list])),
        ),
      ),
    [],
    { key: "id" },
  );
  onSettled(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void refresh(inbox);
      }
    }, POLL_MS);
    return () => {
      clearInterval(timer);
    };
  });

  /** Resolves to a problem to show, or undefined once the delivery is off the list. */
  const hide = action(async function* hide(deliveryId: DeliveryId) {
    setInbox((list) => list.filter((delivery) => delivery.id !== deliveryId));
    const exit = await runtime.runPromiseExit(
      ApiClient.use((api) => api.HideInboxDelivery({ deliveryId })),
    );
    yield;
    void refresh(inbox);
    return Exit.isFailure(exit) ? appError(exit.cause).message : undefined;
  });

  return { hide, inbox };
};
