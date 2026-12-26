import { createSignal, For, Show } from "solid-js";
import { css } from "styled-system/css";

import { Intent } from "../shared/snapshot";
import { JobState } from "../shared/transfers";
import type { Job, JobAction } from "../shared/transfers";
import { Button } from "./Button";
import { NeededBy } from "./NeededBy";
import {
  isFinal,
  neededWords,
  peopleWords,
  skippedWords,
  stateWords,
  versionWords,
  wayWords,
} from "./words";

const share = (part: number, whole: number) =>
  `${whole === 0 ? 0 : Math.min((part / whole) * 100, 100)}%`;

/** Solid blue is confirmed. The pale part is on its way and may have to go again. */
const Bar = (props: { job: Job }) => {
  const inFlight = () => (JobState.guards.Moving(props.job.state) ? props.job.state.inFlight : 0);
  return (
    <div
      aria-label={`${props.job.title}, confirmed`}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={Math.floor((props.job.confirmed / Math.max(props.job.bytes, 1)) * 100)}
      class={css({
        bg: "line",
        borderRadius: "full",
        h: "1.5",
        mt: "2",
        overflow: "hidden",
        pos: "relative",
      })}
      role="progressbar"
    >
      <div
        class={css({ bg: "blue/30", h: "full", pos: "absolute" })}
        style={{ width: share(props.job.confirmed + inFlight(), props.job.bytes) }}
      />
      <div
        class={css({ bg: "blue", h: "full", pos: "absolute" })}
        style={{ width: share(props.job.confirmed, props.job.bytes) }}
      />
    </div>
  );
};

/** Whether it will be done in time, and what helps when it won't. */
const Deadline = (props: { job: Job; send: (intent: Intent) => void }) => (
  <Show when={neededWords(props.job)}>
    {(words) => (
      <>
        <p
          class={css({
            "&[data-late=true]": { color: "rust" },
            color: "mut",
            fontSize: "13",
            mt: "1",
          })}
          data-late={props.job.late ? "true" : "false"}
          role="status"
        >
          {words()}
        </p>
        <div
          class={css({
            _empty: { display: "none" },
            display: "flex",
            flexWrap: "wrap",
            gap: "2",
            mt: "2",
          })}
        >
          <For each={props.job.ways} keyed={(way) => way.how}>
            {(way) => (
              <Button
                look="small"
                onClick={() => {
                  if (way().how === "first") {
                    props.send(Intent.cases.Act.make({ action: "first", key: props.job.key }));
                  } else {
                    props.send(Intent.cases.SetLimits.make({ change: { sendMbps: null } }));
                  }
                }}
              >
                {wayWords(way())}
              </Button>
            )}
          </For>
        </div>
      </>
    )}
  </Show>
);

