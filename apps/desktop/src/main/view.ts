import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { Snapshot } from "../shared/snapshot";

/** The one snapshot the window shows. Each part of main updates its own fields. */
export class View extends Context.Service<
  View,
  {
    readonly changes: Stream.Stream<Snapshot>;
    readonly get: Effect.Effect<Snapshot>;
    readonly update: (fields: Partial<Snapshot>) => Effect.Effect<void>;
  }
>()("tranzfer/desktop/View") {
  static readonly layer = (initial: Snapshot) =>
    Layer.effect(
      View,
      Effect.map(SubscriptionRef.make(initial), (ref) =>
        View.of({
          changes: SubscriptionRef.changes(ref),
          get: SubscriptionRef.get(ref),
          update: (fields) => SubscriptionRef.update(ref, (now) => ({ ...now, ...fields })),
        }),
      ),
    );
}
