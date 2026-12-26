# Reliability

This is the most important file in the repository. Read all of it before you touch uploads, recovery, downloads, cancellation, expiry or anything that stores transfer state. Then read it again.

Everything here is an acceptance rule. None of it is a claim that the product already passes. If you write copy that says Tranzfer does something from this file, the matching gate below had better be green.

## The promise

Tranzfer moves enormous files between people without making anyone babysit the connection.

The user is allowed to live in an unreliable world. Their Wi-Fi drops. Their ISP flaps. Their router reboots. The laptop sleeps with the lid half open. The browser refreshes, the tab closes, the browser restarts, the machine reboots for an update nobody asked for. A signed URL expires. One part out of 7,000 fails. The API returns a 503 for four seconds. And all of this happens at 63%, because it always happens at 63%.

Tranzfer's job is to make all of that boring.

Say it out loud until it sticks:

The UI is not the job.

The browser tab is not the job.

The Electron window is not the job.

The JavaScript process is not the job.

**The transfer is the job.** It is a durable job with a local source file on one end and remote multipart state on the other. A UI happens to be watching it. When the UI dies, the job does not care.

## The prime directive

> Never make the user upload bytes again if Tranzfer can prove those bytes already exist correctly on the remote side.

Already moved bytes are an asset. They cost the user hours of their night. Every retry policy, persistence decision, cleanup job and screen of copy in this codebase has to respect them.

That does not mean trusting stale local state. It means:

1. Persist enough identity to recover the transfer.
2. Ask R2 what actually exists.
3. Prove the local file is still the same file.
4. Reconcile the two.
5. Send only the missing work.

When correctness and convenience disagree, correctness wins, every time. A resume that silently corrupts a file is far worse than a restart. A restart wastes a night. A corrupt file wastes a shoot.

## Hierarchy of truth

The closer a layer sits to the real bytes, the more it is believed.

```text
Browser today                       Desktop later

R2 multipart state                  R2 multipart state
      ^  remote truth                     ^
IndexedDB recovery metadata         SQLite transfer state
      ^  durable local memory             ^
Uppy runtime                        background transfer process
      ^  this session only                ^
Solid UI                            Electron + Solid UI
```

D1 sits beside R2 as the server's record of who owns which transfer and what lifecycle state it is in. R2 is authoritative for uploaded parts and completed objects. D1 is authoritative for identity, ownership and lifecycle.

A signal, store, memo, component or query cache is never the only place critical recovery information lives. If a refresh can erase it, it was never durable.

## The laws

These do not bend. A PR that breaks one of them is wrong even if every check is green.

1. **Remote completed parts are the truth.** Local completed-part lists are a cache. When local says part 1200 is done and R2 does not have it, upload part 1200 again. When local says 72% and R2 says 74%, R2 wins.
2. **Durable metadata is enough to recover.** If the process dies right after any line of transfer code, the next process can find the transfer and work out what to do.
3. **Never resume against an unverified file.** Verify the source before sending another byte.
4. **A filename is not an identity.** `Episode_14.mov` today and `Episode_14.mov` tomorrow can be different files.
5. **Retry only what failed.** One failed part never restarts the file.
6. **Expired authorization is recoverable.** Get fresh authorization for the operation and continue.
7. **Losing the network is a pause.** Not an error, not a cancel.
8. **Completion is idempotent.** Finishing twice, or finishing with a lost response, converges on the same completed transfer.
9. **Abort is explicit.** Only a deliberate user or policy action destroys remote multipart state.
10. **Recovery reconciles. It never assumes.**
11. **Transfers outlive processes.** Component disposal, fiber interruption, tab close, renderer loss and network loss never implicitly abort a remote upload.
12. **Progress reflects confirmed work.**
13. **Reliability degrades honestly.** When we cannot do something automatically, we say so plainly and tell the user the next step.

## What "resume" means

Nobody on this project uses the word loosely. Name the level.

| Level | Survives                  | What happens                                                                               |
| ----- | ------------------------- | ------------------------------------------------------------------------------------------ |
| 0     | One failed request        | Retry that request with backoff                                                            |
| 1     | Network loss, same tab    | Pause, then continue when connectivity returns                                             |
| 2     | Refresh or renderer crash | Rebuild from durable metadata and continue                                                 |
| 3     | Tab or browser close      | Restore metadata, recover file access or ask for the file, reconcile, continue             |
| 4     | Machine reboot            | Same as 3 after the OS comes back. Web may need reselection. Desktop restores by path      |
| 5     | Nobody at the keyboard    | Desktop only. Background process finds the job, verifies the file and continues on its own |

Level 4 on the web looks like this:

```text
restore durable transfer
  -> restore file handle, or ask for the same file again
  -> verify identity
  -> ListParts
  -> upload missing parts
  -> finalize
```

Do not promise a level before we have tortured it. Do not skip lower rungs to build a higher one.

## What gets persisted

Persist, before relying on any of it:

- transfer ID, object key and multipart upload ID
- file name, size and a meaningful modification time
- content fingerprint and the fingerprint algorithm version
- part-size policy
- lifecycle state and timestamps
- a file handle, where the browser supports it

Write checkpoints small and atomic. Keep the object key and upload ID stable across every retry. Version persisted records, and make sure a deploy can still recover transfers that were in flight before it.

The nastiest window in this whole system is "remote succeeded, then we died." R2 accepted the part or completed the object, and the response never arrived or the next local write never happened. Every step has to be recoverable from that window. If you cannot explain how your change survives it, the change is not done.

## Recovery, in order

