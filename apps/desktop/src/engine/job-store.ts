import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  ConnectionId,
  defaultRetentionDays,
  DeliveryId,
  partSize,
  RetentionDays,
  TransferId,
  UserId,
} from "@tranzfer/contracts";
import type { Delivery, InboxDelivery, InboxFile } from "@tranzfer/contracts";
import type { ListedPart } from "@tranzfer/upload-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { FolderKind } from "../shared/folders";
import { Changes, Person, Problem } from "../shared/transfers";
import { LocalDatabase } from "./local-database";

const Recipients = Schema.fromJsonString(Schema.Array(Person));
const encodeRecipients = Schema.encodeSync(Recipients);
const StoredChanges = Schema.fromJsonString(Changes);
const encodeChanges = Schema.encodeSync(StoredChanges);

const JobRow = Schema.Struct({
  account: UserId,
  /** What a download's version changed. */
  changes: Schema.NullOr(StoredChanges),
  delivery: DeliveryId,
  /** Where a download goes. */
  folder: Schema.NullOr(Schema.String),
  key: Schema.Int,
  kind: Schema.Literals(["download", "upload"]),
  /** 1 once it was clear that it won't be done by `needed_by`. */
  late: Schema.Int,
  link: Schema.NullOr(Schema.String),
  /** Where the disk of `folder` was mounted, when a landing folder made this job. */
  mount: Schema.NullOr(Schema.String),
  /** When its sender needs it done. */
  needed_by: Schema.NullOr(Schema.Int),
  people: Recipients,
  problem: Schema.NullOr(Problem),
  problem_file: Schema.NullOr(Schema.String),
  /** Above 0 when somebody put it first. The highest goes first. */
  rank: Schema.Int,
  retention_days: Schema.NullOr(RetentionDays),
  /** Who a download is from. */
  sender: Schema.NullOr(Schema.String),
  state: Schema.Literals(["active", "cancelling", "done", "paused", "stopped"]),
  title: Schema.String,
  version: Schema.Int,
});
export type JobRow = typeof JobRow.Type;

const UploadFile = Schema.Struct({
  fingerprint: Schema.String,
  fingerprint_version: Schema.Literal(1),
  id: TransferId,
  job: Schema.Int,
  modified_at: Schema.Int,
  object_key: Schema.NullOr(Schema.String),
  part_size: Schema.Int,
  path: Schema.String,
  size: Schema.Int,
  source: Schema.String,
  state: Schema.Literals(["uploading", "completing", "complete", "gone"]),
  upload_id: Schema.NullOr(Schema.String),
});
export type UploadFile = typeof UploadFile.Type;

const DownloadFile = Schema.Struct({
  bytes: Schema.Int,
  etag: Schema.NullOr(Schema.String),
  id: TransferId,
  job: Schema.Int,
  /** What the server says the whole file hashes to. */
  listed_etag: Schema.NullOr(Schema.String),
  path: Schema.String,
  size: Schema.Int,
  state: Schema.Literals(["pending", "saved", "reported"]),
  target: Schema.NullOr(Schema.String),
  temp: Schema.NullOr(Schema.String),
});
export type DownloadFile = typeof DownloadFile.Type;

const FolderRow = Schema.Struct({
  account: UserId,
  connection: ConnectionId,
  key: Schema.Int,
  kind: FolderKind,
  mount: Schema.String,
  path: Schema.String,
  person: Schema.String,
  state: Schema.Literals(["active", "disconnected", "paused"]),
});
export type FolderRow = typeof FolderRow.Type;

/**
 * Where one name in a send folder stands. `waiting` is sent once it stops
 * changing. `offered` waits for a person's choice, and `left` got it. `gone`
 * was sent and isn't in the folder any more.
 */
const FolderItemRow = Schema.Struct({
  folder: Schema.Int,
  inode: Schema.NullOr(Schema.String),
  job: Schema.NullOr(Schema.Int),
  key: Schema.Int,
  name: Schema.String,
  /** What was in the files it was sent as (`printOf`). */
  print: Schema.NullOr(Schema.String),
  /** The files it was sent as (`stampOf`). Null when it wasn't. */
  stamp: Schema.NullOr(Schema.String),
  state: Schema.Literals(["gone", "left", "offered", "sent", "waiting"]),
});
export type FolderItemRow = typeof FolderItemRow.Type;

