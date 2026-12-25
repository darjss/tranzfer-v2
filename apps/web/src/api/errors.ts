import {
  AccessCodeRefused,
  AuthenticationUnavailable,
  BillingUnavailable,
  DeliveryConflict,
  DeliveryNotFound,
  DeliveryNotRevivable,
  DeliveryNotShareable,
  DeliveryRefused,
  InvalidUpload,
  InviteNotFound,
  InviteRefused,
  LinkExpired,
  LinkLocked,
  LinkNotExpired,
  LinkNotFound,
  LinkNotReady,
  NotUploaded,
  OverPlanLimit,
  PaidPlanId,
  plans,
  RateLimited,
  rateLimits,
  RecipientNotConnected,
  RequestFull,
  RequestNotFound,
  RetentionNotInPlan,
  StorageUnavailable,
  Unauthorized,
  UploadClosed,
  WrongPassword,
} from "@tranzfer/contracts";
import type { Api, RateLimitName } from "@tranzfer/contracts";
import { UploadFailed } from "@tranzfer/upload-core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import type * as Rpc from "effect/rpc/Rpc";
import { RpcClientError } from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import { bytes } from "../dashboard/format";
import { paidPlansOpen, supportEmail } from "../ui/support";

/** Every error an Api call can fail with, middleware and transport included. */
export type ApiError = Rpc.Error<RpcGroup.Rpcs<typeof Api>> | RpcClientError;

const ApiErrors = Schema.Union([
  AccessCodeRefused,
  AuthenticationUnavailable,
  BillingUnavailable,
  DeliveryConflict,
  DeliveryNotFound,
  DeliveryNotRevivable,
  DeliveryNotShareable,
  DeliveryRefused,
  InvalidUpload,
  InviteNotFound,
  InviteRefused,
  LinkExpired,
  LinkLocked,
  LinkNotExpired,
  LinkNotFound,
  LinkNotReady,
  NotUploaded,
  OverPlanLimit,
  RateLimited,
  RecipientNotConnected,
  RequestFull,
  RequestNotFound,
  RetentionNotInPlan,
  RpcClientError,
  StorageUnavailable,
  Unauthorized,
  UploadClosed,
  WrongPassword,
]);

// Typed against ApiError, so a new contract error that is missing here fails
// the build at the Match below instead of silently reading as "unknown".
const isApiError: (value: unknown) => value is ApiError = Schema.is(ApiErrors);

// The cheapest paid plan above the current one that fits, if any does.
const planThatFits = (error: OverPlanLimit) =>
  PaidPlanId.literals.find(
    (plan) =>
      plans[plan].activeBytes > error.limitBytes &&
      plans[plan].activeBytes >= error.usedBytes + error.requestedBytes,
  );

const tooMany = {
  asksPerIp: "Too many requests from your network.",
  asksPerLink: "Too many people are asking for this delivery at once.",
  authRequests: "Too many sign-in attempts from your network.",
  codeRedemptions: "Too many code attempts.",
  deliveriesPerDay: "Too many new deliveries in a day.",
  deliveriesPerHour: "Too many new deliveries in an hour.",
  emailRequests: "Too many emails sent at once.",
  emailsAccountPerDay: "Tranzfer has reached its email limit for today.",
  emailsPerDay: `You've reached the limit of ${rateLimits.emailsPerDay.limit} emails a day.`,
  inboxSigning: "Too many downloads started at once.",
  interestSignups: "Too many sign-ups from your network.",
  invitesPerDay: `You've reached the limit of ${rateLimits.invitesPerDay.limit} invites a day.`,
  newAccounts: "Too many new accounts from your network today.",
  passwordAttemptsPerIp: "Too many password attempts from your network.",
  passwordAttemptsPerLink: "Too many password attempts on this delivery.",
  portalCallsPerIp: "Too many requests from your network.",
  portalCallsPerRequest: "This link is getting too many requests at once.",
  portalUploadsPerIp: "Too many uploads started from your network.",
  uploadSigning: "Too many upload requests at once.",
} satisfies Record<RateLimitName, string>;

const count = (value: number, unit: string) => `${value} ${unit}${value === 1 ? "" : "s"}`;

// Rounded up, so the wait it names is never too short.
const wait = (seconds: number) => {
  if (seconds < 60) {
    return count(seconds, "second");
  }
  if (seconds < 60 * 60) {
    return count(Math.ceil(seconds / 60), "minute");
  }
  return count(Math.ceil(seconds / (60 * 60)), "hour");
};

const number = (value: number) => value.toLocaleString("en-US");

// A long name stays recognizable without filling the card.
const quoted = (text: string) => {
  const letters = text.match(/./gsu) ?? [];
  return `"${letters.length > 80 ? `${letters.slice(0, 80).join("")}…` : text}"`;
};