const Row = (props: { job: Job; send: (intent: Intent) => void }) => {
  const [confirming, setConfirming] = createSignal(false);
  const [timing, setTiming] = createSignal(false);
  const act = (action: JobAction) => {
    props.send(Intent.cases.Act.make({ action, key: props.job.key }));
  };
  const is = (...tags: readonly JobState["_tag"][]) => JobState.isAnyOf(tags)(props.job.state);
  const problem = () =>
    JobState.guards.Stopped(props.job.state) ? props.job.state.problem : undefined;
  const over = () => {
    const stopped = problem();
    return is("Done") || (stopped !== undefined && isFinal(stopped, props.job.kind));
  };
  return (
    <li class={css({ bg: "panel", borderRadius: "2xl", px: "4", py: "3.5", shadow: "paperRow" })}>
      <h3
        class={css({ fontSize: "15", fontWeight: "semibold", truncate: true })}
        title={props.job.title}
      >
        {props.job.title}
      </h3>
      <p class={css({ color: "mut", fontSize: "13", truncate: true })}>{peopleWords(props.job)}</p>
      <Show when={!is("Cancelling", "Done")}>
        <Bar job={props.job} />
      </Show>
      <p
        class={css({
          "&[data-problem=true]": { color: "rust" },
          color: "mut",
          fontSize: "13",
          fontVariantNumeric: "tabular-nums",
          mt: "2",
          overflowWrap: "anywhere",
        })}
        data-problem={problem() === undefined ? "false" : "true"}
        role="status"
      >
        {stateWords(props.job)}
      </p>
      <For
        each={[skippedWords(props.job), versionWords(props.job)].filter(
          (words) => words !== undefined,
        )}
      >
        {(words) => <p class={css({ color: "mut", fontSize: "13", mt: "1" })}>{words}</p>}
      </For>
      <Deadline job={props.job} send={props.send} />
      <Show when={timing()}>
        <div class={css({ mt: "3" })}>
          <NeededBy
            at={props.job.neededBy}
            onChange={(at) => {
              props.send(Intent.cases.SetNeededBy.make({ at, key: props.job.key }));
            }}
          />
        </div>
      </Show>
      <Show
        when={!confirming()}
        fallback={
          <div class={css({ mt: "3" })}>
            <p class={css({ textStyle: "sm" })}>
              {props.job.kind === "upload"
                ? "Cancel this delivery? What is uploaded gets deleted. The files on this computer stay."
                : "Cancel this download? Unfinished files get deleted. Files that are already saved stay."}
            </p>
            <div class={css({ display: "flex", gap: "2", mt: "2" })}>
              <Button
                look="small"
                onClick={() => {
                  setConfirming(false);
                  act("cancel");
                }}
              >
                {props.job.kind === "upload" ? "Cancel delivery" : "Cancel download"}
              </Button>
              <Button
                look="small"
                onClick={() => {
                  setConfirming(false);
                }}
              >
                Keep it
              </Button>
            </div>
          </div>
        }
      >
        <div class={css({ display: "flex", flexWrap: "wrap", gap: "2", mt: "3" })}>
          <Show when={is("Checking", "Comparing", "Copying", "Finishing", "Moving", "Waiting")}>
            <Button
              aria-label={`Pause ${props.job.title}`}
              look="small"
              onClick={() => {
                act("pause");
              }}
            >
              Pause
            </Button>
          </Show>
          <Show when={is("Paused")}>
            <Button
              aria-label={`Resume ${props.job.title}`}
              look="small"
              onClick={() => {
                act("resume");
              }}
            >
              Resume
            </Button>
          </Show>
          <Show when={is("Stopped") && !over()}>
            <Button
              aria-label={`Retry ${props.job.title}`}
              look="small"
              onClick={() => {
                act("retry");
              }}
            >
              Retry
            </Button>
          </Show>
          <Show when={props.job.kind === "download" && is("Done", "Finishing")}>
            <Button
              aria-label={`Show ${props.job.title} in its folder`}
              look="small"
              onClick={() => {
                props.send(Intent.cases.Reveal.make({ key: props.job.key }));
              }}
            >
              Show in folder
            </Button>
          </Show>
          <Show when={props.job.kind === "upload" && is("Done")}>
            <Button
              aria-label={`Copy the link of ${props.job.title}`}
              look="small"
              onClick={() => {
                props.send(Intent.cases.CopyLink.make({ key: props.job.key }));
              }}
            >
              Copy link
            </Button>
          </Show>
          <Show when={props.job.kind === "upload" && !is("Cancelling") && !over()}>
            <Button
              aria-label={`When ${props.job.title} is needed`}
              look="small"
              onClick={() => {
                setTiming((shown) => !shown);
              }}
            >
              {timing() ? "OK" : "Needed by…"}
            </Button>
          </Show>
          <Show when={!is("Cancelling")}>
            <Button
              aria-label={`${over() ? "Remove" : "Cancel"} ${props.job.title}`}
              look="small"
              onClick={() => {
                if (over()) {
                  act("cancel");
                } else {
                  setConfirming(true);
                }
              }}
            >
              {over() ? "Remove" : "Cancel"}
            </Button>
          </Show>
        </div>
      </Show>
    </li>
  );
};

/** Every delivery on its way, newest first. */
export const Jobs = (props: { jobs: readonly Job[]; send: (intent: Intent) => void }) => (
  <Show when={props.jobs.length > 0}>
    <section aria-labelledby="jobs-title" class={css({ mt: "6" })}>
      <h2 class={css({ fontSize: "17", fontWeight: "semibold" })} id="jobs-title">
        Transfers
      </h2>
      <ul class={css({ display: "grid", gap: "2.5", listStyle: "none", mt: "3" })}>
        {/* Every snapshot brings new objects, so rows are kept by key. */}
        <For each={props.jobs} keyed={(job) => job.key}>
          {(job) => <Row job={job()} send={props.send} />}
        </For>
      </ul>
    </section>
  </Show>
);
