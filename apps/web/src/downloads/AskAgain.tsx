import { maxAskerNameLength, maxAskNoteLength, maxEmailLength } from "@tranzfer/contracts";
import type { LinkAccess } from "@tranzfer/contracts";
import * as Exit from "effect/Exit";
import { action, createOptimistic, createSignal, Show, useContext } from "solid-js";
import { css } from "styled-system/css";

import { ApiClient } from "../api/client";
import { appError } from "../api/errors";
import { RuntimeContext } from "../api/solid-effect";
import { field, fieldLabel } from "../dashboard/parts";
import { Button } from "../ui/Button";

/** Lets whoever holds an expired link ask its sender for the files again. */
export const AskAgain = (props: { access: LinkAccess; senderName: string }) => {
  const runtime = useContext(RuntimeContext);
  const [name, setName] = createSignal("");
  const [note, setNote] = createSignal("");
  const [email, setEmail] = createSignal("");
  const [problem, setProblem] = createSignal<string>();
  const [asked, setAsked] = createSignal<{ next: string; title: string }>();
  const [asking, setAsking] = createOptimistic(false);

  const ask = action(async function* ask(words: { email: string; name: string; note: string }) {
    setAsking(true);
    setProblem(undefined);
    const { access } = props;
    const exit = await runtime.runPromiseExit(
      ApiClient.use((api) =>
        api.AskForLink({ ...access, ...words, email: words.email === "" ? null : words.email }),
      ),
    );
    yield;
    if (Exit.isFailure(exit)) {
      setProblem(appError(exit.cause).message);
    } else if (exit.value.full) {
      setAsked({
        next: "Yours wasn't added. If they send the files again, they show up at this same link.",
        title: `${props.senderName} already has many requests for this.`,
      });
    } else {
      const { willEmail } = exit.value;
      const kept = willEmail
        ? `We'll email ${words.email} if the files come back. They show up at this same link.`
        : "We couldn't keep your email address, so check this link again later.";
      setAsked({
        next:
          words.email === ""
            ? "Keep this link. If they send the files again, they show up right here."
            : kept,
        title: `${props.senderName} has your request.`,
      });
    }
  });

  return (
    <div class={css({ mt: "6" })}>
      <Show
        when={asked()}
        fallback={
          <form
            class={css({ display: "grid", gap: "3", maxW: "[420px]" })}
            onSubmit={(event) => {
              event.preventDefault();
              void ask({ email: email().trim(), name: name(), note: note() });
            }}
          >
            <label class={fieldLabel}>
              Your name, optional
              <input
                autocomplete="name"
                class={field}
                maxlength={maxAskerNameLength}
                name="name"
                onInput={(event) => {
                  setName(event.currentTarget.value);
                }}
                value={name()}
              />
            </label>
            <label class={fieldLabel}>
              A short note, optional
              <textarea
                class={field}
                maxlength={maxAskNoteLength}
                name="note"
                onInput={(event) => {
                  setNote(event.currentTarget.value);
                }}
                rows={2}
                value={note()}
              />
            </label>
            <label class={fieldLabel}>
              Your email, optional
              <input
                autocomplete="email"
                class={field}
                maxlength={maxEmailLength}
                name="email"
                onInput={(event) => {
                  setEmail(event.currentTarget.value);
                }}
                type="email"
                value={email()}
              />
            </label>
            <p class={css({ color: "mut", textStyle: "sm" })}>
              We only use your email to tell you it's back, then delete it. {props.senderName} sees
              your name and note, not your email.
            </p>
            <Show when={problem()}>
              {(message) => (
                <p class={css({ color: "rust", textStyle: "sm" })} role="alert">
                  {message()}
                </p>
              )}
            </Show>
            <div>
              <Button disabled={asking()} type="submit">
                {asking() ? "Asking…" : "Ask for it again"}
              </Button>
            </div>
          </form>
        }
      >
        {(next) => (
          <div role="status">
            <p class={css({ fontWeight: "semibold" })}>{next().title}</p>
            <p class={css({ color: "ink/80", mt: "1", overflowWrap: "anywhere" })}>{next().next}</p>
          </div>
        )}
      </Show>
    </div>
  );
};