1. Load the durable transfer and reauthorize access.
2. Restore file access. Check handle permission and request it through a user gesture when needed. Otherwise ask the user to pick the same file again.
3. Verify the source file.
4. Call `ListParts` against R2 and follow its pagination to the end. A 350 GB upload has thousands of parts. Reading page one and calling it done is a bug.
5. Upload missing or failed parts into the existing multipart upload.
6. If finalization might already have happened, check for the completed object and reconcile D1 before retrying or creating anything.

No step is skipped because "it probably worked."

## File identity

Identity is size, modification time where it means something, and a versioned content fingerprint. All of them must match. Changed or uncertain means reject.

A sampled fingerprint catches accidental replacement without rereading 350 GB. It is not proof of full byte integrity, and nobody may describe it as such. Choose and document the algorithm before recovery ships, and store its version with every record so it can change later.

One multipart object corresponds to exactly one immutable source file version. Never mix versions. Never guess. One transfer, one source file, one final object.

## Browser reality

Browsers differ, and pretending otherwise is lying.

- Where persistent file handles work, restore the handle and ask for permission with a user gesture.
- Where they do not, ask the user to reselect the file. Tell them in the UI that this browser needs it, and tell them how much is already uploaded.
- Golden Retriever can help restore files, but durable transfer identity must exist without it.
- Never claim an automatic capability a browser does not have.

## Multipart and resources

R2 rules, from the current Cloudflare docs: at most 10,000 parts, 5 MiB to 5 GiB per part, and every part except the last must be the same size. By default R2 expires incomplete multipart uploads after 7 days. Check the docs again before changing any of this.

- Derive part size from file size and those limits, then persist the chosen policy with the transfer. A 350 GB file cannot fit in 10,000 parts below roughly 35 MB each. Uniform sizes mean the policy is fixed at creation and never changes mid-upload. Benchmark before picking defaults.
- Sign parts lazily. Thousands of URLs signed up front will expire before anyone uses them.
- File bytes travel directly between the client and R2. Workers and RPC never carry payloads. RPC coordinates access and lifecycle.
- Memory is bounded by concurrency times part size, never by file size. Respect backpressure and release what you hold.
- The advertised resume window must be shorter than whatever the bucket's lifecycle enforces. Promising a 14-day resume on a bucket that aborts uploads after 7 days is a lie with a delay.

## State machines, not boolean soup

Recovery, file access, finalization and cancellation are explicit domain states. `isUploading && isPaused && !isCancelled && hasError` is how contradictions get into production. If two booleans can both be true in a way that makes no sense, replace them with one state.

Uppy owns scheduling, progress events and transport retries. Do not build a second transport state machine next to it, and do not wrap its events in another framework. The domain states above sit over Uppy, not beside it.

## Failure taxonomy

Every failure falls into one of these. Each has exactly one correct response.

| Failure                | Examples                                         | Response                                                      |
| ---------------------- | ------------------------------------------------ | ------------------------------------------------------------- |
| Transient transport    | Timeout, 5xx, throttling, dropped connection     | Bounded retry with backoff for that request only              |
| Authorization expired  | Signed URL expired, session renewed              | Fresh authorization for the affected operation, then continue |
| Network gone           | Offline, sleep, changed networks                 | Pause. Resume when it is safe                                 |
| Needs the user         | File permission lost, file reselection required  | Stop and explain the one action needed                        |
| Local file mismatch    | Size, mtime or fingerprint changed               | Refuse to continue. Explain what changed                      |
| Remote upload gone     | `NoSuchUpload`, lifecycle expiry, aborted upload | Explain it and ask for a decision. Never restart silently     |
| Finalization uncertain | Complete sent, response lost                     | Inspect the object, reconcile D1, converge                    |
| Invariant broken       | State we do not understand                       | Fail safe, keep the evidence, stop                            |

Distinguish a database or storage outage from missing authorization. "We couldn't check your session" and "you're signed out" are different problems with different next steps.

## No fake heroics

If we cannot prove the local file is the same file, stop.

If the remote multipart upload no longer exists, say so.

If storage returns a state we do not understand, fail safe.

Reliability means trustworthy continuation, not continuation at any cost.

## Completion

Before marking a transfer complete, confirm all of these:

- the object exists at the expected key
- it has the expected size
- it belongs to this transfer
- the multipart upload is finalized
- accounting is recorded
- the recipient can get it

Multipart ETags and sampled fingerprints do not prove whole-file equality. Use stronger checksums wherever an integrity claim depends on them.

Keep recovery metadata until completion is known. "100% uploaded" and "finalized" are two different states and the UI shows them as two different states.

## Cancellation, expiry and cleanup

Cancel is a destructive domain action. Authorize it, stop local work, abort the remote multipart upload, and reconcile capacity and durable metadata. Retrying a cancel is safe.

Pause is not cancel. Closing the tab is not cancel. Unload is not cancel.

Expiry and confirmed abandonment can trigger cleanup too, but maintenance respects the advertised resume window. Cleanup racing active work is a scenario we test, not one we hope away.

How the API does it today:

