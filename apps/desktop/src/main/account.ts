import type { Principal } from "@tranzfer/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import { Account } from "../shared/snapshot";
import type { Notice } from "../shared/snapshot";
import { Engine } from "./engine";
import { clearSession, loadSession, saveSession } from "./session-store";
import { signIn } from "./sign-in";
import type { SignInEnded } from "./sign-in";
import { View } from "./view";

const RETRY_OFFLINE = "30 seconds";

/** Who is signed in. Owns the session; the window only ever sees a name. */
export class AccountHolder extends Context.Service<
  AccountHolder,
  {
    readonly cancelSignIn: Effect.Effect<void>;
    /** Asks Tranzfer soon whether the session still holds. Cheap to repeat. */
    readonly recheck: Effect.Effect<void>;
    readonly signIn: Effect.Effect<void>;
    readonly signOut: Effect.Effect<void>;
  }
>()("tranzfer/desktop/AccountHolder") {
  static readonly layer = (origin: string) =>
    Layer.effect(
      AccountHolder,
      Effect.gen(function* accountHolder() {
        const engine = yield* Engine;
        const view = yield* View;
        const loaded = yield* loadSession;
        const session = yield* Ref.make(loaded);
        const saved = yield* Ref.make(Option.isSome(loaded));
        // A check, a sign-in's last step and a sign-out never overlap.
        const turn = yield* Semaphore.make(1);
        const wake = yield* Queue.sliding<void>(1);
        const signingIn = yield* FiberHandle.make();
        const reopen = yield* Ref.make<Effect.Effect<void, SignInEnded>>(Effect.void);

        const show = (account: Account) => view.update({ account });
        const showSignedOut = (notice: Notice | null) =>
          view.update({
            account: Account.cases.SignedOut.make({ notice }),
            draft: null,
            folderRefusal: null,
            folders: [],
            inbox: null,
            jobs: [],
            people: null,
          });
        const showSignedIn = (principal: Principal, online: boolean) =>
          Effect.flatMap(Ref.get(saved), (inKeychain) =>
            show(
              Account.cases.SignedIn.make({
                email: principal.email,
                name: principal.name,
                online,
                saved: inKeychain,
                signOutFailed: false,
              }),
            ),
          );
        const drop = Effect.andThen(Ref.set(session, Option.none()), clearSession);

        const check = Effect.gen(function* check() {
          const held = yield* Ref.get(session);
          if (Option.isNone(held)) {
            return;
          }
          yield* engine
            .call((client) => client.Restore({ session: held.value }))
            .pipe(
              Effect.flatMap(({ online, principal }) => showSignedIn(principal, online)),
              Effect.catchTags({
                RpcClientError: () => show(Account.cases.Unreachable.make({})),
                Unauthorized: () => Effect.andThen(drop, showSignedOut("expired")),
                Unreachable: () => show(Account.cases.Unreachable.make({})),
              }),
              // `call` waits for the next engine, so this never spins.
              Effect.retry({ while: Predicate.isTagged("EngineDown") }),
              Effect.orDie,
            );
        }).pipe(turn.withPermits(1));

        if (Option.isNone(loaded)) {
          yield* showSignedOut(null);
        }
        yield* Effect.gen(function* watch() {
          yield* check;
          const { account } = yield* view.get;
          const settled =
            Account.guards.SignedOut(account) ||
            Account.guards.Waiting(account) ||
            (Account.guards.SignedIn(account) && account.online);
          yield* settled ? Queue.take(wake) : Effect.timeoutOption(Queue.take(wake), RETRY_OFFLINE);
        }).pipe(Effect.forever, Effect.forkScoped);

        const startSignIn = signIn({
          exchange: (input) =>
            Effect.gen(function* exchange() {
              yield* show(Account.cases.Checking.make({}));
              const granted = yield* engine.call((client) => client.Exchange(input));
              yield* Ref.set(session, Option.some(granted.session));
              yield* Ref.set(saved, yield* saveSession(granted.session));
              yield* showSignedIn(granted.principal, true);
            }).pipe(turn.withPermits(1)),
          opened: (again) =>
            Effect.andThen(Ref.set(reopen, again), show(Account.cases.Waiting.make({}))),
          origin,
        }).pipe(
          Effect.catchTags({
            EngineDown: () => showSignedOut("unreachable"),
            RpcClientError: () => showSignedOut("unreachable"),
            SignInEnded: ({ notice }) => showSignedOut(notice),
            SignInRefused: () => showSignedOut("refused"),
            Unreachable: () => showSignedOut("unreachable"),
          }),
        );

        return AccountHolder.of({
          cancelSignIn: Effect.gen(function* cancelSignIn() {
            if (Account.guards.Waiting((yield* view.get).account)) {
              yield* FiberHandle.clear(signingIn);
              yield* showSignedOut(null);
            }
          }),
          recheck: Effect.asVoid(Queue.offer(wake, undefined)),
          signIn: Effect.gen(function* beginSignIn() {
            const { account } = yield* view.get;
            if (Account.guards.SignedOut(account)) {
              yield* FiberHandle.run(signingIn, startSignIn, { onlyIfMissing: true });
            } else if (Account.guards.Waiting(account)) {
              // The page got lost: open the same one again.
              yield* Effect.flatten(Ref.get(reopen)).pipe(
                Effect.catchTag("SignInEnded", ({ notice }) =>
                  Effect.andThen(FiberHandle.clear(signingIn), showSignedOut(notice)),
                ),
              );
            }
          }),
          signOut: Effect.gen(function* signOut() {
            const held = yield* Ref.get(session);
            const { account } = yield* view.get;
            if (Option.isNone(held)) {
              return;
            }
            yield* engine
              .call((client) => client.SignOut({ session: held.value }))
              .pipe(
                Effect.andThen(drop),
                Effect.andThen(showSignedOut(null)),
                // Still signed in on the server, so still signed in here.
                Effect.catch(() =>
                  Account.guards.SignedIn(account)
                    ? show({ ...account, signOutFailed: true })
                    : Effect.void,
                ),
              );
          }).pipe(turn.withPermits(1)),
        });
      }),
    );
}
