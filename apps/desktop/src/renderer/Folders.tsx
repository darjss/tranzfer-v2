import { createSignal, For, Show } from "solid-js";
import { css } from "styled-system/css";

import { FolderItemState, FolderState } from "../shared/folders";
import type { Folder, FolderAction, FolderChoice, FolderItem } from "../shared/folders";
import { Intent } from "../shared/snapshot";
import type { Snapshot } from "../shared/snapshot";
import type { Person } from "../shared/transfers";
import { Button } from "./Button";
import { folderItemWords, folderRefusalWords, folderWords, removeFolderWords } from "./words";

type Send = (intent: Intent) => void;

const card = css({
  bg: "panel",
  borderRadius: "2xl",
  px: "4",
  py: "3.5",
  shadow: "paperRow",
});
const list = css({ display: "grid", gap: "2.5", listStyle: "none", mt: "3" });
const name = css({ fontSize: "15", fontWeight: "semibold", truncate: true });
const quiet = css({ color: "mut", fontSize: "13" });
const buttons = css({ display: "flex", flexWrap: "wrap", gap: "2", mt: "3" });
const heading = css({ fontSize: "15", fontWeight: "semibold", mt: "5" });

const Item = (props: { choose: (choice: FolderChoice) => void; item: FolderItem }) => {
  const open = () => FolderItemState.isAnyOf(["Changed", "Offered"])(props.item.state);
  return (
    <li class={css({ alignItems: "center", display: "flex", gap: "2" })}>
      <div class={css({ flex: "1", minW: "0" })}>
        <p class={css({ fontSize: "13", truncate: true })} title={props.item.name}>
          {props.item.name}
        </p>
        <p class={css({ color: "mut", fontSize: "13", overflowWrap: "anywhere" })}>
          {folderItemWords(props.item.state)}
        </p>
      </div>
      <Show when={open()}>
        <Button
          aria-label={`Send ${props.item.name}`}
          look="small"
          onClick={() => {
            props.choose("send");
          }}
        >
          {FolderItemState.guards.Changed(props.item.state) ? "Send again" : "Send"}
        </Button>
        <Button
          aria-label={`Don't send ${props.item.name}`}
          look="small"
          onClick={() => {
            props.choose("leave");
          }}
        >
          Don't send
        </Button>
      </Show>
    </li>
  );
};

