import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { CardProgress, CardStage } from "../shared/cards";
import type { CardDesk, DriveCount } from "../shared/cards";
import { Engine } from "./engine";
import { askPaths } from "./transfers";
import { View } from "./view";

const isProgress = Schema.is(CardProgress);

/** Copies a camera card and says whether it can be formatted. One card at a time. */
export class Cards extends Context.Service<
  Cards,
  {
    /** Asks for folders to copy into, one or several. */
    readonly addDestination: Effect.Effect<void>;
    readonly choose: Effect.Effect<void>;
    readonly copy: (drivesWanted: DriveCount) => Effect.Effect<void>;
    /** Back to what was picked. */
    readonly putAway: Effect.Effect<void>;
    readonly removeDestination: (path: string) => Effect.Effect<void>;
    readonly stop: Effect.Effect<void>;
  }
>()("tranzfer/desktop/Cards") {
  static readonly layer = Layer.effect(
    Cards,
    Effect.gen(function* cards() {
      const engine = yield* Engine;
      const view = yield* View;
      const copying = yield* FiberHandle.make();

      const show = (fields: Partial<CardDesk>) =>
        Effect.flatMap(view.get, ({ cards: now }) => view.update({ cards: { ...now, ...fields } }));
      const choosing = (stopped: boolean) =>
        show({ stage: CardStage.cases.Choosing.make({ stopped }) });
      // What was picked only changes while nothing is copied from it.
      const change = (next: (now: CardDesk) => Partial<CardDesk>) =>
        Effect.flatMap(view.get, ({ cards: now }) =>
          CardStage.guards.Choosing(now.stage) ? show(next(now)) : Effect.void,
        );

      return Cards.of({
        addDestination: Effect.flatMap(
          askPaths({
            buttonLabel: "Copy here",
            properties: ["openDirectory", "createDirectory", "multiSelections"],
            title: "Choose where the copies go",
          }),
          (paths) =>
            change(({ destinations }) => ({
              destinations: [...new Set([...destinations, ...paths])],
            })),
        ),
        choose: Effect.flatMap(
          askPaths({
            buttonLabel: "Choose this card",
            properties: ["openDirectory"],
            title: "Choose the camera card",
          }),
          ([card]) => (card === undefined ? Effect.void : change(() => ({ card }))),
        ),
        copy: (drivesWanted) =>
          Effect.gen(function* copy() {
            const { card, destinations, stage } = (yield* view.get).cards;
            if (card === null || destinations.length === 0 || !CardStage.guards.Choosing(stage)) {
              return;
            }
            yield* show({
              stage: CardStage.cases.Copying.make({
                progress: { bytes: 0, done: 0, step: "looking" },
              }),
            });
            yield* engine
              .call((client) =>
                Stream.runForEach(client.CopyCard({ card, destinations, drivesWanted }), (report) =>
                  show({
                    stage: isProgress(report)
                      ? CardStage.cases.Copying.make({ progress: report })
                      : CardStage.cases.Finished.make({ result: report }),
                  }),
                ),
              )
              .pipe(
                // The engine died. The next copy continues from what is there.
                Effect.catchCause((cause) =>
                  Effect.andThen(Effect.logWarning("card copy ended", cause), choosing(true)),
                ),
                FiberHandle.run(copying),
              );
          }),
        putAway: choosing(false),
        removeDestination: (path) =>
          change(({ destinations }) => ({
            destinations: destinations.filter((destination) => destination !== path),
          })),
        stop: Effect.andThen(FiberHandle.clear(copying), choosing(false)),
      });
    }),
  );
}