/** A picked file as it was when its fingerprint was taken. */
export interface NewUploadFile {
  readonly fingerprint: { readonly sha256: string; readonly version: number };
  readonly id: TransferId;
  readonly modifiedAt: number;
  readonly path: string;
  readonly size: number;
  readonly source: string;
}

const Part = Schema.Struct({
  etag: Schema.String,
  partNumber: Schema.Int,
  size: Schema.Int,
});

const Totals = Schema.Struct({
  bytes: Schema.Int,
  confirmed: Schema.Int,
  fileCount: Schema.Int,
  filesDone: Schema.Int,
  job: Schema.Int,
  skipped: Schema.Int,
});

const SavedFile = Schema.Struct({ etag: Schema.String, path: Schema.String });

/**
 * A small file's ETag is the MD5 of its bytes when it was uploaded, and the MD5
 * of that MD5 and "-1" when storage copied it. This brings both to the second form.
 */
const comparable = (etag: string) => {
  const bare = etag.replaceAll('"', "");
  return /^[0-9a-f]{32}$/u.test(bare)
    ? `${createHash("md5").update(bare, "hex").digest("hex")}-1`
    : bare;
};

const Key = Schema.Struct({ key: Schema.Int });
const Rank = Schema.Struct({ key: Schema.Int, rank: Schema.Int });
const Count = Schema.Struct({ count: Schema.Int });