const Card = (props: { folder: Folder; send: Send }) => {
  const [confirming, setConfirming] = createSignal(false);
  const act = (action: FolderAction) => {
    props.send(Intent.cases.ActOnFolder.make({ action, key: props.folder.key }));
  };
  const choose = (items: readonly number[], choice: FolderChoice) => {
    props.send(Intent.cases.ChooseItem.make({ choice, folder: props.folder.key, items }));
  };
  const stopped = () => FolderState.isAnyOf(["Disconnected", "Paused"])(props.folder.state);
  const trouble = () => FolderState.isAnyOf(["Disconnected", "Missing"])(props.folder.state);
  const offered = () =>
    props.folder.items.flatMap(({ key, state }) =>
      FolderItemState.isAnyOf(["Changed", "Offered"])(state) ? [key] : [],
    );
  return (
    <li class={card}>
      <h4 class={name} title={props.folder.name}>
        {props.folder.name}
      </h4>
      <p class={css({ color: "mut", fontSize: "13", truncate: true })}>
        {props.folder.kind === "send" ? "to" : "from"} {props.folder.person}
      </p>
      <p
        class={css({
          "&[data-trouble=true]": { color: "rust" },
          color: "mut",
          fontSize: "13",
          mt: "2",
          overflowWrap: "anywhere",
        })}
        data-trouble={trouble() ? "true" : "false"}
        role="status"
      >
        {folderWords(props.folder)}
      </p>
      <Show when={props.folder.items.length > 0}>
        <ul
          class={css({
            display: "grid",
            gap: "2",
            listStyle: "none",
            maxH: "72",
            mt: "3",
            overflowY: "auto",
          })}
        >
          <For each={props.folder.items} keyed={(item) => item.key}>
            {(item) => (
              <Item
                choose={(choice) => {
                  choose([item().key], choice);
                }}
                item={item()}
              />
            )}
          </For>
        </ul>
      </Show>
      <Show when={props.folder.more > 0}>
        <p class={css({ color: "mut", fontSize: "13", mt: "2" })}>and {props.folder.more} more</p>
      </Show>
      <Show
        when={!confirming()}
        fallback={
          <div class={css({ mt: "3" })}>
            <p class={css({ textStyle: "sm" })}>{removeFolderWords(props.folder)}</p>
            <div class={css({ display: "flex", gap: "2", mt: "2" })}>
              <Button
                look="small"
                onClick={() => {
                  act("remove");
                }}
              >
                Stop using it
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
        <div class={buttons}>
          <Show when={offered().length > 1}>
            <Button
              look="small"
              onClick={() => {
                choose(offered(), "send");
              }}
            >
              Send all of these
            </Button>
            <Button
              look="small"
              onClick={() => {
                choose(offered(), "leave");
              }}
            >
              Send none
            </Button>
          </Show>
          <Button
            aria-label={`${stopped() ? "Resume" : "Pause"} the folder ${props.folder.name}`}
            look="small"
            onClick={() => {
              act(stopped() ? "resume" : "pause");
            }}
          >
            {stopped() ? "Resume" : "Pause"}
          </Button>
          <Show when={props.folder.kind === "land"}>
            <Button
              aria-label={`Change the folder for ${props.folder.person}`}
              look="small"
              onClick={() => {
                props.send(
                  Intent.cases.AddFolder.make({
                    connection: props.folder.connection,
                    kind: "land",
                  }),
                );
              }}
            >
              Change folder
            </Button>
          </Show>
          <Button
            aria-label={`Remove the folder ${props.folder.name}`}
            look="small"
            onClick={() => {
              setConfirming(true);
            }}
          >
            {props.folder.kind === "land" ? "Ask me each time" : "Remove"}
          </Button>
        </div>
      </Show>
    </li>
  );
};

const NewSendFolder = (props: { people: readonly Person[]; send: Send }) => {
  const [chosen, setChosen] = createSignal<string>();
  const person = () => props.people.find(({ id }) => id === chosen()) ?? props.people[0];
  return (
    <div
      class={css({ alignItems: "center", display: "flex", flexWrap: "wrap", gap: "2", mt: "3" })}
    >
      <label class={css({ alignItems: "center", display: "flex", gap: "2", textStyle: "sm" })}>
        Send to
        <select
          class={css({
            bg: "panel",
            borderRadius: "lg",
            maxW: "48",
            px: "2",
            py: "1",
            shadow: "ring",
          })}
          onChange={(event) => {
            setChosen(event.currentTarget.value);
          }}
        >
          <For each={props.people} keyed={(option) => option.id}>
            {(option) => (
              <option selected={option().id === person()?.id} value={option().id}>
                {option().name}
              </option>
            )}
          </For>
        </select>
      </label>
      <Button
        look="small"
        onClick={() => {
          const to = person();
          if (to !== undefined) {
            props.send(Intent.cases.AddFolder.make({ connection: to.id, kind: "send" }));
          }
        }}
      >
        Choose a folder
      </Button>
    </div>
  );
};

/** Folders that send what is put in them, and where each person's deliveries land. */
export const Folders = (props: { send: Send; snapshot: Snapshot }) => {
  const of = (kind: Folder["kind"]) =>
    props.snapshot.folders.filter((folder) => folder.kind === kind);
  const people = () => props.snapshot.people ?? [];
  const asking = () =>
    people().filter(({ id }) => !of("land").some(({ connection }) => connection === id));
  return (
    <section aria-labelledby="folders-title" class={css({ mt: "6" })}>
      <h2 class={css({ fontSize: "17", fontWeight: "semibold" })} id="folders-title">
        Folders
      </h2>
      <Show when={props.snapshot.folderRefusal}>
        {(reason) => (
          <p class={css({ color: "rust", mt: "2", textStyle: "sm" })} role="alert">
            {folderRefusalWords[reason()]}
          </p>
        )}
      </Show>
      <Show
        when={people().length > 0 || props.snapshot.folders.length > 0}
        fallback={
          <p class={css({ color: "mut", mt: "1", textStyle: "sm" })}>
            {props.snapshot.people === null
              ? "Looking for your people…"
              : "Once you're connected to someone on tranzfer.app, a folder can send to them by itself, and what they send can land in one."}
          </p>
        }
      >
        <h3 class={heading}>Send from a folder</h3>
        <p class={quiet}>
          Put something in it, and it goes to that person once it stops changing. Your files stay
          where they are.
        </p>
        <Show when={of("send").length > 0}>
          <ul class={list}>
            <For each={of("send")} keyed={(folder) => folder.key}>
              {(folder) => <Card folder={folder()} send={props.send} />}
            </For>
          </ul>
        </Show>
        <Show when={people().length > 0}>
          <NewSendFolder people={people()} send={props.send} />
        </Show>
        <h3 class={heading}>Where deliveries land</h3>
        <p class={quiet}>What is in your inbox when you choose a folder stays there.</p>
        <ul class={list}>
          <For each={of("land")} keyed={(folder) => folder.key}>
            {(folder) => <Card folder={folder()} send={props.send} />}
          </For>
          <For each={asking()} keyed={(person) => person.id}>
            {(person) => (
              <li class={[card, css({ alignItems: "center", display: "flex", gap: "3" })]}>
                <div class={css({ flex: "1", minW: "0" })}>
                  <h4 class={name} title={person().name}>
                    {person().name}
                  </h4>
                  <p class={quiet}>Ask me each time. Nothing downloads by itself.</p>
                </div>
                <Button
                  aria-label={`Choose a folder for ${person().name}`}
                  look="small"
                  onClick={() => {
                    props.send(
                      Intent.cases.AddFolder.make({ connection: person().id, kind: "land" }),
                    );
                  }}
                >
                  Choose a folder
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
};