const refusal = Match.type<DeliveryRefused["reason"]>().pipe(
  Match.tagsExhaustive({
    DuplicatePath: ({ path }) =>
      `Two files are called ${quoted(path)} once capitals are ignored, so they would collide on the recipient's computer. Rename one.`,
    NameTooLong: ({ bytes: size, max, name }) => {
      const characters = (name.match(/./gsu) ?? []).length;
      return characters === size
        ? `${quoted(name)} is ${number(characters)} characters long. Names can be up to ${number(max)}. Shorten it and try again.`
        : `${quoted(name)} is ${number(characters)} characters and ${number(size)} bytes long. Names can be up to ${number(max)} bytes, which is fewer characters outside plain English letters. Shorten it and try again.`;
    },
    PathTooLong: ({ bytes: size, max, path }) =>
      `${quoted(path)} is ${number(size)} bytes long with its folders. A path can be up to ${number(max)}. Shorten the folder names or move the files up a level.`,
    PathUnsafe: ({ path }) =>
      `${quoted(path)} isn't a path we can carry safely. Names can't contain backslashes, control characters or text-direction marks, or be empty, "." or "..".`,
    TooManyFiles: ({ count: total, max }) =>
      `That's ${number(total)} files. A delivery holds up to ${number(max)}. Send them in two deliveries or zip a folder.`,
  }),
);

const words = Match.type<ApiError | UploadFailed>().pipe(
  Match.tagsExhaustive({
    AccessCodeRefused: (error) =>
      Match.value(error.reason).pipe(
        Match.when("unknown", () => "We don't know that code. Check the spelling and try again."),
        Match.when("expired", () => "That code has expired."),
        Match.when("usedUp", () => "That code has run out of uses."),
        Match.when("alreadyRedeemed", () => "You've already used that code."),
        Match.exhaustive,
      ),
    AuthenticationUnavailable: () => "We couldn't check your sign-in. Try again in a moment.",
    // `provider` covers Polar refusing the request and Polar not answering.
    // Neither charges anything.
    BillingUnavailable: (error) =>
      error.reason === "notOpen"
        ? "Paid plans aren't open yet, so nothing changed and nothing was charged."
        : `Our payment provider turned this down or didn't answer, so nothing changed and nothing was charged. Try again later, or write to ${supportEmail}.`,
    DeliveryConflict: () => "That delivery already exists. Refresh to see it.",
    DeliveryNotFound: () => "We can't find that delivery anymore.",
    DeliveryNotRevivable: () =>
      "This delivery can't be replaced now. A newer version of it already exists, or it was cancelled. Refresh to see it.",
    DeliveryNotShareable: () =>
      "This delivery isn't ready or its link has ended, so there's nothing to email.",
    DeliveryRefused: (error) => refusal(error.reason),
    InvalidUpload: () => "This file doesn't match what the delivery expects. Send it again.",
    InviteNotFound: () => "This invite isn't open anymore. They may have withdrawn it.",
    InviteRefused: (error) =>
      error.reason === "self"
        ? "That's your own address. Invite someone else."
        : `Your own email address isn't verified, so you can't invite people yet. Write to ${supportEmail}.`,
    LinkExpired: () => "This link has expired.",
    LinkLocked: () => "This delivery has a password. Ask the sender for it.",
    LinkNotExpired: () => "This link is coming back. Reload the page to see it.",
    LinkNotFound: () => "This link doesn't work. It may have been cancelled.",
    LinkNotReady: () => "Still uploading. The link starts working once every file is finished.",
    NotUploaded: () => "Still finishing up on our end. Retry in a moment.",
    OverPlanLimit: (error) => {
      const facts = `This delivery is ${bytes(error.requestedBytes)} and ${bytes(error.usedBytes)} of your ${bytes(error.limitBytes)} on ${plans[error.plan].name} is in use.`;
      // Until paid plans open there is nothing bigger to move to.
      const fit = paidPlansOpen ? planThatFits(error) : undefined;
      return fit === undefined
        ? `${facts} Cancel a delivery to free space, or send this one in smaller parts.`
        : `${facts} ${plans[fit].name} holds ${bytes(plans[fit].activeBytes)}. Upgrade, or cancel a delivery to free space.`;
    },
    RateLimited: (error) =>
      `${tooMany[error.limit]} Try again in ${wait(error.retryAfterSeconds)}.`,
    RecipientNotConnected: () =>
      "You're not connected to everyone you picked anymore. Check who is still selected and send it again.",
    RequestFull: () =>
      "There isn't room for these files in this request right now. Try fewer or smaller files, or ask the person who sent you the link.",
    RequestNotFound: () =>
      "This link doesn't work. It may have expired or been closed. Ask the person who sent it for a new one.",
    RetentionNotInPlan: (error) =>
      `${plans[error.plan].name} links last up to ${error.maxRetentionDays} days. Choose a shorter time${paidPlansOpen ? ", or upgrade" : ""}.`,
    RpcClientError: () => "We couldn't reach Tranzfer. Check your connection and try again.",
    StorageUnavailable: () => "Storage didn't answer. Try again in a moment.",
    Unauthorized: () => "Your sign-in expired. Sign in again to continue.",
    UploadClosed: () => "This delivery was cancelled or has already finished.",
    UploadFailed: (error) =>
      Match.value(error.reason).pipe(
        Match.when("gone", () => "Storage lost this upload's earlier parts. Send the file again."),
        Match.when("denied", () => "Storage refused this upload. Retry it."),
        Match.when(
          "network",
          () => "We lost the connection to storage. Check your connection and retry.",
        ),
        Match.when("unknown", () => "This upload stopped. Retry it."),
        Match.exhaustive,
      ),
    WrongPassword: () => "That password isn't right.",
  }),
);

