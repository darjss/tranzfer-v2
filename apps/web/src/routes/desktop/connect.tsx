import { Meta, Title } from "@solidjs/meta";
import { clientOnly, getRequestEvent, isServer } from "@solidjs/web";
import { css } from "styled-system/css";

import Brand from "../../landing/Brand";
import { Paper } from "../../ui/Paper";

// It reads the address and the signed-in account, so it mounts on the client.
const LazyConnect = clientOnly(async () => {
  const { Connect } = await import("../../desktop/Connect");
  return { default: Connect };
});

// The desktop app opens this page in the system browser to sign in.
// middleware.ts sends frame-ancestors 'none', so no site can frame the button.
export default function DesktopConnectPage() {
  if (isServer) {
    const headers = getRequestEvent()?.response.headers;
    headers?.set("cache-control", "no-store");
    headers?.set("x-robots-tag", "noindex, nofollow");
  }
  return (
    <div
      class={css({
        marginInline: "auto",
        maxW: "page",
        minH: "screen",
        pb: "24",
        px: { base: "5", sm: "7" },
      })}
    >
      <Title>Sign in the desktop app — Tranzfer</Title>
      <Meta name="description" content="Sign in the Tranzfer desktop app." />
      <Meta name="robots" content="noindex" />
      <nav
        class={css({
          alignItems: "center",
          borderBottomWidth: "1px",
          borderColor: "ink",
          display: "flex",
          h: "16",
        })}
      >
        <Brand />
      </nav>
      <main class={css({ pt: { base: "10", sm: "16" } })}>
        <Paper>
          <LazyConnect fallback={<p class={css({ color: "mut" })}>Checking your account…</p>} />
        </Paper>
      </main>
    </div>
  );
}