const make = (db: DatabaseSync) => {
  const all = <A>(row: Schema.ConstraintDecoder<A>, sql: string) => {
    const statement = db.prepare(sql);
    const decode = Schema.decodeUnknownSync(Schema.Array(row));
    return (...values: readonly (number | string | null)[]) => decode(statement.all(...values));
  };
  const run = (sql: string) => {
    const statement = db.prepare(sql);
    return (...values: readonly (number | string | null)[]) => {
      statement.run(...values);
    };
  };
  // Several statements that hold together or not at all.
  const atomically = <A>(work: () => A) => {
    db.exec("BEGIN IMMEDIATE");
    // The adapter edge: SQLite reports by throwing, and an open transaction
    // would swallow every later write.
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  const jobsOf = all(JobRow, "SELECT * FROM job WHERE account = ? ORDER BY key DESC");
  const working = all(
    Key,
    "SELECT key FROM job WHERE account = ? AND state IN ('active', 'cancelling') LIMIT 1",
  );
  const jobAt = all(JobRow, "SELECT * FROM job WHERE key = ? AND account = ?");
  const insertJob = all(
    Key,
    `INSERT INTO job (account, kind, delivery, title, people, retention_days, needed_by, state)
     VALUES (?, 'upload', ?, ?, ?, ?, ?, 'active') RETURNING key`,
  );
  const insertDownload = all(
    Key,
    `INSERT INTO job (account, kind, delivery, title, people, sender, folder, mount, version, state)
     VALUES (?, 'download', ?, ?, '[]', ?, ?, ?, ?, 'active')
     ON CONFLICT DO NOTHING RETURNING key`,
  );
  const forgetDone = run(
    "DELETE FROM job WHERE account = ? AND kind = 'download' AND delivery = ? AND state = 'done'",
  );
  const insertArrival = run("INSERT OR IGNORE INTO arrival (account, delivery) VALUES (?, ?)");
  const insertDownloadFile = run(
    "INSERT INTO download_file (job, id, path, size, listed_etag) VALUES (?, ?, ?, ?, ?)",
  );
  const setChanges = run("UPDATE job SET changes = ? WHERE key = ?");
  const savedOf = all(
    SavedFile,
    "SELECT path, etag FROM saved_file WHERE account = ? AND size = ?",
  );
  const rememberSaved = run(
    `INSERT OR REPLACE INTO saved_file
     SELECT job.account, file.target, file.size, file.etag
     FROM download_file file JOIN job ON job.key = file.job WHERE file.job = ? AND file.id = ?`,
  );
  const setReused = run(
    "UPDATE download_file SET bytes = size, etag = listed_etag, reused = 1 WHERE job = ? AND id = ?",
  );
  const beginBytes = run(
    "UPDATE download_file SET bytes = 0, etag = ?, reused = 0 WHERE job = ? AND id = ?",
  );
  const setBytes = run("UPDATE download_file SET bytes = ? WHERE job = ? AND id = ?");
  const setTemp = run("UPDATE download_file SET temp = ? WHERE job = ? AND id = ?");
  const setTarget = run("UPDATE download_file SET target = ? WHERE job = ? AND id = ?");
  const setSaved = run("UPDATE download_file SET state = 'saved' WHERE job = ? AND id = ?");
  const setReported = run("UPDATE download_file SET state = 'reported' WHERE job = ? AND id = ?");
  const restartDownload = run(
    "UPDATE download_file SET bytes = 0, etag = NULL, temp = NULL, target = NULL, reused = 0 WHERE job = ? AND id = ?",
  );
  // A report adds up every job, and a query for each was most of its time.
  const downloadTotals = all(
    Totals,
    `SELECT job, count(*) AS fileCount,
       coalesce(sum(size), 0) AS bytes,
       coalesce(sum(state <> 'pending'), 0) AS filesDone,
       coalesce(sum(CASE state WHEN 'pending' THEN bytes ELSE size END), 0) AS confirmed,
       coalesce(sum(size * reused), 0) AS skipped
     FROM download_file WHERE job IN (SELECT value FROM json_each(?)) GROUP BY job`,
  );
  const insertUpload = run(
    `INSERT INTO upload_file (job, id, path, source, size, modified_at, fingerprint, fingerprint_version, part_size)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const setState = run("UPDATE job SET state = ?, problem = ?, problem_file = ? WHERE key = ?");
  const setLate = run("UPDATE job SET late = ? WHERE key = ?");
  const setNeededBy = run("UPDATE job SET needed_by = ?, late = 0 WHERE key = ?");
  const ranks = all(Rank, "SELECT key, rank FROM job WHERE rank > 0");
  const remove = run("DELETE FROM job WHERE key = ?");
  const setLink = run("UPDATE job SET link = ? WHERE key = ?");
  const setObjectKey = run("UPDATE upload_file SET object_key = ? WHERE job = ? AND id = ?");
  const setUploadId = run("UPDATE upload_file SET upload_id = ? WHERE job = ? AND id = ?");
  const setFileState = run("UPDATE upload_file SET state = ? WHERE job = ? AND id = ?");
  const dropParts = run("DELETE FROM upload_part WHERE job = ? AND file = ?");
  const addPart = run(
    `INSERT OR REPLACE INTO upload_part (job, file, number, size, etag, copied)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const dropPart = run("DELETE FROM upload_part WHERE job = ? AND file = ? AND number = ?");
  // Keeps whether it was copied, which storage's list doesn't say.
  const keepPart = run(
    `INSERT INTO upload_part (job, file, number, size, etag) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT DO UPDATE SET size = excluded.size, etag = excluded.etag`,
  );
  const partsOf = all(
    Part,
    `SELECT number AS partNumber, size, etag FROM upload_part
     WHERE job = ? AND file = ? ORDER BY number`,
  );
  const uploadTotals = all(
    Totals,
    `SELECT job, count(*) AS fileCount,
       coalesce(sum(size), 0) AS bytes,
       coalesce(sum(state = 'complete'), 0) AS filesDone,
       coalesce(sum(CASE state WHEN 'complete' THEN size ELSE (
         SELECT coalesce(sum(part.size), 0) FROM upload_part part
         WHERE part.job = upload_file.job AND part.file = upload_file.id
       ) END), 0) AS confirmed,
       coalesce(sum((
         SELECT sum(part.size) FROM upload_part part
         WHERE part.job = upload_file.job AND part.file = upload_file.id AND part.copied = 1
       )), 0) AS skipped
     FROM upload_file WHERE job IN (SELECT value FROM json_each(?)) GROUP BY job`,
  );

  const insertSendFolder = all(
    Key,
    `INSERT INTO folder (account, kind, path, mount, connection, person, since)
     VALUES (?, 'send', ?, ?, ?, ?, 0) ON CONFLICT DO NOTHING RETURNING key`,
  );
  // Another folder for the same person keeps since, so what came in between still lands.
  const setLandFolder = run(
    `INSERT INTO folder (account, kind, path, mount, connection, person, since)
     VALUES (?, 'land', ?, ?, ?, ?, ?)
     ON CONFLICT (account, connection) WHERE kind = 'land'
     DO UPDATE SET path = excluded.path, mount = excluded.mount, state = 'active'`,
  );
  const folderAt = all(FolderRow, "SELECT * FROM folder WHERE key = ? AND account = ?");
  const landingFor = all(
    FolderRow,
    `SELECT * FROM folder WHERE account = ? AND kind = 'land' AND state = 'active'
       AND connection = ? AND since < ?
       AND NOT EXISTS (
         SELECT 1 FROM arrival WHERE arrival.account = folder.account AND delivery = ?
       )`,
  );
  const setFolderState = run("UPDATE folder SET state = ? WHERE key = ?");
  const insertItem = run(
    "INSERT INTO folder_item (folder, name, inode, state) VALUES (?, ?, ?, ?)",
  );
  // Only while its folder is active: a pause may have come first.
  const claimItem = all(
    Key,
    `UPDATE folder_item SET state = 'sent', stamp = ?, print = ? WHERE key = ? AND state = 'waiting'
       AND EXISTS (SELECT 1 FROM folder WHERE folder.key = folder_item.folder AND state = 'active')
     RETURNING key`,
  );
  const setItemJob = run("UPDATE folder_item SET job = ? WHERE key = ?");
  const setItemState = run("UPDATE folder_item SET state = ? WHERE key = ?");
  const releaseItem = run(
    "UPDATE folder_item SET state = ?, stamp = NULL, print = NULL, job = NULL WHERE job = ?",
  );
  const removeItem = run("DELETE FROM folder_item WHERE key = ?");
  const renameItem = run("UPDATE folder_item SET name = ?, state = 'sent' WHERE key = ?");
  const offerAs = run("UPDATE folder_item SET name = ?, state = 'offered' WHERE key = ?");
  const sentCount = all(
    Count,
    `SELECT count(*) AS count FROM folder_item LEFT JOIN job ON job.key = folder_item.job
     WHERE folder_item.folder = ? AND folder_item.state IN ('gone', 'sent')
       AND coalesce(job.state, 'done') = 'done'`,
  );

  const insertUploadJob = (
    account: UserId,
    delivery: DeliveryId,
    title: string,
    people: readonly Person[],
    retentionDays: RetentionDays,
    neededBy: number | null,
    files: readonly NewUploadFile[],
  ) => {
    const [job] = insertJob(
      account,
      delivery,
      title,
      encodeRecipients(people),
      retentionDays,
      neededBy,
    );
    if (job === undefined) {
      throw new Error("SQLite returned no key for a new job");
    }
    for (const { fingerprint, id, modifiedAt, path, size, source } of files) {
      insertUpload(
        job.key,
        id,
        path,
        source,
        size,
        modifiedAt,
        fingerprint.sha256,
        fingerprint.version,
        partSize(size),
      );
    }
    return job.key;
  };

  return {
    /** Undefined when this delivery is already on its way here. A finished one starts anew. */
    addDownload: (
      account: UserId,
      { id, senderName, title, version }: InboxDelivery,
      folder: string,
    ) =>
      atomically(() => {
        forgetDone(account, id);
        insertArrival(account, id);
        return insertDownload(account, id, title, senderName, folder, null, version)[0]?.key;
      }),
    addDownloads: (
      job: number,
      files: readonly InboxFile[],
      changes: typeof Changes.Type | null,
    ) => {
      atomically(() => {
        for (const { etag, id, path, size } of files) {
          insertDownloadFile(job, id, path, size, etag?.replaceAll('"', "") ?? null);
        }
        setChanges(changes === null ? null : encodeChanges(changes), job);
      });
    },
    /** `copied`: storage filled it from another delivery, so it wasn't sent. */
    addPart: ({ id, job }: UploadFile, { etag, partNumber, size }: ListedPart, copied: boolean) => {
      addPart(job, id, partNumber, size, etag, copied ? 1 : 0);
    },
    /** Stores a send folder. What is in it already waits for a person's choice. */
    addSendFolder: (
      account: UserId,
      { mount, path }: Pick<FolderRow, "mount" | "path">,
      { id, name }: Person,
      items: readonly { readonly inode: string | null; readonly name: string }[],
    ) => {
      atomically(() => {
        const [folder] = insertSendFolder(account, path, mount, id, name);
        if (folder !== undefined) {
          for (const item of items) {
            insertItem(folder.key, item.name, item.inode, "offered");
          }
        }
      });
    },
    addUpload: (...job: Parameters<typeof insertUploadJob>) =>
      atomically(() => insertUploadJob(...job)),
    /** Storage serves the whole object, so what was here of another one doesn't count. */
    beginBytes: ({ id, job }: DownloadFile, etag: string) => {
      beginBytes(etag, job, id);
    },
    /** Ends an unfinished job. If a send folder made it, `item` is what its item becomes. */
    cancel: (key: number, item: "offered" | "waiting") => {
      atomically(() => {
        releaseItem(item, key);
        setState("cancelling", null, null, key);
      });
    },
    /** Records what CreateDelivery answered. Its transfers keep the ids we chose. */
    created: (job: JobRow, delivery: Delivery) => {
      atomically(() => {
        setLink(delivery.link, job.key);
        for (const { id, objectKey } of delivery.transfers) {
          setObjectKey(objectKey, job.key, id);
        }
      });
    },
    downloads: all(DownloadFile, "SELECT * FROM download_file WHERE job = ? ORDER BY path"),
    /** Every account's, because they share this computer's disks. */
    everyFolder: all(FolderRow, "SELECT * FROM folder"),
    folder: (key: number, account: UserId): FolderRow | undefined => folderAt(key, account)[0],
    folders: all(FolderRow, "SELECT * FROM folder WHERE account = ? ORDER BY key"),
    /** Whether a job goes on by itself. Asked for each report, so it reads one row. */
    isWorking: (account: UserId) => working(account).length > 0,
    items: all(FolderItemRow, "SELECT * FROM folder_item WHERE folder = ? ORDER BY name"),
    job: (key: number, account: UserId): JobRow | undefined => jobAt(key, account)[0],
    jobs: (account: UserId) => jobsOf(account),
    /** Stores a download nobody asked for. Undefined when this delivery ever was one here. */
    land: (
      { account, mount, path }: FolderRow,
      { id, senderName, title, version }: InboxDelivery,
    ) =>
      atomically(() => {
        insertArrival(account, id);
        return insertDownload(account, id, title, senderName, path, mount, version)[0]?.key;
      }),
    /** The folder a new delivery lands in by itself, if there is one. */
    landing: (account: UserId, delivery: InboxDelivery): FolderRow | undefined =>
      landingFor(account, delivery.connectionId, delivery.createdAt.getTime(), delivery.id)[0],
    noticeItem: (folder: number, name: string, inode: string | null) => {
      insertItem(folder, name, inode, "waiting");
    },
    /** Something that wasn't sent has another name. A person chooses about it still. */
    offerAs: (key: number, name: string) => {
      offerAs(name, key);
    },
    /** Items that aren't sent, those that need a choice first. */
    openItems: all(
      FolderItemRow,
      `SELECT * FROM folder_item WHERE folder = ? AND state IN ('offered', 'waiting')
       ORDER BY state, name`,
    ),
    parts: partsOf,
    putFirst: run("UPDATE job SET rank = 1 + (SELECT max(rank) FROM job) WHERE key = ?"),
    ranks: () => new Map(ranks().map(({ key, rank }) => [key, rank])),
    remove: (key: number) => {
      remove(key);
    },
    /** Its files stay where they are, and its jobs carry on. */
    removeFolder: run("DELETE FROM folder WHERE key = ?"),
    removeItem,
    /** The item that was sent has this one's name now. */
    renameItem: (sent: FolderItemRow, renamed: FolderItemRow) => {
      atomically(() => {
        removeItem(renamed.key);
        renameItem(renamed.name, sent.key);
      });
    },
    /** Storage's own list replaces ours. */
    replaceParts: ({ id, job }: UploadFile, parts: readonly ListedPart[]) => {
      atomically(() => {
        const listed = new Set(parts.map(({ partNumber }) => partNumber));
        for (const { partNumber } of partsOf(job, id)) {
          if (!listed.has(partNumber)) {
            dropPart(job, id, partNumber);
          }
        }
        for (const { etag, partNumber, size } of parts) {
          keepPart(job, id, partNumber, size, etag);
        }
      });
    },
    /** Names the unfinished file. Random, so no sender can have a file waiting under it. */
    reserve: ({ id, job }: DownloadFile, folder: string) => {
      const temp = join(folder, `.tranzfer-${randomUUID()}.part`);
      setTemp(temp, job, id);
      return temp;
    },
    /** What was here of this file is gone or wrong. The next run starts it over. */
    restartDownload: ({ id, job }: DownloadFile) => {
      restartDownload(job, id);
    },
    /** Lets files storage lost begin again, never a whole object it changed. Only a person asks for this. */
    restartGone: run(
      "UPDATE upload_file SET state = 'uploading', upload_id = NULL WHERE job = ? AND state = 'gone' AND upload_id IS NOT NULL",
    ),
    /** Where this account's files with the same size and hash were saved. They may have changed since. */
    savedLike: (account: UserId, { listed_etag: etag, size }: DownloadFile) =>
      etag === null
        ? []
        : savedOf(account, size)
            .filter((saved) => comparable(saved.etag) === comparable(etag))
            .map(({ path }) => path),
    /** Marks an item sent and stores its job, both or neither. Undefined when it may not go now. */
    sendItem: (
      { account, connection, person }: FolderRow,
      item: FolderItemRow,
      { print, stamp }: { readonly print: string; readonly stamp: string },
      title: string,
      files: readonly NewUploadFile[],
    ) =>
      atomically(() => {
        if (claimItem(stamp, print, item.key).length === 0) {
          return;
        }
        const job = insertUploadJob(
          account,
          DeliveryId.make(randomUUID()),
          title,
          [{ id: connection, name: person }],
          defaultRetentionDays,
          null,
          files,
        );
        setItemJob(job, item.key);
        return job;
      }),
    sentCount: (folder: number) => sentCount(folder)[0]?.count ?? 0,
    setBytes: ({ id, job }: DownloadFile, bytes: number) => {
      setBytes(bytes, job, id);
    },
    setFileState: ({ id, job }: UploadFile, state: UploadFile["state"]) => {
      atomically(() => {
        setFileState(state, job, id);
        // A gone upload took its parts with it.
        if (state === "gone") {
          dropParts(job, id);
        }
      });
    },
    setFolderState: (key: number, state: FolderRow["state"]) => {
      setFolderState(state, key);
    },
    setItemState: (key: number, state: FolderItemRow["state"]) => {
      setItemState(state, key);
    },
    /** The one folder this person's deliveries land in. Only what comes after `since` does. */
    setLandFolder: (
      account: UserId,
      { mount, path }: Pick<FolderRow, "mount" | "path">,
      { id, name }: Person,
      since: number,
    ) => {
      setLandFolder(account, path, mount, id, name, since);
    },
    setLate: (key: number, late: boolean) => {
      setLate(late ? 1 : 0, key);
    },
    /** Another time is another question, so whether it is late starts over. */
    setNeededBy: (key: number, at: number | null) => {
      setNeededBy(at, key);
    },
    setReported: ({ id, job }: DownloadFile) => {
      setReported(job, id);
    },
    /** The unfinished file is a proven copy of one that was already here. */
    setReused: ({ id, job }: DownloadFile) => {
      setReused(job, id);
    },
    setSaved: ({ id, job }: DownloadFile) => {
      atomically(() => {
        setSaved(job, id);
        rememberSaved(job, id);
      });
    },
    setState: (key: number, state: Exclude<JobRow["state"], "stopped">) => {
      setState(state, null, null, key);
    },
    setTarget: ({ id, job }: DownloadFile, target: string) => {
      setTarget(target, job, id);
    },
    setUploadId: ({ id, job }: UploadFile, uploadId: string) => {
      setUploadId(uploadId, job, id);
    },
    stop: (key: number, problem: Problem, file: string | null) => {
      setState("stopped", problem, file, key);
    },
    totals: (jobs: readonly JobRow[]) => {
      const keys = JSON.stringify(jobs.map(({ key }) => key));
      const found = new Map(
        [...uploadTotals(keys), ...downloadTotals(keys)].map(({ job, ...totals }) => [job, totals]),
      );
      return jobs.map((job) => ({
        job,
        totals: found.get(job.key) ?? {
          bytes: 0,
          confirmed: 0,
          fileCount: 0,
          filesDone: 0,
          skipped: 0,
        },
      }));
    },
    uploads: all(UploadFile, "SELECT * FROM upload_file WHERE job = ? ORDER BY path"),
  };
};

/** The transfer tables. Each call is one synchronous, durable step. */
export class JobStore extends Context.Service<JobStore, ReturnType<typeof make>>()(
  "tranzfer/desktop/JobStore",
) {
  static readonly layer = Layer.effect(
    JobStore,
    Effect.map(LocalDatabase, ({ db }) => make(db)),
  );
}
