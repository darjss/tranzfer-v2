import { afterEach, describe, expect, it } from "@effect/vitest";
import { assertBudget, captureArtifact } from "@solidjs/diagnostics";
import "@solidjs/diagnostics/vitest";
import { cleanup, fireEvent, render, screen, within } from "@solidjs/testing-library";
import {
  Api,
  Authenticated,
  CurrentPrincipal,
  LinkExpired,
  LinkLocked,
  DeliveryId,
  LinkNotFound,
  LinkToken,
  TransferId,
  UnlockToken,
  UserId,
  WrongPassword,
} from "@tranzfer/contracts";
import type { LinkAsk, SharedDelivery } from "@tranzfer/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as RpcTest from "effect/rpc/RpcTest";
import { flush } from "solid-js";
import { vi } from "vite-plus/test";

import { ApiClient } from "../api/client";
import { RuntimeContext } from "../api/solid-effect";
import { Uploads } from "../uploads/uploads";
import type { Folder, Remembered, SavedFile } from "./save-folder";
import { LinkPage } from "../routes/d/[token]";
import { Previews, previewKind } from "./Previews";
import { SaveAll } from "./SaveAll";
import { Unlock } from "./Unlock";

// jsdom has no IndexedDB. This remembers what a save did across renders, like a reload.
const remembered = vi.hoisted(() => new Map<string, Remembered>());
vi.mock("idb-keyval", () => ({
  createStore: () => undefined,
  get: async (key: string) => await Promise.resolve(remembered.get(key)),
  set: async (key: string, value: Remembered) => {
    await Promise.resolve(remembered.set(key, value));
  },
}));

const source = new Map([
  ["Card/A001/clip1.mov", 3000],
  ["Card/A001/clip2.mov", 5000],
  ["Card/B002/clip3.mov", 4000],
  ["notes.txt", 10],
]);
const bytesOf = (path: string) =>
  Uint8Array.from({ length: source.get(path) ?? 0 }, (_, index) => (index * 7 + path.length) % 251);

// Without a stored hash nothing on disk can be proven to be this file.
const sharedFile = (path: string, size: number) => ({
  etag: null,
  path,
  size,
  url: `https://r2.test/${path}`,
});

const SHARED_ID = DeliveryId.make(crypto.randomUUID());
const delivery: SharedDelivery = {
  changes: null,
  deliveryId: SHARED_ID,
  expiresAt: new Date("2026-10-12T08:00:00Z"),
  files: [...source].map(([path, size]) => sharedFile(path, size)),
  note: "",
  senderName: "Sender",
  title: "Card",
  version: 1,
};

// The picked folder, in memory. Writes land only on close(), like Chromium's
// swap file.
const makeDisk = () => {
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>();
  const fileAt = (path: string): SavedFile => ({
    createWritable: async ({ keepExistingData }) => {
      let swap = keepExistingData ? Uint8Array.from(files.get(path) ?? []) : new Uint8Array();
      let at = 0;
      return await Promise.resolve({
        close: async () => {
          await Promise.resolve(files.set(path, swap));
        },
        seek: async (position: number) => {
          at = await Promise.resolve(position);
        },
        write: async (view: ArrayBufferView) => {
          const data = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
          const next = new Uint8Array(Math.max(swap.length, at + data.length));
          next.set(swap);
          next.set(data, at);
          swap = next;
          at = await Promise.resolve(at + data.length);
        },
      });
    },
    getFile: async () => await Promise.resolve(new Blob([Uint8Array.from(files.get(path) ?? [])])),
  });
  const folderAt = (prefix: string, name: string): Folder => ({
    getDirectoryHandle: async (child) => {
      folders.add(`${prefix}${child}`);
      return await Promise.resolve(folderAt(`${prefix}${child}/`, child));
    },
    getFileHandle: async (child) => {
      // Names differ by case only on Linux; macOS and Windows open the same file.
      const wanted = `${prefix}${child}`;
      const path =
        [...files.keys()].find((known) => known.toLowerCase() === wanted.toLowerCase()) ?? wanted;
      files.set(path, files.get(path) ?? new Uint8Array());
      return await Promise.resolve(fileAt(path));
    },
    isSameEntry: async (other) => await Promise.resolve(other === root),
    name,
  });
  const root = folderAt("", "Recipient");
  return { files, folders, root };
};

