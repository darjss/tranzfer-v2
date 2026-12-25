import { DatabaseSync } from "node:sqlite";

import { Principal } from "@tranzfer/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// One entry per schema version, applied in order. user_version counts how many
// this file has. Never edit an entry that shipped; add the next one.
const migrations = [
  `CREATE TABLE account (
     only INTEGER PRIMARY KEY CHECK (only = 1),
     id TEXT NOT NULL,
     email TEXT NOT NULL,
     name TEXT NOT NULL,
     image TEXT
   ) STRICT`,
  // A job is one delivery on its way for one account. Its rows are written
  // before the request they describe, so a process that dies on any line leaves
  // enough to continue. upload_part is a cache of what storage confirmed.
  `CREATE TABLE job (
     key INTEGER PRIMARY KEY,
     account TEXT NOT NULL,
     kind TEXT NOT NULL,
     delivery TEXT NOT NULL,
     title TEXT NOT NULL,
     people TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('active', 'cancelling', 'done', 'paused', 'stopped')),
     problem TEXT,
     problem_file TEXT,
     retention_days INTEGER,
     link TEXT,
     UNIQUE (account, kind, delivery)
   ) STRICT;
   CREATE TABLE upload_file (
     job INTEGER NOT NULL REFERENCES job ON DELETE CASCADE,
     id TEXT NOT NULL,
     path TEXT NOT NULL,
     source TEXT NOT NULL,
     size INTEGER NOT NULL,
     modified_at INTEGER NOT NULL,
     fingerprint TEXT NOT NULL,
     fingerprint_version INTEGER NOT NULL,
     part_size INTEGER NOT NULL,
     object_key TEXT,
     upload_id TEXT,
     state TEXT NOT NULL DEFAULT 'uploading'
       CHECK (state IN ('uploading', 'completing', 'complete', 'gone')),
     PRIMARY KEY (job, id)
   ) STRICT, WITHOUT ROWID;
   CREATE TABLE upload_part (
     job INTEGER NOT NULL,
     file TEXT NOT NULL,
     number INTEGER NOT NULL,
     size INTEGER NOT NULL,
     etag TEXT NOT NULL,
     PRIMARY KEY (job, file, number),
     FOREIGN KEY (job, file) REFERENCES upload_file (job, id) ON DELETE CASCADE
   ) STRICT, WITHOUT ROWID`,
  // bytes counts only what was flushed to the disk. temp is the unfinished
  // file's random name, stored before the file exists, and target each name
  // tried for the finished one, stored before the try. So a file is only ever
  // continued or taken for ours on the word of its own row.
  `ALTER TABLE job ADD COLUMN folder TEXT;
   ALTER TABLE job ADD COLUMN sender TEXT;
   CREATE TABLE download_file (
     job INTEGER NOT NULL REFERENCES job ON DELETE CASCADE,
     id TEXT NOT NULL,
     path TEXT NOT NULL,
     size INTEGER NOT NULL,
     etag TEXT,
     bytes INTEGER NOT NULL DEFAULT 0,
     temp TEXT,
     target TEXT,
     state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'saved', 'reported')),
     PRIMARY KEY (job, id)
   ) STRICT, WITHOUT ROWID`,
  // copied marks a part storage filled from another delivery, and reused a file
  // that was copied from one already here. listed_etag is what the server says
  // a file must hash to. saved_file is where each saved file went. It outlives
  // the job, which a person may take off the list before the next version comes.
  `ALTER TABLE upload_part ADD COLUMN copied INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE job ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE job ADD COLUMN changes TEXT;
   ALTER TABLE download_file ADD COLUMN listed_etag TEXT;
   ALTER TABLE download_file ADD COLUMN reused INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE saved_file (
     account TEXT NOT NULL,
     path TEXT NOT NULL,
     size INTEGER NOT NULL,
     etag TEXT NOT NULL,
     PRIMARY KEY (account, path)
   ) STRICT, WITHOUT ROWID;
   CREATE INDEX saved_file_size ON saved_file (account, size);
   INSERT OR REPLACE INTO saved_file
     SELECT job.account, file.target, file.size, file.etag
     FROM download_file file JOIN job ON job.key = file.job
     WHERE file.state <> 'pending' AND file.target IS NOT NULL AND file.etag IS NOT NULL`,
  // A folder is a rule for one connection: what is put in it is sent, or what
  // they send lands in it. mount is where its disk was, so a disk that is out
  // is never read as an empty folder. since is the newest delivery the inbox had
  // when the rule was made, by the server's clock. An item is one name in a send
  // folder. stamp and print say which files it was sent as, by date and by content,
  // and inode finds one that got another name before anybody chose. arrival has every delivery that
  // was ever a download here, so none lands by itself a second time.
  `ALTER TABLE job ADD COLUMN mount TEXT;
   CREATE TABLE folder (
     key INTEGER PRIMARY KEY AUTOINCREMENT,
     account TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('land', 'send')),
     path TEXT NOT NULL,
     mount TEXT NOT NULL,
     connection TEXT NOT NULL,
     person TEXT NOT NULL,
     since INTEGER NOT NULL,
     state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disconnected', 'paused'))
   ) STRICT;
   CREATE UNIQUE INDEX folder_land ON folder (account, connection) WHERE kind = 'land';
   CREATE UNIQUE INDEX folder_send ON folder (account, connection, path) WHERE kind = 'send';
   CREATE TABLE folder_item (
     key INTEGER PRIMARY KEY AUTOINCREMENT,
     folder INTEGER NOT NULL REFERENCES folder ON DELETE CASCADE,
     name TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('gone', 'left', 'offered', 'sent', 'waiting')),
     inode TEXT,
     stamp TEXT,
     print TEXT,
     job INTEGER REFERENCES job ON DELETE SET NULL,
     UNIQUE (folder, name)
   ) STRICT;
   CREATE INDEX folder_item_job ON folder_item (job);
   CREATE TABLE arrival (
     account TEXT NOT NULL,
     delivery TEXT NOT NULL,
     PRIMARY KEY (account, delivery)
   ) STRICT, WITHOUT ROWID;
   INSERT INTO arrival SELECT account, delivery FROM job WHERE kind = 'download'`,
  // late remembers that the person was told, and rank is above 0 for a job
  // somebody put first. The limits are this computer's, whoever is signed in,
  // and the speeds are what its line did last, in bytes per second.
  `ALTER TABLE job ADD COLUMN needed_by INTEGER;
   ALTER TABLE job ADD COLUMN late INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE job ADD COLUMN rank INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE pace (
     only INTEGER PRIMARY KEY CHECK (only = 1),
     hours_from INTEGER,
     hours_to INTEGER,
     overnight INTEGER NOT NULL DEFAULT 0,
     receive_mbps REAL,
     receive_speed REAL,
     receive_speed_at INTEGER,
     send_mbps REAL,
     send_speed REAL,
     send_speed_at INTEGER
   ) STRICT;
   INSERT INTO pace (only) VALUES (1)`,
];

