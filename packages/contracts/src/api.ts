import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { Authenticated, AuthenticationUnavailable, Principal, Unauthorized } from "./auth";
import {
  AccessCodeInput,
  AccessCodeRefused,
  BillingSummary,
  BillingUnavailable,
  OverPlanLimit,
  PaidPlanId,
  PlanGrant,
  RateLimited,
  RetentionNotInPlan,
} from "./billing";
import {
  Connection,
  ConnectionId,
  InviteNotFound,
  InviteRefused,
  RecipientNotConnected,
} from "./connection";
import {
  Delivery,
  DeliveryConflict,
  DeliveryId,
  DeliveryNote,
  DeliveryNotFound,
  DeliveryNotRevivable,
  DeliveryRefused,
  DeliveryTitle,
  NewDelivery,
  SentFile,
  TransferId,
  VersionChanges,
} from "./delivery";
import { DeliveryEmail, DeliveryNotShareable, SendDeliveryEmailPayload } from "./email";
import { InboxDelivery, InboxFile } from "./inbox";
import { EmailAddress, InterestJoined, JoinInterestPayload } from "./interest";
import {
  DownloadEvent,
  LinkAccess,
  LinkAsk,
  LinkAsked,
  LinkExpired,
  LinkLocked,
  LinkNotExpired,
  LinkNotFound,
  LinkNotReady,
  LinkPassword,
  LinkToken,
  passwordLength,
  SharedDelivery,
  Unlocked,
  WrongPassword,
} from "./link";
import {
  FileRequest,
  NewFileRequest,
  NewRequestUpload,
  OpenedRequest,
  RequestFull,
  RequestId,
  RequestNotFound,
  RequestTransferPayload,
  RequestUpload,
  RequestUploadsPayload,
} from "./request";
import {
  InvalidUpload,
  NotUploaded,
  SignCopyPayload,
  SignedUrl,
  SignRequestUploadPayload,
  SignUploadPayload,
  StorageUnavailable,
  StoredFile,
  UploadClosed,
} from "./upload";

// Error lists the owner's calls share with the token-bound uploader's.
const createErrors = [DeliveryConflict, DeliveryRefused, RateLimited] as const;
const transferErrors = [DeliveryNotFound, InvalidUpload, UploadClosed] as const;
const finalizeErrors = [...transferErrors, NotUploaded, StorageUnavailable] as const;
const requestErrors = [RateLimited, RequestNotFound] as const;