- A file bigger than one part (64 MiB) uploads as multipart. A multipart upload id stops accepting writes once it is completed or aborted, so no earlier URL can replace the object. A file of one part or less (`isSinglePut`, empty files included) is one `PUT` signed with `If-None-Match: *`, which can create the object but never replace it. One part is as resumable as one request, since a failure resends the whole file either way, and the single request saves a Create and a Complete round trip per file: a folder of 1,000 small files took 3,000 signs and 3,000 R2 requests as multipart and takes 1,000 of each as single PUTs. Either way a finalized file stays the file that was verified. The API still signs multipart requests for a small file, so transfers that began as multipart before single PUTs existed can resume.
- Signing `Complete` moves the transfer to `finalizing`. From then on `Complete`, `List` and `Part` on the existing upload id still sign, since a lost `Complete` can hide missing parts and `NotUploaded` sends transport back to fill them, but no `Create`, since no new upload id may start.
- Finalize seals the key before trusting it, but only once an object exists, so a paused upload is never aborted. It aborts every other open multipart upload on the key, then reads the object again and records that ETag. A second upload a sender prepared earlier dies with `NoSuchUpload`. The sweeper finishes `finalizing` transfers the same way when the browser left.
- Finalize claims the transfer with a conditional update, then flips the delivery to `ready` only when no transfer is left incomplete. The flip is one idempotent statement that every finalize and every sweep runs, so a finalize that died between the two writes heals on the next sweep. Concurrent finalizes, the sweeper and a racing cancel all converge.
- Transfers stuck in `finalizing` are rechecked oldest-first; a miss bumps `updated_at`, so misses rotate instead of starving newer rows.
- Cancel writes D1 first, so signing stops and the link dies at once. Then it aborts the delivery's multipart uploads and bulk-deletes its objects. A `Complete` or empty-file `Put` signed before the cancel can still land an object until its URL expires (15 minutes), so the sweeper purges again after 16 minutes and only then records `purged_at`. A storage failure leaves it unset and the next sweep retries. The sweeper also purges expired deliveries.
- A delivery still `open` 7 days after creation can never finish (R2 aborts incomplete multipart uploads after 7 days). The sweeper ends it like a cancel, and the purge above cleans up.
- A guarded `Put` can be signed again while the transfer is `finalizing`, so a lost response does not strand it; `If-None-Match` still stops a second write. R2 answers that second write with 412, and the browser treats a 412 as "the object is already there" and runs FinalizeTransfer, which checks its size. A wrong size is deleted at finalize, so the next guarded `Put` can land. A re-picked small file whose first `Put` landed unseen is finalized the same way, on the strength of its fingerprint and size alone: with no multipart upload there are no part ETags to hash.
- Opening a link signs download URLs without re-checking each object: the seal above is what makes that safe.

How the browser recovers today:

- Before `CreateDelivery` is called, one IndexedDB record per transfer holds the delivery and transfer ids, path, size, lastModified, the part size chosen for it and the file fingerprint. The call then replays the exact same payload on transport failure, so a lost response never creates a second delivery.
- The multipart upload id joins the record as soon as the first signed request carries it, before that request's URL can be lost with the tab. Confirmed bytes update the record on every `part-uploaded`.
- The fingerprint is version 1: SHA-256 of the whole file at 1 MiB and under; larger files hash 16 samples of 64 KiB spread from first byte to last. It is sampled, not whole-file integrity, and it is only used to refuse a reselected file that changed and to find files that may already be stored.
- On refresh, every deliveries read restores: a transfer the server calls `complete` or `cancelled` drops its record; `finalizing` gets a FinalizeTransfer retry loop; `uploading` becomes `needsFile`, which waits for the user to pick the file again. A record whose transfer is not listed and is older than 7 days is forgotten; the list only holds the newest 50 deliveries.
- Reselection matches a picked file by the basename of the recorded path, then checks size, mtime, the current part-size policy and the fingerprint. Anything else is refused with a reason. A matched file goes into Uppy with the stored upload id, so ListParts marks what R2 already holds and only the missing parts are sent.
- A passing fingerprint is not proof enough: it samples 16 spots, so an edit between samples could slip through and Uppy would keep the stale parts. Before a matched file is claimed, the browser lists the remote parts itself and checks each one's size and MD5 against the picked file (a part's R2 ETag is its MD5 hex). The hashing runs in a module worker (`hash.worker.ts`, 8 MiB reads) so the page stays responsive: on the page thread each 64 MiB part was a ~120 ms wasm call, 23 long tasks in production. The sheet shows the bytes checked out of the bytes held. A mismatch is refused as `changed`; a `NoSuchUpload`/404 is refused as `gone`, because starting a fresh upload id would split the stored bytes across two uploads.
- ListParts pages at 1,000 parts. Uppy follows `NextPartNumberMarker`, and the `List` signature carries `part-number-marker` through to R2.
- A signed `Complete` whose response is lost reconciles instead of restarting: the upload error runs FinalizeTransfer, and a retry after such an error finalizes first and resumes transport only on `NotUploaded`.
- Signing and finalize calls wait for `online` while the browser is offline and retry transport failures and signing rate limits with capped backoff; other typed refusals stand, and after the retries run out the manual Retry stays the honest fallback. When an R2 request itself fails from network loss, an expired signature, throttling or a 5xx, the file restarts through Uppy's resume once the browser is online, on the same capped backoff; a 404 means the remote upload is gone and fails honestly. Uppy would replace it with a new one, so the browser refuses to sign a second `Create` for a transfer that already has an upload id. Every restart signs afresh, so a 403 gets one retry: a 403 that survives a fresh signature is a refusal, such as a body length other than the signed one, and the row fails with "Storage refused this upload" instead of retrying 40 times.
- IndexedDB is bookkeeping, never a gate. A failed read or write logs a warning and the upload continues; it just won't survive a refresh.

### Files already stored

A sender who fixes one clip out of 200 GB uploads that clip. The other files are copied inside R2 from the live delivery that holds them (`reuse.ts` in `apps/web/src/uploads`).