const decodePrincipal = Schema.decodeUnknownEffect(Principal);
const UserVersion = Schema.Struct({ user_version: Schema.Int });

const migrate = (db: DatabaseSync) => {
  const { user_version: version } = Schema.decodeUnknownSync(UserVersion)(
    db.prepare("PRAGMA user_version").get(),
  );
  if (version > migrations.length) {
    throw new Error(
      `The local database is version ${version}; this app knows ${migrations.length}`,
    );
  }
  for (const [index, statement] of migrations.entries()) {
    if (index >= version) {
      db.exec(`BEGIN IMMEDIATE; ${statement}; PRAGMA user_version = ${index + 1}; COMMIT`);
    }
  }
  return migrations.length;
};

/**
 * The engine's own SQLite file, which nothing else opens. A failure here is a
 * defect: the engine exits and main restarts it.
 */
export class LocalDatabase extends Context.Service<
  LocalDatabase,
  {
    readonly account: Effect.Effect<Option.Option<Principal>>;
    /** For the job store (job-store.ts), which owns the transfer tables. */
    readonly db: DatabaseSync;
    readonly forget: Effect.Effect<void>;
    readonly remember: (principal: Principal) => Effect.Effect<void>;
    readonly schemaVersion: number;
  }
>()("tranzfer/desktop/LocalDatabase") {
  static readonly layer = (file: string) =>
    Layer.effect(
      LocalDatabase,
      Effect.gen(function* localDatabase() {
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (open) =>
            Effect.sync(() => {
              open.close();
            }),
        );
        db.exec("PRAGMA journal_mode = WAL");
        const schemaVersion = migrate(db);
        const read = db.prepare("SELECT id, email, name, image FROM account");
        const write = db.prepare(
          "INSERT OR REPLACE INTO account (only, id, email, name, image) VALUES (1, ?, ?, ?, ?)",
        );
        const remove = db.prepare("DELETE FROM account");
        return LocalDatabase.of({
          account: Effect.suspend(() =>
            Option.match(Option.fromNullishOr(read.get()), {
              onNone: () => Effect.succeedNone,
              onSome: (row) => Effect.asSome(Effect.orDie(decodePrincipal(row))),
            }),
          ),
          db,
          forget: Effect.sync(() => {
            remove.run();
          }),
          remember: ({ email, id, image, name }) =>
            Effect.sync(() => {
              write.run(id, email, name, image);
            }),
          schemaVersion,
        });
      }),
    );
}
