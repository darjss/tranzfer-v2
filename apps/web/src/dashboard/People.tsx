import { ConnectionStatus, EmailAddress } from "@tranzfer/contracts";
import type { Connection, ConnectionId } from "@tranzfer/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { css } from "styled-system/css";

import PhUserPlusBold from "~icons/ph/user-plus-bold";

import { Button } from "../ui/Button";
import { Avatar, field, fieldLabel } from "./parts";

type Act = (connectionId: ConnectionId) => Promise<string | undefined>;

interface Actions {
  accept: Act;
  block: Act;
  remove: Act;
  unblock: Act;
}

const buttons = css({ alignItems: "center", display: "flex", flexWrap: "wrap", gap: "2" });

const says: Record<ConnectionStatus, string> = {
  blocked: "Blocked. They aren't told.",
  connected: "Connected",
  incoming: "Wants to connect with you",
  invited: "Invited, no answer yet",
};

function Person(props: Actions & { person: Connection }) {
  const [confirming, setConfirming] = createSignal(false);
  const [problem, setProblem] = createSignal<string>();
  const called = () => props.person.name ?? props.person.email;
  const run = async (act: Act) => {
    setProblem(undefined);
    const failure = await act(props.person.id);
    setConfirming(false);
    setProblem(failure);
  };
  return (
    <li
      class={css({
        alignItems: "center",
        bg: "panel",
        borderRadius: "2xl",
        columnGap: "3.5",
        display: "grid",
        gridTemplateColumns: { base: "[auto minmax(0,1fr)]", sm: "[auto minmax(0,1fr) auto]" },
        px: "4",
        py: "3.5",
        rowGap: "3",
        shadow: "paperRow",
      })}
    >
      <Avatar image={null} name={called()} />
      <div class={css({ minW: "0" })}>
        <p class={css({ fontSize: "15", fontWeight: "semibold", truncate: true })} title={called()}>
          {called()}
        </p>
        <Show when={props.person.name !== null}>
          <p
            class={css({ color: "mut", fontSize: "13", truncate: true })}
            title={props.person.email}
          >
            {props.person.email}
          </p>
        </Show>
        <p class={css({ color: "mut", fontFamily: "mono", fontSize: "13", mt: "0.5" })}>
          {says[props.person.status]}
        </p>
      </div>
      <Show when={!confirming()}>
        <div class={[buttons, css({ smDown: { gridColumn: "[1 / -1]" } })]}>
          <Switch>
            <Match when={props.person.status === "incoming"}>
              <Button
                aria-label={`Accept ${called()}`}
                onClick={() => {
                  void run(props.accept);
                }}
                size="xs"
              >
                Accept
              </Button>
              <Button
                aria-label={`Block ${called()}`}
                onClick={() => {
                  void run(props.block);
                }}
                size="xs"
                variant="outline"
              >
                Block
              </Button>
            </Match>
            <Match when={props.person.status === "connected"}>
              <Button
                aria-label={`Remove ${called()}`}
                onClick={() => {
                  setConfirming(true);
                }}
                size="xs"
                variant="outline"
              >
                Remove
              </Button>
            </Match>
            <Match when={props.person.status === "invited"}>
              <Button
                aria-label={`Withdraw the invite to ${called()}`}
                onClick={() => {
                  void run(props.remove);
                }}
                size="xs"
                variant="outline"
              >
                Withdraw
              </Button>
            </Match>
            <Match when={props.person.status === "blocked"}>
              <Button
                aria-label={`Unblock ${called()}`}
                onClick={() => {
                  void run(props.unblock);
                }}
                size="xs"
                variant="outline"
              >
                Unblock
              </Button>
            </Match>
          </Switch>
        </div>
      </Show>
      <Show when={confirming()}>
        <div class={[buttons, css({ gridColumn: "[1 / -1]" })]}>
          <span class={css({ fontWeight: "medium", textStyle: "sm", w: "full" })}>
            Remove {called()}? You both leave each other's list. Block them too and their next
            invite won't reach you.
          </span>
          <Button
            onClick={() => {
              void run(props.remove);
            }}
            size="xs"
            variant="danger"
          >
            Yes, remove
          </Button>
          <Button
            onClick={() => {
              void run(props.block);
            }}
            size="xs"
            variant="outline"
          >
            Remove and block
          </Button>
          <Button
            onClick={() => {
              setConfirming(false);
            }}
            size="xs"
            variant="outline"
          >
            Keep
          </Button>
        </div>
      </Show>
      <Show when={problem()}>
        {(message) => (
          <p class={css({ color: "rust", gridColumn: "[1 / -1]", textStyle: "sm" })} role="alert">
            {message()}
          </p>
        )}
      </Show>
    </li>
  );
}

/** People who agreed to connect, and invites both ways. */
export function People(
  props: Actions & {
    invite: (email: string) => Promise<string | undefined>;
    people: readonly Connection[];
  },
) {
  const [email, setEmail] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string>();
  // Invites waiting on this person come first.
  const sorted = createMemo(
    () =>
      ConnectionStatus.literals.flatMap((status) =>
        props.people.filter((person) => person.status === status),
      ),
    { name: "People.sorted" },
  );
  const submit = async () => {
    const address = email().trim();
    if (Option.isNone(Schema.decodeUnknownOption(EmailAddress)(address))) {
      setProblem(`"${address}" doesn't look like an email address.`);
      return;
    }
    setBusy(true);
    setProblem(undefined);
    const failure = await props.invite(address);
    setBusy(false);
    setProblem(failure);
    if (failure === undefined) {
      setEmail("");
    }
  };
  return (
    <section aria-labelledby="people-title" class={css({ display: "grid", gap: "3", mb: "8" })}>
      <h2
        class={css({ fontSize: "17", fontWeight: "semibold", letterSpacing: "snug" })}
        id="people-title"
      >
        People
      </h2>
      <Show when={props.people.length === 0}>
        <p class={css({ color: "mut", textStyle: "sm" })}>
          Work with the same people every week? Invite them here. Once they accept, you're on each
          other's list.
        </p>
      </Show>
      <form
        class={css({ display: "grid", gap: "2" })}
        novalidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label class={fieldLabel} for="invite-email">
          Invite by email. They get one email with your name and address.
        </label>
        <div class={css({ display: "flex", gap: "2" })}>
          <input
            autocomplete="off"
            class={field}
            id="invite-email"
            name="email"
            onInput={(event) => {
              setEmail(event.currentTarget.value);
            }}
            placeholder="editor@example.com"
            type="email"
            value={email()}
          />
          <Button css={{ flexShrink: 0 }} disabled={busy()} size="sm" type="submit">
            <PhUserPlusBold />
            {busy() ? "Inviting…" : "Invite"}
          </Button>
        </div>
        <Show when={problem()}>
          {(message) => (
            <p class={css({ color: "rust", textStyle: "sm" })} role="alert">
              {message()}
            </p>
          )}
        </Show>
      </form>
      <Show when={props.people.length > 0}>
        <ul class={css({ display: "grid", gap: "2.5", listStyle: "none" })}>
          <For each={sorted()}>
            {(person) => (
              <Person
                accept={props.accept}
                block={props.block}
                person={person}
                remove={props.remove}
                unblock={props.unblock}
              />
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}
