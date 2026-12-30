import { createRouter } from "remix/router";

// Render the same document via all three delivery paths. An accidental
// runtime render must be distinguishable from a build-time snapshot.
export const direct = ["/", "/guide", "/zh/guide", "/tag/buyer%20job", "/shop"];
export const documents = [...direct, "/catalog", "/edge", "/swr"];
export const html = (value) =>
  new Response(`<!doctype html><html><body>${value}</body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

export function site(load) {
  const router = createRouter();
  for (const path of [
    "/",
    "/guide",
    "/zh/guide",
    "/tag/:tag",
    "/catalog",
    "/edge",
    "/swr",
    "/shop",
  ]) {
    router.get(path, async ({ request }) => html(await load(request)));
  }
  return router;
}