- `CreateDelivery` carries each file's fingerprint. `ListStored` names the files of the new delivery whose size and fingerprint match a complete file in another live delivery of the same sender. The lookup starts from the sender's own deliveries and `transfer.fingerprint` has no index, so neither an answer nor its timing depends on anyone else's files. A file that came in through a file request is never offered, and an uploader without an account can't ask.
- A match is a candidate. Before anything is copied, the hash worker reads every local byte and compares it with the stored object's ETag (`matchesObject`, as for [expired links brought back](#links-that-change-hands)). A mismatch, an ETag it can't read or a failed read uploads the file normally. This catches every accidental difference. It is not proof against a forged file, because MD5 collisions can be made, but only the sender's own uploads are compared, so the only person they could fool is themselves.
- `SignCopy` signs an `UploadPartCopy` into the new transfer's own multipart upload, for one part. The browser sends it and no file bytes move through the browser or the Worker. The source key and range are part of the signature. R2 can answer 200 with an error in the body, so a part counts only when the answer has an ETag.
- Uppy then gets the upload id, lists the parts, uploads any that are missing and completes. A copy that stops halfway therefore costs only the parts it didn't reach, and a refresh continues it once the file is picked again.
- Every delivery owns its objects. A copy is a new object under the new delivery's prefix with its own age, so cancel, expiry, purge and the 30-day lifecycle rule need to know nothing about it, and there is no reference to count or race on. If the source is purged during the copy, R2 answers 404 or `SignCopy` refuses, and the rest is uploaded.
- One object shared by several deliveries was rejected. A cancelled delivery's signed URLs live up to 7 days and die only because its object is deleted, and the lifecycle rule would delete an object reused past 30 days under a live link.
- The row says "Looks already uploaded" while the check runs, "Already uploaded" while R2 copies, and "skipped" only for bytes that were copied. Copied bytes never count toward speed or time left.

## Downloads

An upload change is not finished until the recipient can download the correct file through an authorized link. Expiry is stated clearly on the page. Define download recovery, and do not make anyone redownload confirmed bytes where the client supports ranges.

How the recipient page does it today:

- One file: one Download button. The browser's download manager resumes it with the same 7-day URL.
- Several files in Chromium: Download all saves into a folder the recipient picks (`showDirectoryPicker`), recreating each `RelativePath`, three files at a time. The browser remembers in IndexedDB which folder a delivery went to and the name each file got there. Only those files are resumed: one at full size is skipped, a shorter one continues with `Range: bytes=<size on disk>-`, so picking the same folder after a reload carries on. The record is kept under the delivery's id, not the link's token, because a link serves other files after a [takeover](#links-that-change-hands). Any other file keeps its name and content, and the new one becomes `clip (2).mov`.
- A file already in the folder under the same name and size may be the very file, from an earlier version or a save whose record is gone. The hash worker reads all of it and compares it with the stored object's ETag. Only a match counts as saved, and nothing downloads. A mismatch, an ETag that can't tell or a failed read downloads the file under a new name. A matched file isn't recorded, so no save ever writes to it; a resumed save hashes it again.
- Chromium only replaces the real file when a writable closes, so a failure or interruption closes it to keep what arrived, and a long file also commits whenever its unsaved part reaches its saved part (at least 256 MiB). A reload loses at most half of the file in flight.
- A network failure waits for `online`, re-opens the link for fresh URLs (or its typed refusal) and retries with the same capped backoff as uploads. A disk failure stops and names the file; Resume reuses the folder.
- Safari and Firefox have no folder picker. They get the per-file list and a line pointing to Chrome or Edge. A streamed zip through a service worker was rejected: a dropped connection restarts the whole archive, and Safari buffers service-worker downloads. No server-side zip: CRC32 over hundreds of GB does not fit Worker CPU limits.

- The sender's row says how far the download got, but the server never sees bytes move: R2 serves them straight to the browser. The recipient page reports `started` when a file's Download is clicked or its folder save begins, and `saved` when a folder save has the whole file on disk (`ReportDownload`, one `download` row per file, upserted). A one-file download in the browser's own manager is never reported finished, so it reads "Download started". A report is a claim by whoever holds the link, and a download proves nothing about the files being opened.
- The sender's row also says how often the link was opened and when last (`link.open_count`, `link.last_opened_at`). Only the recipient page's `OpenLink` with `pageLoad` that gets the files counts. Locked, expired and cancelled loads, and the re-opens a download click or Download all makes for fresh URLs, do not. A transport retry that reached the server counts twice, and so does the sender previewing their own link.

### Links that change hands

A new version of a live delivery and the return of an expired one are the same move ([PRODUCT.md](PRODUCT.md#versions)): a new delivery takes over the old one's link once every file is in. `NewDelivery.revives` names the old one, and `apps/api/src/revivals.ts` holds the rule:

- The new delivery has its own ids and object keys, so upload, resume, finalize and cancel work as for any other, and a purge of the old one can't touch its files.
- The insert checks that the old delivery is the sender's, finished, not cancelled and without a successor, and a unique index on `delivery.revives` backs it up, so of two at once one lands and the other is refused with `DeliveryNotRevivable`. A retried create returns the delivery that landed.
- The batch that marks the new delivery ready also moves the link to it, takes the old one off the board and brings its expiry forward to a day from now. Both writes carry the condition of the flip and run before it, so a finalize that runs twice, or the sweeper doing it, moves the link once. No request can see one without the others.
- Until then nothing about the old delivery changes. A replacement cancelled or abandoned before it is ready drops its `revives`, and the old one can be replaced again.
- `OpenLink` lists the files of one delivery and signs that delivery's keys, so a recipient never gets a mix. URLs already handed out keep reading the old version's objects until they are purged.
- `ReportDownload` names the delivery the page was showing. A report for a version the link has left is dropped.
- What changed is computed from D1's rows, which outlive the objects: the same path, size and ETag is unchanged, anything unprovable is changed. A small file's ETag is the plain MD5 when uploaded and the MD5 of that MD5 with `-1` when copied, so both are brought to the second form first.
- Before it brings an expired link back, the browser compares the picked files with the paths, sizes and ETags in D1 (`ListSentFiles`), which outlive the objects. `matchesObject` in `packages/upload-core` hashes every byte in the hash worker and rebuilds the ETag R2 would give: the MD5 of a single `PUT`, or the MD5 of the parts' MD5s and their count. This catches a changed file, not a forged one, because MD5 collisions can be made. A file whose ETag was cut into other parts reads "couldn't be compared", never "the same". Every difference, missing and added files included, needs the sender's click. A new version of a live delivery isn't compared first, because the upload itself checks what it reuses; only files the pick leaves out need the click.
- The same token can now serve other bytes under the same path. `SharedDelivery.deliveryId` changes with them: a folder save records its files under it, so it never continues a file from before, and a save that re-opens the link and finds another delivery stops and says so.

### Inbox downloads

People named on a delivery download by session and transfer id, never through the link (`Inbox` in `apps/api/src/inbox.ts`). The dashboard saves with the same folder code as the link page.

- `SignInboxDownload` signs one file, and only for a named person whose connection to the sender is accepted, on a ready, unexpired, uncancelled delivery. The URL never outlives the delivery. One already signed keeps working when the connection ends, until the delivery does.
- A folder save signs again on every attempt, so an expired URL costs one retry.
- `ReportInboxDownload` writes one `recipient_download` row per file and person. The link's `download` rows stay separate. Saving a file twice, or reporting it twice at once, counts it once: `delivery_recipient.files_saved` moves in the batch that marks the file saved.
- A `saved` report still counts after the delivery expires, because the download can outlive it. It doesn't after a cancel or once the connection ends.
- Clients poll `ListInbox`. It reads about 4 rows for each live delivery and none for an empty inbox, because the counts it shows sit on `delivery_recipient`. Don't join `transfer` into it.

### Link passwords and previews

A sender can put a password on a delivery's link (`SetLinkPassword`, owner only; 8 to 128 characters; null removes it). The API stores `pbkdf2-sha256$<iterations>$<salt>$<hash>` in `link.password_hash`: PBKDF2-SHA256, 100,000 iterations (the most a Worker's WebCrypto allows), a random 16-byte salt, 256 bits out. Passwords are never emailed, logged or sent back.

- Without a valid unlock, `OpenLink` fails with `LinkLocked` (naming only the sender) before it lists a file, a title or a URL, and `ReportDownload` records nothing.
- `UnlockLink` checks the password and returns an unlock, `<expiresAtMs>.<HMAC of "unlock", linkId, password_hash and expiresAtMs>` under the link secret, good for 24 hours. The MAC covers the link, so it opens no other link, and the stored hash, so a new or removed password ends every unlock issued before.
- The recipient page keeps the unlock in memory and sends it with `OpenLink` and `ReportDownload`, so Download all, its retries and fresh URLs keep working. A save that outlives the unlock stops with words that say to enter the password again and choose the same folder. A download already handed to the browser's manager resumes from its signed URL, which needs no unlock.
- Attempts count per client IP and per link, right or wrong (Cloudflare's binding counts calls, not failures). Both limits sit in `rateLimits`.
- Previews are `img`, `video` and `audio` elements pointing at the same signed URLs. `previewKind` picks them by extension and size: jpg, png, webp, gif and heic up to 25 MB; mp4, m4v, mov, webm, wav, mp3 and m4a up to 1 GB. Anything else, camera raw and ProRes included, gets an icon. Nothing in a preview calls `ReportDownload`.

## Authorization and abuse

Every create, sign, list, complete, abort and download checks identity, ownership, workspace membership where it applies, entitlement and transfer status. The object key and multipart ID are bound to the authorized transfer. A client-supplied upload ID never grants access to arbitrary storage. Resuming is not a way to read or write someone else's upload.

Entitlement is the sender's plan ([PRODUCT.md](PRODUCT.md)). `CreateDelivery` refuses a delivery before any byte moves when its link lifetime is longer than the plan allows (`RetentionNotInPlan`) or when its declared size would push the sender's active space past the limit (`OverPlanLimit`). Active space is the bytes of the sender's open deliveries plus ready ones that haven't expired; cancelled and expired deliveries free it. Each create checks the limit in the statement that inserts it, so two racing creates can't both pass it. Signing does not re-check the limit. It signs the exact body length instead: a `Put` carries the declared size and each `Part` its own length (`partSize`, with a short last part), so R2 refuses any other body with 403 `SignatureDoesNotMatch` before it stores a byte, and nobody can declare 1 byte in devtools and send 5 GiB. The browser cannot set `Content-Length` itself; it sends the body's length, which is the signed one. Finalize still checks the size as a second guard: a wrong size deletes the object, answers `InvalidUpload` and moves a `finalizing` transfer back to `uploading`, so the wrong bytes do not sit in R2 until the 7-day cleanup, and a correct upload can start again on the free key.

An uploader without an account (a file request, [PRODUCT.md](PRODUCT.md#file-requests)) is authorized by the request's token on every create, sign, finalize and list call. A transfer signs and finalizes only when its delivery was created through that same request, so the token reaches neither the owner's other deliveries nor another request's. The entitlement is the owner's plan and the request's cap, checked in the statement that inserts the delivery. Closing or expiring the request ends the token at once. A transfer already `finalizing` is still completed by the sweeper.

Before public uploads:

- enforce the creative-media allowlist by file signature, not extension
- reject archives and executables
- keep objects private and retention short
- add abuse reporting and admin disable and delete paths

## Diagnostics

Record transfer and multipart identities, recovery transitions, retries, file mismatches, authorization renewals and completion uncertainty.

Never log credentials, session tokens, signed URLs or file contents. A signed URL in a log is a working credential in a log.

Traces ship to Axiom, with log lines as span events ([STACK.md](STACK.md)). A delivery upload is a `Uploads.delivery` span with one `Uploads.file` child per file. Offline pauses, retries with their attempt number and status, `complete.signed`, and resume verification (duration, parts and bytes checked) are events on the file span. Parts get no span of their own. A file span ends `done`, `failed` or `cancelled`, and a failure carries an error tag, never a message. On the API, spans carry the delivery and transfer ids, part count and size, and the sweeper's counts. Query strings are redacted before export and headers are not recorded, so a new span attribute is never a place for a URL.

Measure the things that matter: success rate, resume rate, bytes resent that did not need resending, manual interventions, retries and finalization failures.

## What the user sees

Failure should not make the product scream. Prefer:

```text
Connection lost. We'll continue when you're back online.
```

```text
We need the original file to continue.
217 GB is already uploaded.
```

Progress shows confirmed work. In-flight activity can be shown separately. Speed and ETA come only from parts the server acknowledged, over a sliding window; until the first part lands the row says it is starting (#95). Keep the ETA approximate, and give a next action for offline, reselect file, permission required, upload expired and retrying.

The user should come out of a recovery still knowing what already arrived.

Never write "never fails." Nothing never fails. Claims we may make once the matching gate passes:

```text
Resumes interrupted transfers.
Parts already uploaded stay uploaded.
Lose Wi-Fi, pick up where you left off.
No starting a 300 GB project from zero because your connection blinked.
```

The customer should think "Tranzfer remembers." Not "I hope the tab stays open."

## Who owns what

- R2 owns uploaded parts and completed objects.
- D1 owns transfer identity, ownership and lifecycle.
- IndexedDB owns browser recovery metadata.
- Uppy owns active browser transport.
- Solid owns presentation. It displays the transfer and never decides its fate.

## The 350 GB story

Every upload design has to walk through this, step by step. If it cannot, the design is incomplete.

```text
A creator has a 350 GB project. They start the upload at night.

At 63% the router restarts. Ten minutes later the network is back.
At 71% the laptop goes to sleep. In the morning it wakes up.
At 79% the browser gets closed by accident.
Later the computer reboots for an update.

The creator opens Tranzfer again.
Tranzfer finds the unfinished transfer.
It restores access to the original file, or asks for it.
It verifies the file has not changed.
It asks R2 which parts exist.
It uploads only the missing parts.

The creator does not resend 276 GB.
The editor receives one correct file.
```

## Torture testing

Mocked tests are necessary. They are nowhere near sufficient. The product exists to survive real failure, so we cause real failure on purpose, on real files, and then check the final object, the domain state and the bytes resent. A reassuring progress bar is not evidence of anything.

Baseline sizes are 10 GB, 100 GB and 350 GB. Add 500 GB and 1 TB when real usage and plan limits justify them.

Before calling browser recovery done, break it in all of these ways:

- **Connectivity.** Offline, flapping, and switching networks mid-upload.
- **Requests.** Timeouts, throttling, 5xx, and authorization expiring during upload.
- **Browser lifecycle.** Refresh, tab close, browser restart, sleep and wake.
- **File access.** Permission loss, same-file reselection, a different file with the same name and size, a missing source file.
- **Remote state.** Stale local metadata, missing remote parts, paginated part listings, expired multipart uploads.
- **Completion.** Duplicate completion, completion with a lost response, interruption during finalization.
- **Races.** Explicit cancel and expiry cleanup racing active work.

## Release gates

Measured results and their evidence: [BENCHMARKS.md](BENCHMARKS.md).

| Gate                | Required evidence                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Internal            | 10 GB with network loss, failed-part retry and refresh                                                                    |
| Serious beta        | 100 GB with tab close, sleep and wake, authorization expiry and recovery                                                  |
| Reliability promise | 350 GB with router restart, browser restart, reselection, remote reconciliation and completion verification               |
| Reboot promise      | 350 GB with machine reboot, durable restoration, same-file verification and continuation of the existing multipart upload |

Do not market a gate before it passes. Record the environment, the failures injected, final object verification, manual steps and avoidable retransmission in the PR or issue.

New test files require explicit user approval under [AGENTS.md](../AGENTS.md). Otherwise use existing tests and direct runtime checks.

## Severity

| Level | Means                                                                                                 |
| ----- | ----------------------------------------------------------------------------------------------------- |
| P0    | Silent corruption, access-control bypass, resuming the wrong user's upload                            |
| P1    | A recoverable huge upload restarts from zero, a completed file becomes unreachable, R2 and D1 diverge |
| P2    | Manual steps where recovery should be automatic, wrong progress after recovery                        |
| P3    | Confusing copy, silly ETA, cosmetic state glitches                                                    |

P0 drops everything. P1 comes next. P2 and P3 still get fixed, but they never jump ahead of correctness work.

## Reject on sight

Code review rejects any change that:

- keeps critical upload identity only in a component or signal
- builds a second upload state machine next to Uppy
- aborts uploads when a page, window or component disappears
- treats unload as cancel
- clears durable state before completion is known
- resumes based on filename alone
- trusts a local completed-part list without reconciling
- treats every error as fatal
- restarts a whole file after one failed part
- pre-signs thousands of future part URLs
- hardcodes a part size without reasoning about part limits
- marks a transfer complete before finalization
- swallows completion uncertainty
- logs signed URLs or credentials

## Questions every transfer PR answers

1. What durable state does this create?
2. What happens if the process dies on the next line?
3. What if the remote call succeeded and the response was lost?
4. What if local and remote disagree?
5. What if the local file changed?
6. Can this ever make the user resend confirmed bytes?
7. Is cancellation still explicit?
8. Does it survive refresh? Browser restart? Reboot?
9. Does it keep the desktop path open?
10. Which torture test proves it?

## Done, for the browser uploader

The browser uploader is done when:

- the 350 GB story above works end to end
- the reliability promise gate has passed and its evidence is in a PR
- the recipient downloads one correct, verified file through an authorized link
- every row of the failure taxonomy has a working response and honest copy
- nothing in "reject on sight" exists in the code

## Desktop

The engine process (`apps/desktop/src/engine`) owns file access, transport and the recovery rows in its SQLite file. Main holds the session and the paths a person picked. The window gets a snapshot of sums at most twice a second, so its crash touches no transfer. After any restart the engine reconciles with R2 the way the browser does.

- A job is one delivery for one account. Its rows are written before the request they describe: ids before CreateDelivery, `completing` before Put and Complete, a file's random `.part` name before the file, each target name before the try to take it.
- A job runs from its rows, so a crash, a sleep, a lost connection and a restart all continue the same way. Being offline is not a failed attempt, and neither is the limit on new deliveries, which is asked again every 5 minutes. Five refusals in a row, each with a fresh signature, stop the job with words.
- Jobs run only while their own account is signed in. When a session ends they stop where they are. Another account neither sees nor continues them.
- Uploads: before a resume the source file must have its size, date and fingerprint, and every part R2 lists must hash to its ETag. The last chunk of a request leaves only if nothing touched the file since it was opened. A whole PUT whose ETag isn't the MD5 of what was read is never finalized.
- A file that is [already stored](#files-already-stored) is copied by the web's rules: every local byte against the stored object's ETag, then `SignCopy` part by part. The hash gives each part's MD5, and a part R2 lists with another one is sent. A refused copy, or one that keeps failing for a minute, leaves the parts it didn't reach to upload. A lost connection doesn't: the job waits and copies on. A small file that began as a copy stays multipart, so a PUT and a multipart upload never both write one key.
- One stored or saved file is compared at a time, holding none of the transfers' streams. Comparing a file with an ETag runs on a thread of its own (`hashing.ts`), after a download too. On the engine's thread a 60 MB/s download beside it fell to 14, because every chunk waits for the disk and each wait ended behind another 8 MiB of hashing. With the thread it kept 59.
- A missing source, a missing folder, a full disk and a folder without permission are looked at again every 30 seconds. Everything else that stops a job waits for a person.
- Downloads: bytes count once they are flushed to the disk and recorded, every 64 MiB or 5 seconds, and a resume starts there with `Range` and `If-Match`: R2 ignores `If-Range` and would continue another object. A finished file is read back and compared with its ETag, which is the MD5 of a single PUT or the MD5 of the part MD5s with `-N`. R2 answers this way; the e2e suite asserts it. A mismatch deletes the file. An ETag of another shape stops the job, because nothing was proven.
- A file gets its name only after that check, by a hard link that can't replace anything, and then the folder is flushed. A disk without hard links gets an empty file under the name first and a rename over it, then flushes the folder, the file and the folder again: FAT keeps the size and place of the bytes in the name's entry, so a flush from before the rename doesn't cover it. A finished file found after a crash is flushed the same way. An unfinished name still beside it stays, because after a power cut on FAT the two can share their bytes. `saved` is reported only after this, and again after a restart until the server answers.
- Names in a delivery are hostile. `checkFiles` runs again on arrival, links are never followed, and a name that is taken gets ` (2)`. Names are compared without case and in NFC, since the folder may end up on macOS or Windows. Only a file named in the job's own row is ever continued.
- A download leaves 100 MB free on the disk. An empty folder where an unfinished file should be is read as the mount point of a disk that is out, and nothing is written there.
- A speed limit is one budget for each direction, shared by every part and file that moves (`limiter.ts`). Each turn takes about an eighth of a second's worth and asks for the limit again, so a change or an hour that ends reaches parts already on their way, and none is sent again. A turn never takes long enough to trip the stall check, even at the slowest limit; a connection that takes no more bytes is still given up after two minutes. Hours follow the clock on the wall at that moment. Under a limit fewer parts go side by side, so a crash costs less.
- Jobs take turns at the streams part by part, the one with the fewest first, and a job a person put first goes ahead of the rest. A file keeps one part more in line than there are streams, or each part that lands would hand its stream to the next job. Parts of others that are already on their way finish, and the promise counts them. A download keeps its stream for the whole file, so one that waits is promised after the first file that ends, not after every other job. Files copied on this disk or inside storage take no stream, count towards no limit and say nothing about the speed. What looks like it can be copied is left out of the promise, and counts again if it can't.
- How fast the line is comes only from confirmed bytes, with a half-life of three minutes (`lane.ts`). What is left leaves out bytes already on their way, so a promise doesn't jump when a part lands. They count only as far as the line can have carried them, because buffers take megabytes at once. A stream is charged its share of the time, so the first of six slow parts doesn't read as a sixth of the line. Bytes that were only sent can lower the speed, never raise it. What moved at a limit's speed says nothing about the line. The line's speed is remembered for a week and counts as one minute of measuring.
- Being late is stored with the job. It starts when the promise passes the needed time by more than 5 minutes and 10% of the time left, or when that time passes, and ends when the promise is back before it. Only the start notifies, also when it is found at the first look after a restart.
- An overnight run is stored too. It ignores the limits and keeps the computer awake, through an outage as well, until no job is left that goes on by itself and nothing in a send folder is waiting to be still. What a folder sends or lands meanwhile is part of the night. It doesn't wait for a person, a disk that is out, or somebody else's unfinished upload.
- A file this app saved before, from any delivery, isn't downloaded again. `saved_file` remembers where each one went, by account, and outlives the job's row. The engine copies the old file to the unfinished one and hashes the copy against the ETag the server lists. The old file is only read, and never trusted: somebody may be editing it. If it is changed, moved or on a drive that is out, the file is downloaded.
- The copy is a copy-on-write clone where the disk has them (APFS, btrfs, some XFS), which takes no room. Elsewhere it takes as much as the download would. Never a hard link: an edit to one would change both.
- Version 2 and later land in a new folder of their own, `Film (version 2)` or `Film (version 2) (2)` when that name is taken, whole and under the sender's names. Kept among the old files, a changed clip would be `clip (2).mov`, and a project from the new version would open the old `clip.mov`. That costs room on disks without clones, never more than downloading it all did.
- A folder can send to one connected person or take what one connected person sends. It is not a sync: nothing in it is ever deleted, moved or changed, and removing it leaves the files and the jobs it made.
- An item in a send folder is sent once it was still: nothing in it, `ctime` and half-written names included, changed for three times the longest pause seen so far, at least 30 seconds and at most 15 minutes. File events only wake the engine early. Hidden, temporary and partly downloaded names are left out.
- The item's row and its job are stored in one transaction, so a crash leaves it waiting or sent, never both or neither. What was in the folder when it was added waits for a choice, under another name too where the disk keeps inode numbers. Something sent that only got another name keeps its dates and fingerprints, and isn't sent again. If an item changes on the way, its delivery is cancelled and it waits to be still again. If it changes after it arrived, the person is asked.
- A landing folder takes only what came after it was chosen, and a delivery lands by itself once. A new version is a delivery of its own: it lands by itself too, in its own `(version 2)` folder, and only what changed is downloaded. What a person cancels or deletes isn't fetched again.
- A folder that is missing, or whose disk is mounted somewhere else than when it was picked, is a pause. Its items keep their state, and nothing goes to another folder. A whole disk can't be picked, because nothing would tell it from its empty mount point. Another folder put at the same path on a disk mounted at the same place is taken for the first one: disks and file systems give no identity that survives every remount.
- When a connection ends, its folders pause until a person resumes them, even if the two connect again. A send asks the server who is connected right before it is stored.
- A send folder can't be inside a landing folder or another send folder, or around one. What lands would go on to somebody else.

Not proven yet: clones on APFS, a reboot, a real sleep and wake, a disk pulled during a write, macOS and Windows file systems, and an interrupted app update. Verify them before claiming them.

### Camera cards

A wrong "safe to format" loses a day of footage, so the engine in `apps/desktop/src/engine/cards` fails towards "do not format":

- Only `judge` makes `SafeToFormat`. It needs every file on the card present and equal on as many separate physical drives as the person asked for. A drive we can't identify, a copy on the card's own drive and a second folder on one drive never add to that number.
- The card is opened for reading only and read twice: once to write every copy, once more while the copies are read back. The second read catches a reader or cable that garbled the first. Nothing here catches a card that gives the same wrong bytes twice.
- A read-back only counts when it went past the OS cache: `O_DIRECT` on Linux file systems known to honor it, `FILE_FLAG_NO_BUFFERING` on Windows. Node can't ask macOS for that, so there the answer is `MaybeFromMemory` until the drives have been remounted. It proves what the drive returns now, which can still come from the drive's own cache.
- Links, devices, unreadable files, and anything that changed, vanished or appeared while copying are named, and the card isn't safe. Nothing is renamed to fit a drive. Extended attributes, permissions, creation times and folder times aren't copied.
- macOS and Windows keep folders of their own at the top of a card (`SYSTEM_FOLDERS` in `listing.ts`), lock them and change them at any time. They are copied and compared like the rest, but what can't be read there, or changes meanwhile, doesn't block the verdict. The window names those folders beside it. Only the exact name counts, at the top of the card and as a real folder, and a file that reads differently twice still blocks. A card with nothing else on it is an empty card. The checksum list leaves them out, so that a second run gives the same list.
- A file is written under `.tranzfer-cards` on the destination, synced, given its name without replacing anything, and synced again under that name: FAT keeps a file's size beside its name, and without the second sync a drive pulled out after the verdict held empty files.
- A run after a crash may skip writing a file. It never skips checking one. A copy that was stopped isn't started again by itself: a person asks for it.
- The copy runs in the engine process. Hashing there takes nothing from transfers: a 40 MB/s download kept its speed beside a card read from memory. Slow drives did stop it, because Node waits for disks on four threads, so the engine gets sixteen (`main/engine.ts`).
- A copy that matches gets an ASC MHL v2 history with xxh64. A copy that doesn't gets none.

## The two ways to fail

Overengineering. Given the choice between a beautiful generic transfer abstraction and a 350 GB upload that survives a router restart, pick the upload. Given a five-backend storage adapter and R2 resume working after a browser restart, pick resume. Given a perfect event-sourced architecture and a real editor finishing a failed upload, pick the editor.

Underengineering. "Don't overengineer" is not permission to ship fragile uploads. Multipart, retry, durable identity, reconciliation, same-file verification, safe finalization and real torture tests are not polish. For Tranzfer they are the product.

And don't let this file become a way to avoid users. The loop is build, break it, fix it, put it in front of a real human, repeat, ask for money. Theoretical failure modes nobody has hit wait their turn.

## The standard

Tranzfer should become the thing people reach for when the file is too big and too important to casually try again.

The connection may fail. The browser may disappear. The process may die. The machine may reboot. The transfer stays understandable, recoverable and safe.

The best reliability feature is not a clever retry loop. It is the user's belief, earned through repeated evidence, that they can walk away.

> I can leave this alone. Tranzfer will get it there.

Until that is true, make the next transfer more reliable than the last one.