// A link with a password: the right one trades for this unlock, and only it opens the link.
const UNLOCK = UnlockToken.make("unlock-token");
const TOKEN = LinkToken.make("token");

// The same delivery in a named person's inbox, where a transfer id stands for a file.
const inboxFiles = delivery.files.map(({ path, size }) => ({
  etag: null,
  id: TransferId.make(crypto.randomUUID()),
  path,
  saved: false,
  size,
}));
const inboxPath = (id: TransferId) => inboxFiles.find((file) => file.id === id)?.path ?? "";

const makeWorld = (
  options: {
    locked?: boolean;
    // What the link opens to, for a link its sender may have revived.
    shared?: () => Effect.Effect<SharedDelivery, LinkExpired | LinkNotFound>;
  } = {},
) => {
  const asked: LinkAsk[] = [];
  const reports: string[] = [];
  // The unlock each call carried, in order.
  const opens: (string | undefined)[] = [];
  const reportUnlocks: (string | undefined)[] = [];
  // The files the inbox signed, in order.
  const signs: string[] = [];
  const api = Layer.effect(ApiClient, RpcTest.makeClient(Api)).pipe(
    Layer.provide(
      Api.toLayer(
        Api.of({
          AcceptConnection: () => Effect.die("unused"),
          AskForLink: (input) =>
            Effect.sync(() => {
              asked.push(input);
              return { full: input.name === "Late", willEmail: input.email !== null };
            }),
          BlockConnection: () => Effect.die("unused"),
          CancelDelivery: () => Effect.die("unused"),
          ClearDeliveries: () => Effect.die("unused"),
          CloseFileRequest: () => Effect.die("unused"),
          CreateDelivery: () => Effect.die("unused"),
          CreateFileRequest: () => Effect.die("unused"),
          CreateRequestUpload: () => Effect.die("unused"),
          DismissAsks: () => Effect.die("unused"),
          FinalizeRequestTransfer: () => Effect.die("unused"),
          FinalizeTransfer: () => Effect.die("unused"),
          GetBilling: () => Effect.die("unused"),
          GetMe: () => Effect.die("unused"),
          HideInboxDelivery: () => Effect.die("unused"),
          InviteConnection: () => Effect.die("unused"),
          JoinInterest: () => Effect.die("unused"),
          ListConnections: () => Effect.die("unused"),
          ListDeliveries: () => Effect.die("unused"),
          ListDeliveryEmails: () => Effect.die("unused"),
          ListFileRequests: () => Effect.succeed([]),
          ListInbox: () => Effect.succeed([]),
          ListInboxChanges: () => Effect.succeed(null),
          ListInboxFiles: () => Effect.succeed(inboxFiles),
          ListSentFiles: () => Effect.die("unused"),
          ListStored: () => Effect.die("unused"),
          OpenBillingPortal: () => Effect.die("unused"),
          OpenFileRequest: () => Effect.die("unused"),
          OpenLink: ({ unlock }) =>
            Effect.gen(function* fakeOpen() {
              opens.push(unlock);
              if (options.locked === true && unlock !== UNLOCK) {
                return yield* new LinkLocked({ senderName: "Sender" });
              }
              return options.shared === undefined ? delivery : yield* options.shared();
            }),
          RedeemCode: () => Effect.die("unused"),
          RemoveConnection: () => Effect.die("unused"),
          ReportDownload: ({ event, path, unlock }) =>
            Effect.sync(() => {
              reports.push(`${event} ${path}`);
              reportUnlocks.push(unlock);
            }),
          ReportInboxDownload: ({ event, transferId }) =>
            Effect.sync(() => {
              reports.push(`${event} ${inboxPath(transferId)}`);
            }),
          RequestUploads: () => Effect.die("unused"),
          SendDeliveryEmail: () => Effect.die("unused"),
          SetLinkPassword: () => Effect.die("unused"),
          SignCopy: () => Effect.die("unused"),
          SignInboxDownload: ({ transferId }) =>
            Effect.sync(() => {
              const path = inboxPath(transferId);
              signs.push(path);
              return {
                expiresAt: new Date("2026-10-12T08:00:00Z"),
                headers: {},
                url: `https://r2.test/${path}`,
              };
            }),
          SignRequestUpload: () => Effect.die("unused"),
          SignUpload: () => Effect.die("unused"),
          StartCheckout: () => Effect.die("unused"),
          UnblockConnection: () => Effect.die("unused"),
          UnlockLink: ({ password }) =>
            password === "right one"
              ? Effect.succeed({ expiresAt: new Date("2026-10-13T08:00:00Z"), unlock: UNLOCK })
              : Effect.fail(new WrongPassword()),
          UpdateDelivery: () => Effect.die("unused"),
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        Authenticated,
        Authenticated.of((effect) =>
          effect.pipe(
            Effect.provideService(CurrentPrincipal, {
              email: "s@test",
              id: UserId.make("s"),
              image: null,
              name: "Sender",
            }),
          ),
        ),
      ),
    ),
  );
  const uploads = Layer.succeed(
    Uploads,
    Uploads.of({
      cancel: () => Effect.die("unused"),
      recoverRequest: () => Effect.succeed([]),
      restore: () => Effect.void,
      resume: () => Effect.succeed([]),
      retry: () => Effect.die("unused"),
      send: () => Effect.die("unused"),
      sendToRequest: () => Effect.die("unused"),
    }),
  );
  const request = Layer.succeed(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(new Request("http://test/rpc")),
  );
  return {
    asked,
    opens,
    reportUnlocks,
    reports,
    runtime: ManagedRuntime.make(Layer.mergeAll(api, uploads).pipe(Layer.provide(request))),
    signs,
  };
};

afterEach(() => {
  cleanup();
  remembered.clear();
  vi.restoreAllMocks();
  window.showDirectoryPicker = undefined;
});

describe("SaveAll", () => {
  // A link without a password saves as it always did; with one, every call
  // carries the page's unlock. From an inbox it signs by transfer id, and only
  // the files it still needs.
  it.each([
    { locked: false, unlock: undefined, viaLink: true },
    { locked: true, unlock: UNLOCK, viaLink: true },
    { locked: true, unlock: undefined, viaLink: false },
  ])(
    "fills a picked folder, skipping finished files and resuming partial ones (locked: $locked, via the link: $viaLink)",
    async ({ locked, unlock, viaLink }) => {
      const disk = makeDisk();
      // A reload left clip1 whole and clip2 two thousand bytes in.
      disk.files.set("Card/A001/clip1.mov", bytesOf("Card/A001/clip1.mov"));
      disk.files.set("Card/A001/clip2.mov", bytesOf("Card/A001/clip2.mov").slice(0, 2000));
      const deliveryId = DeliveryId.make(crypto.randomUUID());
      remembered.set(viaLink ? SHARED_ID : deliveryId, {
        names: new Map([...source.keys()].map((path) => [path, path])),
        root: disk.root,
      });
      window.showDirectoryPicker = async () => await Promise.resolve(disk.root);
      const ranges = new Map<string, string | null>();
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const path = new Request(input).url.replace("https://r2.test/", "");
        const range = new Headers(init?.headers).get("range");
        ranges.set(path, range);
        const from = range === null ? 0 : Number(range.replace("bytes=", "").replace("-", ""));
        return await Promise.resolve(
          new Response(bytesOf(path).slice(from), { status: range === null ? 200 : 206 }),
        );
      });
      const { opens, reports, reportUnlocks, runtime, signs } = makeWorld({ locked });
      render(() => (
        <RuntimeContext value={runtime}>
          <SaveAll
            access={
              viaLink ? { deliveryId: SHARED_ID, link: { token: TOKEN, unlock } } : { deliveryId }
            }
            delivery={delivery}
          />
        </RuntimeContext>
      ));

      const { artifact } = await captureArtifact(
        async () => {
          screen.getByRole("button", { name: "Download all" }).click();
          // ByRole skips hidden panes, so this waits for the done pane to show.
          expect(await screen.findByRole("status")).toHaveTextContent(
            "All 4 files are in Recipient.",
          );
        },
        { scenario: "save-all" },
      );

      flush();
      expect(Object.fromEntries(disk.files)).toEqual(
        Object.fromEntries([...source.keys()].map((path) => [path, bytesOf(path)])),
      );
      expect([...disk.folders].toSorted()).toEqual(["Card", "Card/A001", "Card/B002"]);
      // The whole file is never asked for again; the partial one continues.
      expect(Object.fromEntries(ranges)).toEqual({
        "Card/A001/clip2.mov": "bytes=2000-",
        "Card/B002/clip3.mov": null,
        "notes.txt": null,
      });
      // The sender hears each file start and finish, the skipped one included.
      await vi.waitFor(() => {
        expect(reports.toSorted()).toEqual(
          [...source.keys()].flatMap((path) => [`saved ${path}`, `started ${path}`]).toSorted(),
        );
      });
      expect(new Set(opens)).toEqual(new Set(viaLink ? [unlock] : []));
      expect(new Set(reportUnlocks)).toEqual(new Set(viaLink ? [unlock] : []));
      expect(signs.toSorted()).toEqual(viaLink ? [] : [...ranges.keys()].toSorted());
      expect(artifact).toHaveNoDiagnostics();
      // Idle to saving to done flips the three panes' hidden bindings. Every progress report
      // (start and end of each file) re-runs only the counts, the current path
      // and the bar: 28 runs, plus room for one throttled byte report.
      assertBudget(artifact, { maxReruns: 32, maxWastedRuns: 0 });
      await runtime.dispose();
    },
  );

  // Ways a second delivery could spoil files already in the folder: a same-size
  // file counts as saved, a shorter one gets the new bytes appended, a longer
  // one is overwritten, and two names differing only by case share one file.
  it("never touches files another delivery left in the folder", async () => {
    const disk = makeDisk();
    const theirs = new Map([
      ["Card/A001/clip1.mov", new Uint8Array(3000).fill(1)],
      ["Card/A001/clip2.mov", new Uint8Array(2000).fill(2)],
      ["Card/B002/clip3.mov", new Uint8Array(9000).fill(3)],
      ["NOTES.txt", new Uint8Array(10).fill(4)],
    ]);
    for (const [path, content] of theirs) {
      disk.files.set(path, content);
    }
    window.showDirectoryPicker = async () => await Promise.resolve(disk.root);
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new Request(input).url.replace("https://r2.test/", "");
      asked.push(`${path} ${new Headers(init?.headers).get("range") ?? "whole"}`);
      return await Promise.resolve(new Response(bytesOf(path)));
    });
    const { runtime } = makeWorld();
    const access = { deliveryId: DeliveryId.make(crypto.randomUUID()) };
    const save = async () => {
      render(() => (
        <RuntimeContext value={runtime}>
          <SaveAll access={access} delivery={delivery} />
        </RuntimeContext>
      ));
      screen.getByRole("button", { name: "Download all" }).click();
      expect(await screen.findByRole("status")).toHaveTextContent("All 4 files are in Recipient.");
      cleanup();
    };
    const expected = Object.fromEntries([
      ...theirs,
      ["Card/A001/clip1 (2).mov", bytesOf("Card/A001/clip1.mov")],
      ["Card/A001/clip2 (2).mov", bytesOf("Card/A001/clip2.mov")],
      ["Card/B002/clip3 (2).mov", bytesOf("Card/B002/clip3.mov")],
      ["notes (2).txt", bytesOf("notes.txt")],
    ]);
    await save();
    expect(Object.fromEntries(disk.files)).toEqual(expected);
    expect(asked.toSorted()).toEqual([...source.keys()].map((path) => `${path} whole`).toSorted());

    // Saving the same delivery again finds its own copies and fetches nothing.
    await save();
    expect(Object.fromEntries(disk.files)).toEqual(expected);
    expect(asked).toHaveLength(source.size);
    await runtime.dispose();
  });

  // Ways a revived link could mix old and new bytes: a full-size old file
  // counts as saved, a half-saved one gets the new file's tail, and a save
  // that is running when the files change carries on with the new URLs.
  it("never continues a file saved before the link was revived", async () => {
    const disk = makeDisk();
    const old = new Map([
      ["Card/A001/clip1.mov", new Uint8Array(3000).fill(1)],
      ["Card/A001/clip2.mov", new Uint8Array(2000).fill(2)],
    ]);
    for (const [path, content] of old) {
      disk.files.set(path, content);
    }
    remembered.set(SHARED_ID, {
      names: new Map([...source.keys()].map((path) => [path, path])),
      root: disk.root,
    });
    window.showDirectoryPicker = async () => await Promise.resolve(disk.root);
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input) =>
        await Promise.resolve(
          new Response(bytesOf(new Request(input).url.replace("https://r2.test/", ""))),
        ),
    );
    const revived = { ...delivery, deliveryId: DeliveryId.make(crypto.randomUUID()) };
    const { runtime } = makeWorld({ shared: () => Effect.succeed(revived) });
    render(() => (
      <RuntimeContext value={runtime}>
        <SaveAll
          access={{ deliveryId: revived.deliveryId, link: { token: TOKEN } }}
          delivery={revived}
        />
      </RuntimeContext>
    ));
    screen.getByRole("button", { name: "Download all" }).click();
    expect(await screen.findByRole("status")).toHaveTextContent("All 4 files are in Recipient.");
    expect(Object.fromEntries(disk.files)).toEqual(
      Object.fromEntries([
        ...old,
        ["Card/A001/clip1 (2).mov", bytesOf("Card/A001/clip1.mov")],
        ["Card/A001/clip2 (2).mov", bytesOf("Card/A001/clip2.mov")],
        ["Card/B002/clip3.mov", bytesOf("Card/B002/clip3.mov")],
        ["notes.txt", bytesOf("notes.txt")],
      ]),
    );
    await runtime.dispose();
  });

  it("stops a running save when the link is revived under it", async () => {
    const disk = makeDisk();
    window.showDirectoryPicker = async () => await Promise.resolve(disk.root);
    // The old objects are gone, so the save opens the link again for fresh URLs.
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => await Promise.resolve(new Response("", { status: 404 })));
    let served = delivery;
    const { runtime } = makeWorld({
      shared: () =>
        Effect.sync(() => {
          const now = served;
          served = { ...delivery, deliveryId: DeliveryId.make(crypto.randomUUID()) };
          return now;
        }),
    });
    render(() => (
      <RuntimeContext value={runtime}>
        <SaveAll access={{ deliveryId: SHARED_ID, link: { token: TOKEN } }} delivery={delivery} />
      </RuntimeContext>
    ));
    screen.getByRole("button", { name: "Download all" }).click();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The sender sent a new version since you opened this page.",
    );
    expect(fetched.mock.calls.length).toBeLessThanOrEqual(3);
    expect([...disk.files.values()].every((content) => content.length === 0)).toBe(true);
    await runtime.dispose();
  });

  // Ways a new version could cost bytes or files: a proven copy downloads
  // again, a file of the same size counts as proven, one storage can't vouch
  // for is trusted, or an older file is written over.
  it("saves a new version beside the last one, downloading only what isn't proven to be there", async () => {
    // Stands in for the hashing worker: here an ETag is the path whose bytes it names.
    vi.stubGlobal(
      "Worker",
      class extends EventTarget {
        postMessage({ etag, file }: { etag: string; file: Blob }) {
          void file.arrayBuffer().then((held) => {
            const ok = String(new Uint8Array(held)) === String(bytesOf(etag));
            this.dispatchEvent(new MessageEvent("message", { data: { ok } }));
          });
        }
        terminate() {}
      },
    );
    const disk = makeDisk();
    const older = new Map([
      ["Card/A001/clip1.mov", bytesOf("Card/A001/clip1.mov")],
      ["Card/A001/clip2.mov", new Uint8Array(5000).fill(2)],
      ["Card/B002/clip3.mov", bytesOf("Card/B002/clip3.mov")],
      ["Card/gone.mov", new Uint8Array(3).fill(3)],
      ["notes.txt", bytesOf("notes.txt")],
    ]);
    for (const [path, content] of older) {
      disk.files.set(path, content);
    }
    window.showDirectoryPicker = async () => await Promise.resolve(disk.root);
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = new Request(input).url.replace("https://r2.test/", "");
      asked.push(path);
      return await Promise.resolve(new Response(bytesOf(path)));
    });
    const next: SharedDelivery = {
      ...delivery,
      changes: { added: [], changed: ["Card/A001/clip2.mov"], removed: ["Card/gone.mov"] },
      files: delivery.files.map((file) => ({
        ...file,
        etag: file.path === "Card/B002/clip3.mov" ? null : file.path,
      })),
      version: 2,
    };
    const { reports, runtime } = makeWorld({ shared: () => Effect.succeed(next) });
    render(() => (
      <RuntimeContext value={runtime}>
        <LinkPage token={TOKEN} />
      </RuntimeContext>
    ));
    expect(await screen.findByRole("heading", { name: "Version 2" })).toBeInTheDocument();
    expect(
      screen.getByText("Since version 1: 1 changed, 1 removed, 3 unchanged."),
    ).toBeInTheDocument();
    expect(screen.getByText("Card/gone.mov")).toBeInTheDocument();

    screen.getByRole("button", { name: "Download all" }).click();
    expect(await screen.findByRole("status")).toHaveTextContent("All 4 files are in Recipient.");
    expect(screen.getByText(/^2 files were already there/u)).toBeVisible();
    expect(asked.toSorted()).toEqual(["Card/A001/clip2.mov", "Card/B002/clip3.mov"]);
    expect(Object.fromEntries(disk.files)).toEqual(
      Object.fromEntries([
        ...older,
        ["Card/A001/clip2 (2).mov", bytesOf("Card/A001/clip2.mov")],
        ["Card/B002/clip3 (2).mov", bytesOf("Card/B002/clip3.mov")],
      ]),
    );
    // Files this save didn't write are never its to continue or write over.
    expect([...(remembered.get(SHARED_ID)?.names.keys() ?? [])].toSorted()).toEqual([
      "Card/A001/clip2.mov",
      "Card/B002/clip3.mov",
    ]);
    // The sender hears about the whole version, not only what was fetched.
    await vi.waitFor(() => {
      expect(reports.filter((line) => line.startsWith("saved"))).toHaveLength(4);
    });
    vi.unstubAllGlobals();
    await runtime.dispose();
  });

  it("a click on a page the link has moved on from shows the new version, not its file", async () => {
    let served = delivery;
    const { reports, runtime } = makeWorld({ shared: () => Effect.sync(() => served) });
    render(() => (
      <RuntimeContext value={runtime}>
        <LinkPage token={TOKEN} />
      </RuntimeContext>
    ));
    const old = await screen.findByRole("link", { name: /Download notes\.txt/u });
    served = {
      ...delivery,
      changes: { added: ["credits.txt"], changed: [], removed: [] },
      deliveryId: DeliveryId.make(crypto.randomUUID()),
      files: [...delivery.files, sharedFile("credits.txt", 5)],
      version: 2,
    };
    fireEvent.click(old);
    expect(await screen.findByRole("link", { name: /Download credits\.txt/u })).toBeInTheDocument();
    expect(reports).toEqual([]);
    await runtime.dispose();
  });

  it("an expired link takes a request, and a dead one offers nothing", async () => {
    const expired = new LinkExpired({
      expiredAt: new Date("2026-10-12T08:00:00Z"),
      senderName: "Sam",
      title: "Wedding",
    });
    const { asked, runtime } = makeWorld({ shared: () => Effect.fail(expired) });
    render(() => (
      <RuntimeContext value={runtime}>
        <LinkPage token={TOKEN} />
      </RuntimeContext>
    ));
    const { artifact } = await captureArtifact(
      async () => {
        expect(await screen.findByRole("heading", { name: "Wedding" })).toBeInTheDocument();
        for (const [label, value] of [
          ["Your name, optional", "Kim"],
          ["A short note, optional", "The laptop died"],
          ["Your email, optional", " kim@example.com "],
        ] as const) {
          fireEvent.input(screen.getByLabelText(label), { target: { value } });
        }
        flush();
        screen.getByRole("button", { name: "Ask for it again" }).click();
        expect(await screen.findByRole("status")).toHaveTextContent(
          "Sam has your request.We'll email kim@example.com if the files come back.",
        );
      },
      { scenario: "ask-again" },
    );
    expect(asked).toEqual([
      { email: "kim@example.com", name: "Kim", note: "The laptop died", token: TOKEN },
    ]);
    expect(artifact).toHaveNoDiagnostics({ allow: ["OPTIMISTIC_REVERTED"] });
    await runtime.dispose();
    cleanup();

    const dead = makeWorld({ shared: () => Effect.fail(new LinkNotFound()) });
    render(() => (
      <RuntimeContext value={dead.runtime}>
        <LinkPage token={TOKEN} />
      </RuntimeContext>
    ));
    expect(await screen.findByRole("heading")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ask for it again" })).toBeNull();
    await dead.runtime.dispose();
  });

  it("tells a save that outlived its unlock to unlock again", async () => {
    window.showDirectoryPicker = async () => await Promise.resolve(makeDisk().root);
    const { reports, runtime } = makeWorld({ locked: true });
    render(() => (
      <RuntimeContext value={runtime}>
        <SaveAll
          access={{
            deliveryId: SHARED_ID,
            link: { token: TOKEN, unlock: UnlockToken.make("an-old-unlock") },
          }}
          delivery={delivery}
        />
      </RuntimeContext>
    ));
    screen.getByRole("button", { name: "Download all" }).click();
    expect(await screen.findByRole("alert")).toHaveTextContent("The password unlock has run out.");
    expect(reports).toEqual([]);
    await runtime.dispose();
  });

  it("points browsers without a folder picker to Chrome or Edge", () => {
    const { runtime } = makeWorld();
    render(() => (
      <RuntimeContext value={runtime}>
        <SaveAll access={{ deliveryId: SHARED_ID, link: { token: TOKEN } }} delivery={delivery} />
      </RuntimeContext>
    ));
    flush();
    expect(screen.getByText(/This browser can't save a whole folder/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Download all" })).toBeNull();
  });

  it("asks for the password before any file name, and a wrong one says so", async () => {
    const { runtime } = makeWorld({ locked: true });
    const unlocked: string[] = [];
    render(() => (
      <RuntimeContext value={runtime}>
        <Unlock
          onUnlock={(unlock) => {
            unlocked.push(unlock);
          }}
          senderName="Sender"
          token={TOKEN}
        />
      </RuntimeContext>
    ));
    flush();
    expect(screen.getByRole("heading")).toHaveTextContent("This delivery has a password.");
    expect(screen.getByText("Ask the sender for it.")).toBeInTheDocument();

    const { artifact } = await captureArtifact(
      async () => {
        fireEvent.input(screen.getByLabelText("Password"), { target: { value: "wrong one" } });
        flush();
        screen.getByRole("button", { name: "Unlock" }).click();
        expect(await screen.findByRole("alert")).toHaveTextContent("That password isn't right.");
        expect(unlocked).toEqual([]);

        fireEvent.input(screen.getByLabelText("Password"), { target: { value: "right one" } });
        flush();
        screen.getByRole("button", { name: "Unlock" }).click();
        await vi.waitFor(() => {
          expect(unlocked).toEqual([UNLOCK]);
        });
      },
      { scenario: "unlock-form" },
    );
    expect(artifact).toHaveNoDiagnostics({ allow: ["OPTIMISTIC_REVERTED"] });
    await runtime.dispose();
  });

  it("previews what a browser can show, from the signed URL, and never reports a download", async () => {
    const files = [
      sharedFile("shots/a.jpg", 2_000_000),
      sharedFile("shots/b.HEIC", 3_000_000),
      sharedFile("shots/huge.png", 26_000_000),
      sharedFile("clips/take1.mp4", 500_000_000),
      sharedFile("clips/take2.mov", 40_000_000_000),
      sharedFile("clips/A001.braw", 900_000),
      sharedFile("clips/A002.r3d", 900_000),
      sharedFile("audio/room.wav", 20_000_000),
      sharedFile("notes.txt", 10),
    ];
    expect(files.map((file) => previewKind(file))).toEqual([
      "image",
      "image",
      undefined,
      "video",
      undefined,
      undefined,
      undefined,
      "audio",
      undefined,
    ]);

    const fetched = vi.spyOn(globalThis, "fetch");
    const { reports, runtime } = makeWorld({ locked: true });
    render(() => (
      <RuntimeContext value={runtime}>
        <Previews files={files} />
      </RuntimeContext>
    ));
    const { artifact } = await captureArtifact(
      () => {
        flush();
        const images = within(screen.getByRole("region", { name: "Previews" })).getAllByRole("img");
        expect(images.map((image) => image.getAttribute("src"))).toEqual([
          "https://r2.test/shots/a.jpg",
          "https://r2.test/shots/b.HEIC",
        ]);
        for (const image of images) {
          expect(image).toHaveAttribute("loading", "lazy");
          expect(image).toHaveAttribute("decoding", "async");
        }
        // Audio shows its player at once and loads nothing until played.
        const audio = document.querySelector("audio");
        expect(audio).toHaveAttribute("src", "https://r2.test/audio/room.wav");
        expect(audio).toHaveAttribute("preload", "none");
        expect(audio?.controls).toBe(true);

        // Video waits for a click.
        expect(document.querySelector("video")).toBeNull();
        screen.getByRole("button", { name: "Play take1.mp4" }).click();
        flush();
        const video = document.querySelector("video");
        expect(video).toHaveAttribute("src", "https://r2.test/clips/take1.mp4");
        expect(video).toHaveAttribute("preload", "metadata");
        expect(video?.controls).toBe(true);

        // A browser that can't decode a file swaps the player for words.
        fireEvent.error(video ?? document.body);
        flush();
        expect(screen.getByRole("status")).toHaveTextContent("Your browser can't play this one.");
        fireEvent.error(images[1] ?? document.body);
        flush();
        expect(
          within(screen.getByRole("region", { name: "Previews" })).getAllByRole("img"),
        ).toHaveLength(1);
      },
      { scenario: "previews" },
    );
    expect(artifact).toHaveNoDiagnostics();
    // The browser fetched nothing through the app, and the sender heard nothing.
    expect(fetched).not.toHaveBeenCalled();
    expect(reports).toEqual([]);
    await runtime.dispose();
  });

  it("opens a locked link to the password form, then to its files with the unlock on every call", async () => {
    const { opens, reports, reportUnlocks, runtime } = makeWorld({ locked: true });
    render(() => (
      <RuntimeContext value={runtime}>
        <LinkPage token={TOKEN} />
      </RuntimeContext>
    ));
    const { artifact } = await captureArtifact(
      async () => {
        expect(await screen.findByText("This delivery has a password.")).toBeInTheDocument();
        // No file name, title or URL is on the page yet.
        expect(screen.queryByText("notes.txt")).toBeNull();
        expect(screen.queryByText("Card")).toBeNull();
        expect(document.querySelector("a, video, img")).toBeNull();

        fireEvent.input(screen.getByLabelText("Password"), { target: { value: "right one" } });
        flush();
        screen.getByRole("button", { name: "Unlock" }).click();
        expect(await screen.findByRole("heading", { name: "Card" })).toBeInTheDocument();
      },
      { scenario: "locked-link" },
    );
    flush();
    expect(opens).toEqual([undefined, UNLOCK]);
    // Files are listed and the clips can be previewed, with the unlock only in the open.
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    screen.getByRole("button", { name: "Play clip1.mov" }).click();
    flush();
    expect(document.querySelector("video")).toHaveAttribute(
      "src",
      "https://r2.test/Card/A001/clip1.mov",
    );
    expect(reports).toEqual([]);
    expect(reportUnlocks).toEqual([]);
    expect(artifact).toHaveNoDiagnostics({ allow: ["OPTIMISTIC_REVERTED"] });
    await runtime.dispose();
  });
});
