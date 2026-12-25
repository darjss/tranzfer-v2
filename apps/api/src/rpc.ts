import {
  Api,
  Authenticated,
  AuthenticationUnavailable,
  CurrentPrincipal,
  Unauthorized,
} from "@tranzfer/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { Headers as HttpHeaders } from "effect/http/Headers";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { Asks } from "./asks";
import { Billing } from "./billing";
import { Auth, clientIp } from "./infrastructure/auth";
import { Connections } from "./connections";
import { Deliveries } from "./deliveries";
import { Emails } from "./emails";
import { FileRequests } from "./file-requests";
import { Inbox } from "./inbox";
import { Interest } from "./interest";
import { Plans } from "./plans";
import { SharedLinks } from "./shared-links";
import { Transfers } from "./transfers";

// The signed-in caller, or Unauthorized. A renewed session cookie rides on the response.
const signedIn = (auth: Auth["Service"], headers: HttpHeaders) =>
  auth.session(new Headers(headers)).pipe(
    Effect.tapError(() => Effect.logError("session lookup failed")),
    Effect.mapError(() => new AuthenticationUnavailable()),
    Effect.tap(({ cookies }) =>
      HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.mergeCookies(response, cookies)),
      ),
    ),
    Effect.flatMap(({ principal }) =>
      Option.match(principal, {
        onNone: () => Effect.fail(new Unauthorized()),
        onSome: (user) => Effect.as(Effect.annotateCurrentSpan("user.id", user.id), user),
      }),
    ),
  );

export const AuthenticatedLive = Layer.effect(
  Authenticated,
  Effect.gen(function* makeAuthenticated() {
    const auth = yield* Auth;
    return Authenticated.of((effect, { headers }) =>
      Effect.flatMap(signedIn(auth, headers), (user) =>
        Effect.provideService(effect, CurrentPrincipal, user),
      ),
    );
  }),
);

