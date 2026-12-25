import type { DatabaseSync } from "node:sqlite";

import { DeliveryId, partSize, RetentionDays, TransferId, UserId } from "@tranzfer/contracts";
import type { Delivery } from "@tranzfer/contracts";
import type { ListedPart } from "@tranzfer/upload-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { Person, Problem } from "../shared/transfers";
import { LocalDatabase } from "./local-database";

const Recipients = Schema.fromJsonString(Schema.Array(Person));
const encodeRecipients = Schema.encodeSync(Recipients);

const JobRow = Schema.Struct({
  account: UserId,
  delivery: DeliveryId,
  key: Schema.Int,
  kind: Schema.Literals(["upload"]),
  link: Schema.NullOr(Schema.String),
  people: Recipients,
  problem: Schema.NullOr(Problem),
  problem_file: Schema.NullOr(Schema.String),
  retention_days: Schema.NullOr(RetentionDays),
  state: Schema.Literals(["active", "cancelling", "done", "paused", "stopped"]),
  title: Schema.String,
});
export type JobRow = typeof JobRow.Type;

const UploadFile = Schema.Struct({
  fingerprint: Schema.String,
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
});

const Key = Schema.Struct({ key: Schema.Int });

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
  const jobAt = all(JobRow, "SELECT * FROM job WHERE key = ? AND account = ?");
  const insertJob = all(
    Key,
    `INSERT INTO job (account, kind, delivery, title, people, retention_days, state)
     VALUES (?, 'upload', ?, ?, ?, ?, 'active') RETURNING key`,
  );
  const insertUpload = run(
    `INSERT INTO upload_file (job, id, path, source, size, modified_at, fingerprint, fingerprint_version, part_size)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const setState = run("UPDATE job SET state = ?, problem = ?, problem_file = ? WHERE key = ?");
  const remove = run("DELETE FROM job WHERE key = ?");
  const setLink = run("UPDATE job SET link = ? WHERE key = ?");
  const setObjectKey = run("UPDATE upload_file SET object_key = ? WHERE job = ? AND id = ?");
  const setUploadId = run("UPDATE upload_file SET upload_id = ? WHERE job = ? AND id = ?");
  const setFileState = run("UPDATE upload_file SET state = ? WHERE job = ? AND id = ?");
  const dropParts = run("DELETE FROM upload_part WHERE job = ? AND file = ?");
  const addPart = run(
    "INSERT OR REPLACE INTO upload_part (job, file, number, size, etag) VALUES (?, ?, ?, ?, ?)",
  );
  const totals = all(
    Totals,
    `SELECT count(*) AS fileCount,
       coalesce(sum(size), 0) AS bytes,
       coalesce(sum(state = 'complete'), 0) AS filesDone,
       coalesce(sum(CASE state WHEN 'complete' THEN size ELSE (
         SELECT coalesce(sum(part.size), 0) FROM upload_part part
         WHERE part.job = upload_file.job AND part.file = upload_file.id
       ) END), 0) AS confirmed
     FROM upload_file WHERE job = ?`,
  );

  return {
    addPart: ({ id, job }: UploadFile, { etag, partNumber, size }: ListedPart) => {
      addPart(job, id, partNumber, size, etag);
    },
    addUpload: (
      account: UserId,
      delivery: DeliveryId,
      title: string,
      people: readonly Person[],
      retentionDays: RetentionDays,
      files: readonly NewUploadFile[],
    ) =>
      atomically(() => {
        const [job] = insertJob(account, delivery, title, encodeRecipients(people), retentionDays);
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
      }),
    /** Records what CreateDelivery answered. Its transfers keep the ids we chose. */
    created: (job: JobRow, delivery: Delivery) => {
      atomically(() => {
        setLink(delivery.link, job.key);
        for (const { id, objectKey } of delivery.transfers) {
          setObjectKey(objectKey, job.key, id);
        }
      });
    },
    job: (key: number, account: UserId): JobRow | undefined => jobAt(key, account)[0],
    jobs: (account: UserId) => jobsOf(account),
    parts: all(
      Part,
      `SELECT number AS partNumber, size, etag FROM upload_part
       WHERE job = ? AND file = ? ORDER BY number`,
    ),
    remove: (key: number) => {
      remove(key);
    },
    /** Storage's own list replaces ours. */
    replaceParts: ({ id, job }: UploadFile, parts: readonly ListedPart[]) => {
      atomically(() => {
        dropParts(job, id);
        for (const { etag, partNumber, size } of parts) {
          addPart(job, id, partNumber, size, etag);
        }
      });
    },
    /** Lets files storage lost begin again. Only a person asks for this. */
    restartGone: run(
      "UPDATE upload_file SET state = 'uploading', upload_id = NULL WHERE job = ? AND state = 'gone'",
    ),
    setFileState: ({ id, job }: UploadFile, state: UploadFile["state"]) => {
      atomically(() => {
        setFileState(state, job, id);
        // A gone upload took its parts with it.
        if (state === "gone") {
          dropParts(job, id);
        }
      });
    },
    setState: (key: number, state: Exclude<JobRow["state"], "stopped">) => {
      setState(state, null, null, key);
    },
    setUploadId: ({ id, job }: UploadFile, uploadId: string) => {
      setUploadId(uploadId, job, id);
    },
    stop: (key: number, problem: Problem, file: string | null) => {
      setState("stopped", problem, file, key);
    },
    totals: (key: number) =>
      totals(key)[0] ?? { bytes: 0, confirmed: 0, fileCount: 0, filesDone: 0 },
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