// A trace id is 32 hex characters; a span id is 16.
const hex = (characters: number) => crypto.randomUUID().replaceAll("-", "").slice(0, characters);

/** Makes the id a failure's trace will carry, so the screen can show its reference first. */
export const newTraceId = () => hex(32);

/** What a person quotes to support: the first 8 characters of the trace id. */
export const supportRef = (traceId: string) => traceId.slice(0, 8);

// The trace id each caught error was given, so a message that is read again
// keeps its reference and the failure is reported once.
const traces = new WeakMap<object, string>();
let reportUnexpected: ((cause: unknown, traceId: string) => void) | undefined;

/** The app's runtime registers here to report failures that read as "Something went wrong". */
export const onUnexpectedFailure = (report: typeof reportUnexpected) => {
  reportUnexpected = report;
};

/** The trace id this error's report carries. A value that is not an object gets a new one each time. */
export const traceIdOf = (cause: unknown) => {
  if (!Predicate.isObject(cause)) {
    return newTraceId();
  }
  const known = traces.get(cause);
  if (known !== undefined) {
    return known;
  }
  const traceId = newTraceId();
  traces.set(cause, traceId);
  return traceId;
};

const squashed = (cause: unknown) => (Cause.isCause(cause) ? Cause.squash(cause) : cause);

/**
 * The one place failures become words. Takes whatever a boundary caught (an
 * error, a Cause or an Uppy transport failure); anything that is not a known
 * Api error reads as a generic, retryable problem with a support reference.
 */
export const appError = (cause: unknown) => {
  const error = squashed(cause);
  if (isApiError(error) || error instanceof UploadFailed) {
    return { message: words(error), tag: error._tag };
  }
  // Only an object can be remembered, so only an object gets a reference.
  if (!Predicate.isObject(error)) {
    return { message: "Something went wrong. Try again.", tag: "Unknown" as const };
  }
  const fresh = !traces.has(error);
  const traceId = traceIdOf(error);
  if (fresh) {
    reportUnexpected?.(error, traceId);
  }
  return {
    message: `Something went wrong. Try again. Ref ${supportRef(traceId)}`,
    tag: "Unknown" as const,
  };
};

// Origins and query strings go, so a stack or message never carries a URL, a
// sign-in code or a link token into a trace (AGENTS.md: no URLs in spans).
const withoutUrls = (text: string) =>
  text.replaceAll(/https?:\/\/[^/\s)]+/gu, "").replaceAll(/\?[^\s):]*/gu, "");

/**
 * The one trace for a failure an error boundary caught. The fallback shows
 * words only, so this is where the real error goes: its type, message and
 * stack with URLs removed, and the owner path of what threw.
 */
export const reportFailure = (
  cause: unknown,
  ownerPath: readonly string[] = [],
  traceId = newTraceId(),
) => {
  const thrown = Predicate.isError(cause) ? cause : undefined;
  const caught = squashed(cause);
  return Effect.logError("error boundary caught a failure").pipe(
    Effect.withSpan("Web.errorBoundary", {
      attributes: {
        "error.message": withoutUrls(thrown?.message ?? String(cause)),
        "error.stack": withoutUrls(thrown?.stack ?? ""),
        "error.tag": isApiError(caught) ? caught._tag : "Unknown",
        "error.type": thrown?.name ?? "NotAnError",
        "owner.path": ownerPath.join(" > "),
      },
      // The screen already shows the first 8 characters of this id.
      parent: Tracer.externalSpan({ sampled: true, spanId: hex(16), traceId }),
    }),
  );
};