/** Transport only: read the caller, hand the payload to a service. */
export const ApiHandlers = Api.toLayer(
  Effect.gen(function* makeHandlers() {
    const deliveries = yield* Deliveries;
    const transfers = yield* Transfers;
    const links = yield* SharedLinks;
    const asks = yield* Asks;
    const billing = yield* Billing;
    const userPlans = yield* Plans;
    const emails = yield* Emails;
    const interest = yield* Interest;
    const requests = yield* FileRequests;
    const connections = yield* Connections;
    const inbox = yield* Inbox;
    const auth = yield* Auth;
    const sender = Effect.map(CurrentPrincipal, ({ id }) => id);
    return Api.of({
      AcceptConnection: ({ connectionId }) =>
        Effect.flatMap(sender, (id) => connections.accept(id, connectionId)),
      AskForLink: (input, { headers }) => asks.ask(input, clientIp(headers)),
      BlockConnection: ({ connectionId }) =>
        Effect.flatMap(sender, (id) => connections.block(id, connectionId)),
      CancelDelivery: ({ deliveryId }) =>
        Effect.flatMap(sender, (id) => deliveries.cancel(id, deliveryId)),
      ClearDeliveries: ({ deliveryIds }) =>
        Effect.flatMap(sender, (id) => deliveries.clear(id, deliveryIds)),
      CloseFileRequest: ({ requestId }) =>
        Effect.flatMap(sender, (id) => requests.close(id, requestId)),
      CreateDelivery: (input) => Effect.flatMap(sender, (id) => deliveries.create(id, input)),
      CreateFileRequest: (input) => Effect.flatMap(sender, (id) => requests.create(id, input)),
      CreateRequestUpload: (input, { headers }) => requests.receive(input, clientIp(headers)),
      DismissAsks: ({ deliveryId }) => Effect.flatMap(sender, (id) => asks.dismiss(id, deliveryId)),
      FinalizeRequestTransfer: ({ token, transferId }, { headers }) =>
        requests.finalize(token, clientIp(headers), transferId),
      FinalizeTransfer: ({ transferId }) =>
        Effect.flatMap(sender, (id) => transfers.finalize(id, transferId)),
      GetBilling: () => Effect.flatMap(sender, billing.summary),
      GetMe: () => Effect.service(CurrentPrincipal),
      HideInboxDelivery: ({ deliveryId }) =>
        Effect.flatMap(sender, (id) => inbox.hide(id, deliveryId)),
      InviteConnection: ({ email }) =>
        Effect.flatMap(sender, (id) => connections.invite(id, email)),
      // Without an email the signed-in account's address is used, so a
      // signed-in visitor joins in one click.
      JoinInterest: ({ email, plan }, { headers }) =>
        Effect.gen(function* joinInterest() {
          const who =
            email === undefined
              ? yield* Effect.map(signedIn(auth, headers), (user) => ({
                  email: user.email,
                  userId: user.id,
                }))
              : { email, userId: null };
          return yield* interest.join({ ...who, plan }, clientIp(headers));
        }),
      ListConnections: () => Effect.flatMap(sender, connections.list),
      ListDeliveries: () => Effect.flatMap(sender, deliveries.list),
      ListDeliveryEmails: ({ deliveryId }) =>
        Effect.flatMap(sender, (id) => emails.deliveryEmails(id, deliveryId)),
      ListFileRequests: () => Effect.flatMap(sender, requests.list),
      ListInbox: () => Effect.flatMap(sender, inbox.list),
      ListInboxChanges: ({ deliveryId }) =>
        Effect.flatMap(sender, (id) => inbox.changes(id, deliveryId)),
      ListInboxFiles: ({ deliveryId }) =>
        Effect.flatMap(sender, (id) => inbox.files(id, deliveryId)),
      ListSentFiles: ({ deliveryId }) =>
        Effect.flatMap(sender, (id) => asks.sentFiles(id, deliveryId)),
      ListStored: ({ deliveryId }) =>
        Effect.flatMap(sender, (id) => transfers.stored(id, deliveryId)),
      OpenBillingPortal: () => Effect.flatMap(sender, billing.portal),
      OpenFileRequest: ({ token }, { headers }) => requests.open(token, clientIp(headers)),
      OpenLink: ({ pageLoad, token, unlock }) => links.open(token, unlock, pageLoad),
      RedeemCode: ({ code }) => Effect.flatMap(sender, (id) => userPlans.redeem(id, code)),
      RemoveConnection: ({ connectionId }) =>
        Effect.flatMap(sender, (id) => connections.remove(id, connectionId)),
      ReportDownload: ({ deliveryId, event, path, token, unlock }) =>
        links.report(token, deliveryId, path, event, unlock),
      ReportInboxDownload: ({ event, transferId }) =>
        Effect.flatMap(sender, (id) => inbox.report(id, transferId, event)),
      RequestUploads: ({ deliveryIds, token }, { headers }) =>
        requests.uploads(token, clientIp(headers), deliveryIds),
      SendDeliveryEmail: (input) =>
        Effect.flatMap(Effect.service(CurrentPrincipal), (user) =>
          emails.sendDelivery(user, input),
        ),
      SetLinkPassword: ({ deliveryId, password }) =>
        Effect.flatMap(sender, (id) => deliveries.setPassword(id, deliveryId, password)),
      SignCopy: (copy) => Effect.flatMap(sender, (id) => transfers.signCopy(id, copy)),
      SignInboxDownload: ({ transferId }) =>
        Effect.flatMap(sender, (id) => inbox.sign(id, transferId)),
      SignRequestUpload: ({ key, request, token }, { headers }) =>
        requests.sign(token, clientIp(headers), key, request),
      SignUpload: ({ key, request }) =>
        Effect.flatMap(sender, (id) => transfers.sign(id, key, request)),
      StartCheckout: ({ plan }) =>
        Effect.flatMap(Effect.service(CurrentPrincipal), (user) => billing.checkout(user, plan)),
      UnblockConnection: ({ connectionId }) =>
        Effect.flatMap(sender, (id) => connections.unblock(id, connectionId)),
      UnlockLink: ({ password, token }, { headers }) =>
        links.unlock(token, password, clientIp(headers)),
      UpdateDelivery: ({ deliveryId, note, title }) =>
        Effect.flatMap(sender, (id) => deliveries.update(id, deliveryId, { note, title })),
    });
  }),
);