export class Api extends RpcGroup.make(
  Rpc.make("GetMe", { error: Unauthorized, success: Principal }).middleware(Authenticated),
  Rpc.make("CreateDelivery", {
    error: Schema.Union([
      ...createErrors,
      DeliveryNotRevivable,
      OverPlanLimit,
      RecipientNotConnected,
      RetentionNotInPlan,
    ]),
    payload: NewDelivery,
    success: Delivery,
  }).middleware(Authenticated),
  Rpc.make("ListDeliveries", { success: Schema.Array(Delivery) }).middleware(Authenticated),
  Rpc.make("CancelDelivery", {
    error: DeliveryNotFound,
    payload: Schema.Struct({ deliveryId: DeliveryId }),
    success: Delivery,
  }).middleware(Authenticated),
  // Hides ended deliveries from the sender's list. Live ones are left alone.
  // The dashboard lists at most 50, so one call never needs more.
  Rpc.make("ClearDeliveries", {
    payload: Schema.Struct({ deliveryIds: Schema.Array(DeliveryId).check(Schema.isMaxLength(50)) }),
  }).middleware(Authenticated),
  // What a past delivery held, to compare with files picked to revive it.
  Rpc.make("ListSentFiles", {
    error: DeliveryNotFound,
    payload: Schema.Struct({ deliveryId: DeliveryId }),
    success: Schema.Array(SentFile),
  }).middleware(Authenticated),
  // Owner only. Takes every request for the delivery off the dashboard. The
  // people who asked aren't told, and their addresses are deleted.
  Rpc.make("DismissAsks", {
    payload: Schema.Struct({ deliveryId: DeliveryId }),
  }).middleware(Authenticated),
  // Owner only. Both fields are replaced; an empty note removes it.
  Rpc.make("UpdateDelivery", {
    error: DeliveryNotFound,
    payload: Schema.Struct({ deliveryId: DeliveryId, note: DeliveryNote, title: DeliveryTitle }),
    success: Delivery,
  }).middleware(Authenticated),
  // Owner only. A password replaces the old one; null removes it. Unlocks
  // issued under the old password stop working.
  Rpc.make("SetLinkPassword", {
    error: DeliveryNotFound,
    payload: Schema.Struct({ deliveryId: DeliveryId, password: Schema.NullOr(LinkPassword) }),
    success: Delivery,
  }).middleware(Authenticated),
  // Owner only; the delivery must be ready and unexpired. Answers at once with
  // one queued row per distinct address, in request order; the mail goes out in
  // the background and `ListDeliveryEmails` reports how each one ended.
  Rpc.make("SendDeliveryEmail", {
    error: Schema.Union([DeliveryNotFound, DeliveryNotShareable, RateLimited]),
    payload: SendDeliveryEmailPayload,
    success: Schema.Array(DeliveryEmail),
  }).middleware(Authenticated),
  // The sender's latest 50 emails for a delivery, newest first. Someone else's
  // delivery reads as none.
  Rpc.make("ListDeliveryEmails", {
    payload: Schema.Struct({ deliveryId: DeliveryId }),
    success: Schema.Array(DeliveryEmail),
  }).middleware(Authenticated),
  Rpc.make("SignUpload", {
    error: Schema.Union([...transferErrors, RateLimited]),
    payload: SignUploadPayload,
    success: SignedUrl,
  }).middleware(Authenticated),
  // Files the caller already stored in another live delivery, so they needn't
  // be sent again. Only the caller's own are ever named, someone else's
  // delivery reads as none, and a source that can't be used is InvalidUpload
  // whatever the reason.
  Rpc.make("ListStored", {
    payload: Schema.Struct({ deliveryId: DeliveryId }),
    success: Schema.Array(StoredFile),
  }).middleware(Authenticated),
  Rpc.make("SignCopy", {
    error: Schema.Union([...transferErrors, RateLimited]),
    payload: SignCopyPayload,
    success: SignedUrl,
  }).middleware(Authenticated),
  Rpc.make("FinalizeTransfer", {
    error: Schema.Union(finalizeErrors),
    payload: Schema.Struct({ transferId: TransferId }),
    success: Delivery,
  }).middleware(Authenticated),
  // File requests: links the owner hands to people without an account.
  Rpc.make("ListFileRequests", { success: Schema.Array(FileRequest) }).middleware(Authenticated),
  Rpc.make("CreateFileRequest", {
    error: RetentionNotInPlan,
    payload: NewFileRequest,
    success: FileRequest,
  }).middleware(Authenticated),
  // Closing is idempotent. The link stops working at once.
  Rpc.make("CloseFileRequest", {
    error: RequestNotFound,
    payload: Schema.Struct({ requestId: RequestId }),
    success: FileRequest,
  }).middleware(Authenticated),
  // The uploader's side is public: the token is the credential. Each call
  // counts against the caller's IP and the request.
  Rpc.make("OpenFileRequest", {
    error: Schema.Union(requestErrors),
    payload: Schema.Struct({ token: LinkToken }),
    success: OpenedRequest,
  }),
  Rpc.make("CreateRequestUpload", {
    error: Schema.Union([...createErrors, RequestFull, RequestNotFound]),
    payload: NewRequestUpload,
    success: RequestUpload,
  }),
  Rpc.make("SignRequestUpload", {
    error: Schema.Union([...transferErrors, ...requestErrors]),
    payload: SignRequestUploadPayload,
    success: SignedUrl,
  }),
  Rpc.make("FinalizeRequestTransfer", {
    error: Schema.Union([...finalizeErrors, ...requestErrors]),
    payload: RequestTransferPayload,
    success: RequestUpload,
  }),
  Rpc.make("RequestUploads", {
    error: Schema.Union(requestErrors),
    payload: RequestUploadsPayload,
    success: Schema.Array(RequestUpload),
  }),
  // People. No call says that someone blocked the caller or that an address
  // has an account, so all but accepting answer the same whether or not they
  // changed anything.
  Rpc.make("ListConnections", { success: Schema.Array(Connection) }).middleware(Authenticated),
  // Inviting someone who already invited the caller accepts their invite.
  Rpc.make("InviteConnection", {
    error: Schema.Union([InviteRefused, RateLimited]),
    payload: Schema.Struct({ email: EmailAddress }),
  }).middleware(Authenticated),
  Rpc.make("AcceptConnection", {
    error: InviteNotFound,
    payload: Schema.Struct({ connectionId: ConnectionId }),
  }).middleware(Authenticated),
  Rpc.make("BlockConnection", {
    payload: Schema.Struct({ connectionId: ConnectionId }),
  }).middleware(Authenticated),
  Rpc.make("UnblockConnection", {
    payload: Schema.Struct({ connectionId: ConnectionId }),
  }).middleware(Authenticated),
  // Ends a connection for both sides, or withdraws the caller's own invite.
  Rpc.make("RemoveConnection", {
    payload: Schema.Struct({ connectionId: ConnectionId }),
  }).middleware(Authenticated),
  // Inbox: deliveries sent to the caller by name. The session is the
  // credential, so a link password doesn't apply. A delivery that isn't ready,
  // has ended or came from someone no longer connected reads as not found,
  // like one that was never the caller's.
  Rpc.make("ListInbox", { success: Schema.Array(InboxDelivery) }).middleware(Authenticated),
  Rpc.make("ListInboxFiles", {
    error: DeliveryNotFound,
    payload: Schema.Struct({ deliveryId: DeliveryId }),
    success: Schema.Array(InboxFile),
  }).middleware(Authenticated),
  // What changed since the version before; null for a first version.
  Rpc.make("ListInboxChanges", {
    error: DeliveryNotFound,
    payload: Schema.Struct({ deliveryId: DeliveryId }),
    success: Schema.NullOr(VersionChanges),
  }).middleware(Authenticated),
  // A fresh download URL for one file. It never outlives the delivery.
  Rpc.make("SignInboxDownload", {
    error: Schema.Union([DeliveryNotFound, RateLimited]),
    payload: Schema.Struct({ transferId: TransferId }),
    success: SignedUrl,
  }).middleware(Authenticated),
  // `saved` means the whole file is on the caller's disk. Repeating a report
  // changes nothing, and a late one still counts after the delivery expired.
  Rpc.make("ReportInboxDownload", {
    error: DeliveryNotFound,
    payload: Schema.Struct({ event: DownloadEvent, transferId: TransferId }),
  }).middleware(Authenticated),
  // Takes a delivery off the caller's inbox for good. The sender isn't told.
  Rpc.make("HideInboxDelivery", {
    payload: Schema.Struct({ deliveryId: DeliveryId }),
  }).middleware(Authenticated),
  Rpc.make("GetBilling", { success: BillingSummary }).middleware(Authenticated),
  Rpc.make("StartCheckout", {
    error: BillingUnavailable,
    payload: Schema.Struct({ plan: PaidPlanId }),
    success: Schema.Struct({ url: Schema.String }),
  }).middleware(Authenticated),
  Rpc.make("OpenBillingPortal", {
    error: BillingUnavailable,
    success: Schema.Struct({ url: Schema.String }),
  }).middleware(Authenticated),
  Rpc.make("RedeemCode", {
    error: Schema.Union([AccessCodeRefused, RateLimited]),
    payload: Schema.Struct({ code: AccessCodeInput }),
    success: PlanGrant,
  }).middleware(Authenticated),
  // Public: the pricing page asks before anyone has an account.
  Rpc.make("JoinInterest", {
    error: Schema.Union([AuthenticationUnavailable, RateLimited, Unauthorized]),
    payload: JoinInterestPayload,
    success: InterestJoined,
  }),
  // `unlock` is what UnlockLink returned; a link with a password needs it to
  // show its files or sign their URLs.
  Rpc.make("OpenLink", {
    error: Schema.Union([LinkExpired, LinkLocked, LinkNotFound, LinkNotReady]),
    // `pageLoad` is set by the recipient page when it opens, and only then does
    // the sender's tally grow. A download click re-opens for fresh URLs too.
    payload: Schema.Struct({ ...LinkAccess.fields, pageLoad: Schema.optional(Schema.Boolean) }),
    success: SharedDelivery,
  }),
  // Public. Counted per client IP and per link, right and wrong passwords alike.
  Rpc.make("UnlockLink", {
    error: Schema.Union([LinkNotFound, RateLimited, WrongPassword]),
    payload: Schema.Struct({
      password: Schema.String.check(Schema.isMaxLength(passwordLength.max)),
      token: LinkToken,
    }),
    success: Unlocked,
  }),
  // Public. Only an expired link takes it; every other one fails as OpenLink
  // does. Counted per client IP and per link.
  Rpc.make("AskForLink", {
    error: Schema.Union([LinkLocked, LinkNotExpired, LinkNotFound, RateLimited]),
    payload: LinkAsk,
    success: LinkAsked,
  }),
  // Public and best effort: a bad or dead link, or a locked one without its
  // unlock, records nothing and says nothing. So does a report about a version
  // the link no longer serves, or saving version 1 late would count for 2.
  Rpc.make("ReportDownload", {
    payload: Schema.Struct({
      ...LinkAccess.fields,
      deliveryId: DeliveryId,
      event: DownloadEvent,
      path: Schema.String,
    }),
  }),
) {}
