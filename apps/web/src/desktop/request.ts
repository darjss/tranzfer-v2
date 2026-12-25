import { DesktopSignIn } from "@tranzfer/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The sign-in the desktop app asked for, when this page's address carries one. */
export const desktopRequest = () =>
  Schema.decodeUnknownOption(DesktopSignIn)(
    Object.fromEntries(new URLSearchParams(location.search)),
  );

const encode = Schema.encodeSync(DesktopSignIn);

/** `path` with the desktop sign-in on this page's address, if any, carried over. */
export const withDesktopRequest = (path: string) =>
  Option.match(desktopRequest(), {
    onNone: () => path,
    onSome: (request) => `${path}?${new URLSearchParams(encode(request)).toString()}`,
  });
