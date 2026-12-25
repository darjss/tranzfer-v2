import { createSignal, For, Match, Show, Switch } from "solid-js";
import { css } from "styled-system/css";

import { CardStage, Doubt, DriveCount, Verdict } from "../shared/cards";
import type { CardDesk, CardProgress, CardResult, Problem } from "../shared/cards";
import { Intent } from "../shared/snapshot";
import { Button } from "./Button";
import {
  cardProblemWords,
  copyProblemWords,
  doubtWords,
  leftOutWords,
  progressWords,
  timeOf,
} from "./card-words";
import { files } from "./words";

const DRIVES = 2;

const quiet = css({ color: "mut", textStyle: "sm" });
const row = css({ display: "flex", flexWrap: "wrap", gap: "2", mt: "4" });
const label = css({ fontSize: "13", fontWeight: "semibold", mt: "4" });
const path = css({ fontFamily: "mono", fontSize: "13", overflowWrap: "anywhere" });
const title = css({ fontSize: "17", fontWeight: "semibold" });

type Send = (intent: Intent) => void;

const Form = (props: {
  desk: CardDesk;
  onWanted: (drives: DriveCount) => void;
  send: Send;
  stopped: boolean;
  wanted: DriveCount;
}) => {
  const choose = () => {
    props.send(Intent.cases.ChooseCard.make({}));
  };
  return (
    <>
      <Show when={props.stopped}>
        <p class={css({ color: "rust", mb: "2", textStyle: "sm" })} role="alert">
          The last copy stopped before it finished, so don't format the card. Copy it again, and we
          continue from what is there.
        </p>
      </Show>
      <Show
        when={props.desk.card}
        fallback={
          <>
            <p class={quiet}>
              Copy a card to your drives. We compare every byte and tell you when you can format it.
            </p>
            <div class={row}>
              <Button look="outline" onClick={choose}>
                Choose a card
              </Button>
            </div>
          </>
        }
      >
        {(card) => (
          <>
            <h3 class={css({ fontSize: "13", fontWeight: "semibold", mt: "2" })}>The card</h3>
            <p class={path}>{card()}</p>
            <h3 class={label}>Copy it into</h3>
            <Show
              when={props.desk.destinations.length > 0}
              fallback={<p class={quiet}>A folder on each drive that should have a copy.</p>}
            >
              <ul class={css({ listStyle: "none" })}>
                <For each={props.desk.destinations} keyed={(destination) => destination}>
                  {(destination) => (
                    <li class={css({ alignItems: "center", display: "flex", gap: "2", py: "1" })}>
                      <span class={[path, css({ flex: "1", minW: "0" })]}>{destination()}</span>
                      <Button
                        aria-label={`Remove ${destination()}`}
                        look="small"
                        onClick={() => {
                          props.send(Intent.cases.RemoveDestination.make({ path: destination() }));
                        }}
                      >
                        Remove
                      </Button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <label
              class={css({
                alignItems: "center",
                display: "flex",
                gap: "2",
                mt: "4",
                textStyle: "sm",
              })}
            >
              Call it safe when it's on
              <select
                class={css({ bg: "panel", borderRadius: "lg", px: "2", py: "1", shadow: "ring" })}
                onChange={(event) => {
                  const picked = DriveCount.literals.find(
                    (option) => String(option) === event.currentTarget.value,
                  );
                  props.onWanted(picked ?? DRIVES);
                }}
              >
                <For each={DriveCount.literals}>
                  {(option) => (
                    <option selected={option === props.wanted} value={String(option)}>
                      {option === 1 ? "1 drive" : `${option} separate drives`}
                    </option>
                  )}
                </For>
              </select>
            </label>
            <div class={row}>
              <Button
                disabled={props.desk.destinations.length === 0}
                look="fill"
                onClick={() => {
                  props.send(Intent.cases.CopyCard.make({ drivesWanted: props.wanted }));
                }}
              >
                Copy and check
              </Button>
              <Button
                look="outline"
                onClick={() => {
                  props.send(Intent.cases.AddDestination.make({}));
                }}
              >
                Add folders
              </Button>
              <Button look="outline" onClick={choose}>
                Another card
              </Button>
            </div>
          </>
        )}
      </Show>
    </>
  );
};

const Copying = (props: { card: string; progress: CardProgress; send: Send }) => {
  const [confirming, setConfirming] = createSignal(false);
  const percent = () => Math.floor((props.progress.done / Math.max(props.progress.bytes, 1)) * 100);
  return (
    <>
      <p class={path}>{props.card}</p>
      <div
        aria-label={props.progress.step === "checking" ? "Checked" : "Copied"}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent()}
        class={css({ bg: "line", borderRadius: "full", h: "1.5", mt: "3", overflow: "hidden" })}
        role="progressbar"
      >
        <div class={css({ bg: "blue", h: "full" })} style={{ width: `${percent()}%` }} />
      </div>
      <p
        class={css({ color: "mut", fontSize: "13", fontVariantNumeric: "tabular-nums", mt: "2" })}
        role="status"
      >
        {progressWords(props.progress)}
      </p>
      <p class={css({ color: "mut", fontSize: "13", mt: "1" })}>
        Leave the card and the drives connected. Don't format the card yet.
      </p>
      <Show
        when={confirming()}
        fallback={
          <div class={css({ mt: "3" })}>
            <Button
              look="small"
              onClick={() => {
                setConfirming(true);
              }}
            >
              Stop copying
            </Button>
          </div>
        }
      >
        <p class={css({ mt: "3", textStyle: "sm" })}>
          Stop now? The card isn't safe to format then. What is already copied stays, and the next
          copy continues from there.
        </p>
        <div class={css({ display: "flex", gap: "2", mt: "2" })}>
          <Button
            look="small"
            onClick={() => {
              props.send(Intent.cases.StopCard.make({}));
            }}
          >
            Stop
          </Button>
          <Button
            look="small"
            onClick={() => {
              setConfirming(false);
            }}
          >
            Keep copying
          </Button>
        </div>
      </Show>
    </>
  );
};

const Problems = (props: { problems: readonly Problem[]; words: (problem: Problem) => string }) => (
  <For each={props.problems}>
    {(problem) => (
      <div class={css({ mt: "2" })}>
        <p class={css({ color: "rust", textStyle: "sm" })}>{props.words(problem)}</p>
        <ul class={css({ listStyle: "none" })}>
          <For each={problem.paths}>{(name) => <li class={path}>{name}</li>}</For>
        </ul>
        <Show when={problem.paths.length > 0 && problem.count > problem.paths.length}>
          <p class={quiet}>and {files(problem.count - problem.paths.length)} more</p>
        </Show>
      </div>
    )}
  </For>
);

const Finished = (props: { result: CardResult; send: Send }) => {
  const safe = () =>
    Verdict.guards.SafeToFormat(props.result.verdict) ? props.result.verdict : undefined;
  const doubts = () =>
    Verdict.guards.DoNotFormat(props.result.verdict) ? props.result.verdict.doubts : [];
  // Without these every file on the card was compared with each copy.
  const compared = () =>
    !doubts().some((doubt) => Doubt.guards.Card(doubt) || Doubt.guards.NothingFound(doubt));
  return (
    <>
      <div role="alert">
        <Show
          when={safe()}
          fallback={
            <div class={css({ bg: "rust/10", borderRadius: "2xl", mt: "3", p: "4" })}>
              <p class={css({ color: "rust", fontSize: "22", fontWeight: "semibold" })}>
                Don't format this card yet.
              </p>
              <For each={doubts()}>
                {(doubt) => (
                  <>
                    <p class={css({ mt: "2", textStyle: "sm" })}>{doubtWords(doubt)}</p>
                    <Problems
                      problems={Doubt.guards.Card(doubt) ? doubt.problems : []}
                      words={cardProblemWords}
                    />
                  </>
                )}
              </For>
            </div>
          }
        >
          {(verdict) => (
            <div class={css({ bg: "ok/12", borderRadius: "2xl", mt: "3", p: "4" })}>
              <p class={css({ color: "ok", fontSize: "22", fontWeight: "semibold" })}>
                Safe to format.
              </p>
              <p class={css({ mt: "2", textStyle: "sm" })}>
                {files(verdict().files)} on{" "}
                {verdict().drives === 1 ? "1 drive" : `${verdict().drives} separate drives`} match
                the card. We checked at {timeOf(props.result.at)}. If you record on the card after
                that, copy it again first.
              </p>
            </div>
          )}
        </Show>
        <Show when={props.result.leftOut.length > 0}>
          <p class={css({ mt: "3", overflowWrap: "anywhere", textStyle: "sm" })}>
            {leftOutWords(props.result.leftOut)}
          </p>
        </Show>
      </div>
      <Show when={props.result.copies.length > 0}>
        <h3 class={label}>The copies</h3>
        <ul class={css({ listStyle: "none" })}>
          <For each={props.result.copies}>
            {(copy) => (
              <li class={css({ mt: "2" })}>
                <p class={path}>{copy.folder ?? copy.destination}</p>
                <Show when={compared() && copy.problems.length === 0}>
                  <p class={css({ color: "ok", textStyle: "sm" })}>
                    Every {props.result.leftOut.length > 0 ? "other file" : "file"} matches the
                    card.
                  </p>
                </Show>
                <Problems problems={copy.problems} words={copyProblemWords} />
              </li>
            )}
          </For>
        </ul>
      </Show>
      <div class={row}>
        <Button
          look="outline"
          onClick={() => {
            props.send(Intent.cases.PutCardAway.make({}));
          }}
        >
          {safe() === undefined ? "Copy it again" : "Done"}
        </Button>
      </div>
    </>
  );
};

/** Copies a camera card and says whether it can be formatted. */
export const Card = (props: { desk: CardDesk; send: Send }) => {
  // Out here, so another try asks for as many drives as the last one.
  const [wanted, setWanted] = createSignal<DriveCount>(DRIVES);
  const choosing = () =>
    CardStage.guards.Choosing(props.desk.stage) ? props.desk.stage : undefined;
  const copying = () => (CardStage.guards.Copying(props.desk.stage) ? props.desk.stage : undefined);
  const finished = () =>
    CardStage.guards.Finished(props.desk.stage) ? props.desk.stage : undefined;
  return (
    <section
      aria-labelledby="card-title"
      class={css({ bg: "panel", borderRadius: "card", mt: "6", p: "5", shadow: "paperRow" })}
    >
      <h2 class={title} id="card-title">
        Camera card
      </h2>
      <Switch>
        <Match when={choosing()}>
          {(stage) => (
            <Form
              desk={props.desk}
              onWanted={setWanted}
              send={props.send}
              stopped={stage().stopped}
              wanted={wanted()}
            />
          )}
        </Match>
        <Match when={copying()}>
          {(stage) => (
            <Copying card={props.desk.card ?? ""} progress={stage().progress} send={props.send} />
          )}
        </Match>
        <Match when={finished()}>
          {(stage) => <Finished result={stage().result} send={props.send} />}
        </Match>
      </Switch>
    </section>
  );
};
