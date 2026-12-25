import { createSignal, Match, Show, Switch } from "solid-js";
import type { ParentProps } from "solid-js";
import { css } from "styled-system/css";

import { CardStage } from "../shared/cards";
import { FolderItemState } from "../shared/folders";
import { Account, Intent } from "../shared/snapshot";
import type { Notice, Snapshot } from "../shared/snapshot";
import { JobState } from "../shared/transfers";
import { Button } from "./Button";
import { Card } from "./Card";
import { Folders } from "./Folders";
import { Inbox } from "./Inbox";
import { Jobs } from "./Jobs";
import { Mark } from "./Mark";
import { Send } from "./Send";
import { Speed } from "./Speed";

const notices: Record<Notice, string> = {
  browser: "We couldn't open your browser. Try again.",
  cancelled: "You cancelled the sign-in. Nothing was allowed.",
  expired: "Your sign-in expired. Sign in again, and your transfers continue where they were.",
  listener: "This computer didn't let the app wait for your browser. Try again.",
  refused: "That sign-in took too long or was already used. Try again.",
  timedOut: "Nobody finished the sign-in in the browser. Try again.",
  unreachable: "We couldn't reach Tranzfer. Check your connection and try again.",
};

const heading = css({
  fontSize: "26",
  fontWeight: "semibold",
  letterSpacing: "title",
  lineHeight: "compact",
  overflowWrap: "anywhere",
  textWrap: "balance",
});
const card = css({ bg: "panel", borderRadius: "card", p: "7", shadow: "paperLift" });
const text = css({ color: "mut", mt: "3" });
const note = css({ color: "mut", mb: "4", textStyle: "sm" });
const actions = css({ display: "flex", flexWrap: "wrap", gap: "3", mt: "6" });

const Problem = (props: ParentProps) => (
  <p class={css({ color: "rust", mt: "4", textStyle: "sm" })} role="alert">
    {props.children}
  </p>
);

const SignedIn = (props: {
  account: typeof Account.cases.SignedIn.Type;
  dragging: boolean;
  send: (intent: Intent) => void;
  snapshot: Snapshot;
}) => (
  <>
    <div class={css({ alignItems: "center", display: "flex", gap: "3", mb: "4" })}>
      <div class={css({ flex: "1", minW: "0" })}>
        <h1 class={css({ fontSize: "15", fontWeight: "semibold", truncate: true })}>
          {props.account.name}
        </h1>
        <p
          class={css({
            color: "mut",
            fontFamily: "mono",
            fontSize: "13",
            truncate: true,
            userSelect: "text",
          })}
        >
          {props.account.email}
        </p>
      </div>
      <Button
        look="small"
        onClick={() => {
          props.send(Intent.cases.SignOut.make({}));
        }}
      >
        Sign out
      </Button>
    </div>
    <Show when={props.account.signOutFailed}>
      <Problem>
        We couldn't reach Tranzfer to end this sign-in, so you're still signed in. Try again.
      </Problem>
    </Show>
    <Show when={!props.account.online}>
      <p class={note} role="status">
        We can't reach Tranzfer right now. We'll keep trying.
      </p>
    </Show>
    <Show when={!props.account.saved}>
      <p class={note}>
        This computer has no keychain we can use, so we don't save your sign-in. After you quit the
        app, transfers wait until you sign in again.
      </p>
    </Show>
    <Send draft={props.snapshot.draft} dragging={props.dragging} send={props.send} />
    <Jobs jobs={props.snapshot.jobs} send={props.send} />
    <Card desk={props.snapshot.cards} send={props.send} />
    <Inbox inbox={props.snapshot.inbox} send={props.send} />
    <Folders send={props.send} snapshot={props.snapshot} />
    <Show when={props.snapshot.pace}>
      {(pace) => (
        <Speed
          busy={
            props.snapshot.jobs.some(({ state }) => !JobState.isAnyOf(["Done", "Paused"])(state)) ||
            props.snapshot.folders.some(({ items }) =>
              items.some(({ state }) => FolderItemState.isAnyOf(["Offline", "Settling"])(state)),
            )
          }
          onBattery={props.snapshot.onBattery}
          pace={pace()}
          send={props.send}
        />
      )}
    </Show>
  </>
);

const engineLine = {
  restarting: "The background engine stopped. Restarting it…",
  running: "The background engine is running.",
  starting: "Starting the background engine…",
} satisfies Record<Snapshot["engine"], string>;

