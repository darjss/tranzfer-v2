import type { DeliveryId, InboxDelivery } from "@tranzfer/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { Person } from "../shared/transfers";
import { JobStore } from "./job-store";
import { Live } from "./live";
import { Session } from "./session";

interface Known {
  readonly deliveries: Option.Option<readonly InboxDelivery[]>;
  readonly people: Option.Option<readonly Person[]>;
}
const nothing: Known = { deliveries: Option.none(), people: Option.none() };

const make = Effect.gen(function* makeInbox() {
  const live = yield* Live;
  const session = yield* Session;
  const store = yield* JobStore;
  const active = yield* Ref.make(false);
  // Nothing until this session's first answer. A failed poll keeps the last one.
  const latest = yield* SubscriptionRef.make(nothing);
  const wake = yield* Queue.sliding<void>(1);

  const askPeople = session
    .ask((api) => api.ListConnections())
    .pipe(
      Effect.map((connections) =>
        connections.flatMap(({ email, id, name, status }): readonly Person[] =>
          status === "connected" ? [{ id, name: name ?? email }] : [],
        ),
      ),
    );

  const poll = Effect.gen(function* poll() {
    const asked = yield* session.principal;
    if (Option.isNone(asked)) {
      return;
    }
    // Who is connected matters to the window and to folders, and to nothing else.
    const matters = (yield* Ref.get(active)) || store.folders(asked.value.id).length > 0;
    const people = matters ? yield* Effect.option(askPeople) : Option.none();
    const deliveries = yield* Effect.option(session.ask((api) => api.ListInbox()));
    const now = yield* session.principal;
    // Somebody else may have signed in while this was on its way.
    if (Option.isSome(now) && now.value.id === asked.value.id) {
      yield* SubscriptionRef.update(latest, (before) => ({
        deliveries: Option.orElse(deliveries, () => before.deliveries),
        people: Option.orElse(people, () => before.people),
      }));
      live.changed();
    }
  });
  yield* poll.pipe(
    Effect.andThen(Ref.get(active)),
    Effect.flatMap((watched) =>
      Effect.timeoutOption(Queue.take(wake), watched ? "30 seconds" : "1 minute"),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* session.changes.pipe(
    Stream.map(Option.map(({ principal }) => principal.id)),
    Stream.changes,
    Stream.runForEach(() =>
      Effect.andThen(SubscriptionRef.set(latest, nothing), Queue.offer(wake, undefined)),
    ),
    Effect.forkScoped,
  );

  return {
    askPeople,
    /** Somebody is looking at the window, or no longer is. */
    attend: (watched: boolean) => Ref.set(active, watched),
    /** What is known after each poll. */
    changes: SubscriptionRef.changes(latest),
    find: (id: DeliveryId) =>
      Effect.map(SubscriptionRef.get(latest), ({ deliveries }) =>
        Option.getOrElse(deliveries, () => []).find((delivery) => delivery.id === id),
      ),
    latest: SubscriptionRef.get(latest),
    /** Asks now instead of at the next poll. */
    look: Effect.asVoid(Queue.offer(wake, undefined)),
  };
});

/** What people sent the signed-in account, and who they are, as of the last poll. */
export class Inbox extends Context.Service<Inbox, Effect.Success<typeof make>>()(
  "tranzfer/desktop/Inbox",
) {
  static readonly layer = Layer.effect(Inbox, make);
}
