import { DesktopCode, RateLimited } from "@tranzfer/contracts";
import type { DesktopSignIn } from "@tranzfer/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createMemo, createSignal, Errored, Loading, onSettled, Show } from "solid-js";
import type { ParentProps } from "solid-js";
import { css } from "styled-system/css";

import { authClient } from "../api/auth-client";
import { ApiClient } from "../api/client";
import { appError } from "../api/errors";
import { runEffect } from "../api/solid-effect";
import { Avatar } from "../dashboard/parts";
import { Button } from "../ui/Button";
import { paperTitle } from "../ui/Paper";
import { desktopRequest, withDesktopRequest } from "./request";

const body = css({ color: "mut", mt: "4" });
const alert = css({ color: "rust", mt: "4", textStyle: "sm" });

// The app's listener sends the browser back here with how the sign-in ended.
const Result = Schema.Literals(["cancelled", "failed", "signed-in"]);
const outcomes = {
  cancelled: {
    text: "The app stays signed out. You can close this tab.",
    title: "Nothing was allowed.",
  },
  failed: {
    text: "Go back to the Tranzfer app and sign in again from there.",
    title: "The app couldn't sign in.",
  },
  "signed-in": {
    text: "You can close this tab and go back to the Tranzfer app.",
    title: "The app is signed in.",
  },
};

const Note = (props: ParentProps<{ title: string }>) => (
  <>
    <h1 class={paperTitle}>{props.title}</h1>
    <p class={body}>{props.children}</p>
  </>
);

const SignInFirst = () => {
  onSettled(() => {
    location.replace(withDesktopRequest("/sign-in"));
  });
  return <p class={css({ color: "mut" })}>Taking you to sign in…</p>;
};

const Confirm = (props: { request: DesktopSignIn }) => {
  const me = createMemo(() => runEffect(ApiClient.use((api) => api.GetMe())));
  const [pending, setPending] = createSignal(false);
  const [failure, setFailure] = createSignal<string>();

  // Always this computer: the address only picks the port. The code goes from
  // the response into this one navigation and is never kept or shown.
  const answer = (params: { code: string } | { error: "cancelled" }) => {
    const query = new URLSearchParams({ ...params, state: props.request.state });
    location.assign(`http://127.0.0.1:${props.request.port}/callback?${query.toString()}`);
  };

  const allow = async () => {
    setPending(true);
    setFailure(undefined);
    try {
      const response = await fetch("/api/auth/desktop/authorize", {
        body: JSON.stringify({ challenge: props.request.challenge, userId: me().id }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (response.ok) {
        answer(Schema.decodeUnknownSync(DesktopCode)(await response.json()));
        return;
      }
      if (response.status === 401) {
        location.replace(withDesktopRequest("/sign-in"));
        return;
      }
      if (response.status === 409) {
        // Another tab changed accounts. Show the new one and ask again.
        location.reload();
        return;
      }
      setFailure(
        Option.match(Schema.decodeUnknownOption(RateLimited)(await response.json()), {
          onNone: () => "We couldn't sign the app in. Try again.",
          onSome: (limited) => appError(limited).message,
        }),
      );
    } catch {
      setFailure("We couldn't reach Tranzfer. Check your connection and try again.");
    }
    setPending(false);
  };

  const switchAccount = async () => {
    const { error } = await authClient.signOut();
    if (error) {
      setFailure("We couldn't sign you out of this browser. Try again.");
      return;
    }
    location.replace(withDesktopRequest("/sign-in"));
  };

  return (
    <>
      <h1 class={paperTitle}>Sign in the Tranzfer app on this computer?</h1>
      <div class={css({ alignItems: "center", display: "flex", gap: "3", mt: "6" })}>
        <Avatar image={me().image} name={me().name} />
        <div class={css({ lineHeight: "tight", minW: "0" })}>
          <p class={css({ fontWeight: "semibold", overflowWrap: "anywhere" })}>{me().name}</p>
          <p class={css({ color: "mut", overflowWrap: "anywhere", textStyle: "sm" })}>
            {me().email}
          </p>
        </div>
      </div>
      <p class={body}>
        The app gets the same access to this account as this browser, until you sign out in the app.
      </p>
      <p class={css({ fontWeight: "medium", mt: "3" })}>
        Allow it only if you just clicked Sign in in the Tranzfer app.
      </p>
      <div class={css({ display: "flex", flexWrap: "wrap", gap: "3", mt: "6" })}>
        <Button
          disabled={pending()}
          onClick={() => {
            void allow();
          }}
        >
          {pending() ? "Signing the app in…" : "Allow"}
        </Button>
        <Button
          disabled={pending()}
          onClick={() => {
            answer({ error: "cancelled" });
          }}
          variant="outline"
        >
          Cancel
        </Button>
      </div>
      <Show when={failure()}>
        {(message) => (
          <p class={alert} role="alert">
            {message()}
          </p>
        )}
      </Show>
      <button
        class={css({
          _hover: { color: "ink" },
          color: "mut",
          mt: "6",
          textDecoration: "underline",
          textStyle: "sm",
        })}
        onClick={() => {
          void switchAccount();
        }}
        type="button"
      >
        Use another account
      </button>
    </>
  );
};

const Ask = () => (
  <Show
    when={Option.getOrUndefined(desktopRequest())}
    fallback={
      <Note title="Start from the app.">
        Open the Tranzfer app and choose Sign in. It brings you back here.
      </Note>
    }
  >
    {(request) => (
      <Loading fallback={<p class={css({ color: "mut" })}>Checking your account…</p>}>
        <Errored
          fallback={(error, retry) => (
            <Show when={appError(error()).tag !== "Unauthorized"} fallback={<SignInFirst />}>
              <p class={alert} role="alert">
                {appError(error()).message}
              </p>
              <Button
                css={{ mt: "4" }}
                onClick={() => {
                  retry();
                }}
                size="sm"
              >
                Try again
              </Button>
            </Show>
          )}
        >
          <Confirm request={request()} />
        </Errored>
      </Loading>
    )}
  </Show>
);

export const Connect = () => {
  const result = Schema.decodeUnknownOption(Result)(
    new URLSearchParams(location.search).get("result"),
  );
  const outcome = Option.getOrUndefined(Option.map(result, (key) => outcomes[key]));
  return (
    <Show when={outcome} fallback={<Ask />}>
      {(ended) => <Note title={ended().title}>{ended().text}</Note>}
    </Show>
  );
};