export const App = (props: { send: (intent: Intent) => void; snapshot: Snapshot }) => {
  const signedIn = () =>
    Account.guards.SignedIn(props.snapshot.account) ? props.snapshot.account : undefined;
  const signedOut = () =>
    Account.guards.SignedOut(props.snapshot.account) ? props.snapshot.account : undefined;
  // The preload takes the drop itself; this only shows where it lands.
  const [dragging, setDragging] = createSignal(false);
  return (
    <div
      class={css({ display: "flex", flexDir: "column", minH: "screen", p: "6" })}
      onDragLeave={(event) => {
        setDragging(event.relatedTarget !== null);
      }}
      onDragOver={() => {
        setDragging(true);
      }}
      onDrop={() => {
        setDragging(false);
      }}
    >
      <header class={css({ alignItems: "center", display: "flex", gap: "2" })}>
        <Mark />
        <span class={css({ fontSize: "17", fontWeight: "bold", letterSpacing: "snug" })}>
          tranzfer
        </span>
        <Show when={props.snapshot.server}>
          {(host) => (
            <span class={css({ color: "rust", fontFamily: "mono", fontSize: "11", ml: "auto" })}>
              {host()}
            </span>
          )}
        </Show>
      </header>
      <main class={[css({ mt: "6" }), { [card]: signedIn() === undefined }]}>
        <Switch>
          <Match when={signedIn()}>
            {(account) => (
              <SignedIn
                account={account()}
                dragging={dragging()}
                send={props.send}
                snapshot={props.snapshot}
              />
            )}
          </Match>
          <Match when={signedOut()}>
            {(account) => (
              <>
                <h1 class={heading}>Sign in to Tranzfer.</h1>
                <p class={text}>
                  Your browser opens and asks you to allow this app. It never sees your password.
                </p>
                <div class={actions}>
                  <Button
                    disabled={props.snapshot.engine !== "running"}
                    look="fill"
                    onClick={() => {
                      props.send(Intent.cases.SignIn.make({}));
                    }}
                  >
                    Sign in
                  </Button>
                </div>
                <Show when={account().notice}>
                  {(notice) => <Problem>{notices[notice()]}</Problem>}
                </Show>
              </>
            )}
          </Match>
          <Match when={Account.guards.Waiting(props.snapshot.account)}>
            <h1 class={heading}>Finish in your browser.</h1>
            <p class={text}>We opened a page that asks you to allow this app. Come back after.</p>
            <div class={actions}>
              <Button
                look="outline"
                onClick={() => {
                  props.send(Intent.cases.SignIn.make({}));
                }}
              >
                Open the page again
              </Button>
              <Button
                look="outline"
                onClick={() => {
                  props.send(Intent.cases.CancelSignIn.make({}));
                }}
              >
                Cancel
              </Button>
            </div>
          </Match>
          <Match when={Account.guards.Checking(props.snapshot.account)}>
            <h1 class={heading}>Checking your sign-in…</h1>
          </Match>
          <Match when={Account.guards.Unreachable(props.snapshot.account)}>
            <h1 class={heading}>We can't reach Tranzfer.</h1>
            <p class={text}>You have a saved sign-in. We'll check it as soon as we get through.</p>
            <div class={actions}>
              <Button
                look="outline"
                onClick={() => {
                  props.send(Intent.cases.SignOut.make({}));
                }}
              >
                Sign out
              </Button>
            </div>
          </Match>
        </Switch>
      </main>
      {/* A card doesn't wait for a sign-in, so what is under way stays in sight. */}
      <Show
        when={signedIn() === undefined && !CardStage.guards.Choosing(props.snapshot.cards.stage)}
      >
        <Card desk={props.snapshot.cards} send={props.send} />
      </Show>
      <footer class={css({ color: "mut", fontSize: "13", mt: "auto", pt: "6" })}>
        <Show when={props.snapshot.startAtLogin !== null}>
          <label
            class={css({ alignItems: "center", color: "ink", display: "flex", gap: "2", mb: "2" })}
          >
            <input
              checked={props.snapshot.startAtLogin === true}
              class={css({ accentColor: "blue" })}
              onChange={(event) => {
                props.send(
                  Intent.cases.SetStartAtLogin.make({ enabled: event.currentTarget.checked }),
                );
              }}
              type="checkbox"
            />
            Start Tranzfer when I log in to this computer
          </label>
        </Show>
        <p role="status">{engineLine[props.snapshot.engine]}</p>
        <Show
          when={props.snapshot.tray}
          fallback={
            <>
              <p>This desktop has no tray, so closing the window minimizes it.</p>
              <Button
                look="quiet"
                onClick={() => {
                  props.send(Intent.cases.Quit.make({}));
                }}
              >
                Quit Tranzfer
              </Button>
            </>
          }
        >
          <p>Closing the window keeps Tranzfer in the tray. Quit it from there.</p>
        </Show>
      </footer>
    </div>
  );
};
