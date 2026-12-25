import type { DeliveryId, InboxDelivery } from "@tranzfer/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { Live } from "./live";
import { Session } from "./session";

const make = Effect.gen(function* makeInbox() {
  const live = yield* Live;
  const session = yield* Session;
  const active = yield* Ref.make(false);
  // None until this session's first answer. A failed poll keeps the last one.
  const latest = yield* Ref.make(Option.none<readonly InboxDelivery[]>());
  const wake = yield* Queue.sliding<void>(1);

  const poll = Effect.gen(function* poll() {
    const asked = yield* session.principal;
    if (Option.isNone(asked)) {
      return;
    }
    const answer = yield* Effect.option(session.ask((api) => api.ListInbox()));
    const now = yield* session.principal;
    // Somebody else may have signed in while this was on its way.
    if (Option.isSome(answer) && Option.isSome(now) && now.value.id === asked.value.id) {
      yield* Ref.set(latest, answer);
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
      Effect.andThen(Ref.set(latest, Option.none()), Queue.offer(wake, undefined)),
    ),
    Effect.forkScoped,
  );

  return {
    /** Somebody is looking at the window, or no longer is. */
    attend: (watched: boolean) => Ref.set(active, watched),
    find: (id: DeliveryId) =>
      Effect.map(Ref.get(latest), (list) =>
        Option.getOrElse(list, () => []).find((delivery) => delivery.id === id),
      ),
    latest: Ref.get(latest),
    /** Asks now instead of at the next poll. */
    look: Effect.asVoid(Queue.offer(wake, undefined)),
  };
});

/** What people sent the signed-in account, as of the last poll. */
export class Inbox extends Context.Service<Inbox, Effect.Success<typeof make>>()(
  "tranzfer/desktop/Inbox",
) {
  static readonly layer = Layer.effect(Inbox, make);
}
