import assert from "node:assert/strict";

import { createElement } from "remix/component";
import { renderToString } from "remix/component/server";
import { del, get, patch, post, put, route } from "remix/routes";
import { test } from "vite-plus/test";

import {
  Form,
  isRouteLike,
  Link,
  resolveNavigationHref,
  toSearchEntries,
} from "../src/navigation.ts";
import type { FormProps, LinkProps } from "../src/navigation.ts";

const routes = route({
  home: get("/"),
  search: "/search",
  items: {
    index: get("/items"),
    show: get("/items/:slug"),
    create: post("/items"),
    replace: put("/items/:slug"),
    update: patch("/items/:slug"),
    destroy: del("/items/:slug"),
  },
});

// Compile-time type checks on vanilla remix/routes inference (no runtime cost)
type _HomeLink = LinkProps<typeof routes.home>;
type _ItemLink = LinkProps<typeof routes.items.show>;
type _StringLink = LinkProps<string>;
type _PatchForm = FormProps<typeof routes.items.update>;
const _typeCheckHome: _HomeLink = { href: routes.home };
const _typeCheckItem: _ItemLink = {
  href: routes.items.show,
  params: { slug: "suzhou-paper" },
};
const _typeCheckString: _StringLink = { href: "/about" };
const _typeCheckPatch: _PatchForm = {
  action: routes.items.update,
  params: { slug: "suzhou-paper" },
};
// @ts-expect-error — dynamic route params are required at compile time
const _missingParamsErr: _ItemLink = { href: routes.items.show };
// @ts-expect-error — plain string href rejects params
const _stringParamsErr: _StringLink = { href: "/about", params: { slug: "x" } };
assert.equal(
  [
    _typeCheckHome,
    _typeCheckItem,
    _typeCheckString,
    _typeCheckPatch,
    _missingParamsErr,
    _stringParamsErr,
  ].length,
  6
);

test("resolveNavigationHref and helpers handle vanilla remix/routes, search overrides, and hashes", () => {
  assert.equal(isRouteLike(routes.items.show), true);
  assert.equal(isRouteLike("/items"), false);
  assert.equal(isRouteLike(null), false);

  assert.equal(
    resolveNavigationHref(routes.items.show, { slug: "suzhou" }),
    "/items/suzhou"
  );
  assert.equal(
    resolveNavigationHref("/items?page=1&sort=name#top", undefined, {
      page: 2,
      tag: ["cotton", "paper"],
      empty: undefined,
      nil: null,
    }),
    "/items?sort=name&page=2&tag=cotton&tag=paper#top"
  );
  assert.deepEqual(toSearchEntries(new URLSearchParams("a=1&b=2")), [
    ["a", "1"],
    ["b", "2"],
  ]);
  assert.deepEqual(
    toSearchEntries([
      ["k", "v"],
      ["skip", null],
      ["flag", true],
    ]),
    [
      ["k", "v"],
      ["flag", "true"],
    ]
  );
});

test("<Link> renders native <a> with vanilla remix/routes, sensible defaults, and data-rmx-* attributes", async () => {
  // 1. Default intent prefetch + typed route params + search + passthrough class/aria
  const html1 = await renderToString(
    createElement(
      Link,
      {
        href: routes.items.show,
        params: { slug: "suzhou-paper" },
        search: { locale: "zh", tab: "certs" },
        class: "nav-link",
        "aria-current": "page",
      },
      "Suzhou Paper"
    )
  );
  assert.match(html1, /^<a /);
  assert.match(html1, /href="\/items\/suzhou-paper\?locale=zh&amp;tab=certs"/);
  assert.match(html1, /data-rmx-prefetch="intent"/);
  assert.match(html1, /class="nav-link"/);
  assert.match(html1, /aria-current="page"/);
  assert.match(html1, />Suzhou Paper<\/a>$/);

  // 2. Opt-out prefetch={false}, named frame, replace, scroll={false}, resetFocus={false}
  const html2 = await renderToString(
    createElement(
      Link,
      {
        href: routes.items.index,
        prefetch: false,
        frame: "directory",
        replace: true,
        scroll: false,
        resetFocus: false,
      },
      "All Items"
    )
  );
  assert.match(html2, /href="\/items"/);
  assert.doesNotMatch(html2, /data-rmx-prefetch/);
  assert.match(html2, /data-rmx-target="directory"/);
  assert.match(html2, /data-rmx-history="replace"/);
  assert.match(html2, /data-rmx-reset-scroll="manual"/);
  assert.match(html2, /data-rmx-reset-focus="manual"/);

  // 3. viewport prefetch
  const htmlViewport = await renderToString(
    createElement(Link, { href: "/guides", prefetch: "viewport" }, "Guides")
  );
  assert.match(htmlViewport, /data-rmx-prefetch="viewport"/);

  // 4. reloadDocument emits data-rmx-document and suppresses SPA attributes
  const htmlReload = await renderToString(
    createElement(
      Link,
      {
        href: "/logout",
        reloadDocument: true,
        frame: "ignored",
        prefetch: "viewport",
      },
      "Sign out"
    )
  );
  assert.match(htmlReload, /data-rmx-document/);
  assert.doesNotMatch(htmlReload, /data-rmx-prefetch/);
  assert.doesNotMatch(htmlReload, /data-rmx-target/);

  // 5. target="_blank" defaults rel="noopener noreferrer" and suppresses data-rmx-*
  const htmlBlank = await renderToString(
    createElement(Link, { href: "/report.pdf", target: "_blank" }, "PDF")
  );
  assert.match(htmlBlank, /target="_blank"/);
  assert.match(htmlBlank, /rel="noopener noreferrer"/);
  assert.doesNotMatch(htmlBlank, /data-rmx-/);

  // 6. External URL suppresses data-rmx-prefetch and data-rmx-*
  const htmlExternal = await renderToString(
    createElement(
      Link,
      { href: "https://external.example/en/", frame: "ignored" },
      "External"
    )
  );
  assert.match(htmlExternal, /href="https:\/\/external\.example\/en\/"/);
  assert.doesNotMatch(htmlExternal, /data-rmx-/);
});

test("<Form> renders native <form> with method inference, _method overrides, and GET query hidden inputs", async () => {
  // 1. GET form preserves query params from action + search as hidden inputs (before children)
  const htmlGet = await renderToString(
    createElement(
      Form,
      {
        action: "/items?locale=zh&sort=old#results",
        search: { sort: "verified", fiber: ["paper", "sketch"] },
        frame: "results",
        replace: true,
        scroll: false,
      },
      createElement("input", { type: "search", name: "q" }),
      createElement("button", { type: "submit" }, "Filter")
    )
  );
  assert.match(htmlGet, /method="get"/);
  assert.match(htmlGet, /action="\/items#results"/);
  assert.match(htmlGet, /data-rmx-target="results"/);
  assert.match(htmlGet, /data-rmx-history="replace"/);
  assert.match(htmlGet, /data-rmx-reset-scroll="manual"/);
  assert.doesNotMatch(htmlGet, /data-rmx-prefetch/);
  assert.match(htmlGet, /<input type="hidden" name="locale" value="zh"/);
  assert.match(htmlGet, /<input type="hidden" name="sort" value="verified"/);
  assert.match(htmlGet, /<input type="hidden" name="fiber" value="paper"/);
  assert.match(htmlGet, /<input type="hidden" name="fiber" value="sketch"/);
  assert.ok(
    htmlGet.indexOf('name="locale"') < htmlGet.indexOf('name="q"'),
    "hidden search inputs should precede user inputs"
  );

  // 2. PATCH route infers method="post" + hidden _method="PATCH" and keeps search on action URL
  const htmlPatch = await renderToString(
    createElement(
      Form,
      {
        action: routes.items.update,
        params: { slug: "suzhou-paper" },
        search: { from: "drawer" },
        frame: "drawer",
      },
      createElement("button", { type: "submit" }, "Save")
    )
  );
  assert.match(htmlPatch, /method="post"/);
  assert.match(htmlPatch, /action="\/items\/suzhou-paper\?from=drawer"/);
  assert.match(htmlPatch, /<input type="hidden" name="_method" value="PATCH"/);
  assert.match(htmlPatch, /data-rmx-target="drawer"/);

  // 3. DELETE route infers method="post" + hidden _method="DELETE"
  const htmlDel = await renderToString(
    createElement(
      Form,
      {
        action: routes.items.destroy,
        params: { slug: "suzhou-paper" },
      },
      createElement("button", { type: "submit" }, "Delete")
    )
  );
  assert.match(htmlDel, /method="post"/);
  assert.match(htmlDel, /action="\/items\/suzhou-paper"/);
  assert.match(htmlDel, /<input type="hidden" name="_method" value="DELETE"/);

  // 4. PUT route & POST route
  const htmlPut = await renderToString(
    createElement(
      Form,
      { action: routes.items.replace, params: { slug: "a" } },
      "Replace"
    )
  );
  assert.match(htmlPut, /method="post"/);
  assert.match(htmlPut, /<input type="hidden" name="_method" value="PUT"/);

  const htmlPost = await renderToString(
    createElement(Form, { action: routes.items.create }, "Create")
  );
  assert.match(htmlPost, /method="post"/);
  assert.doesNotMatch(htmlPost, /name="_method"/);

  // 5. route() ("ANY") defaults to GET; action="" emits zero hidden inputs
  const htmlAny = await renderToString(
    createElement(Form, { action: routes.search }, "Search")
  );
  assert.match(htmlAny, /method="get"/);
  assert.match(htmlAny, /action="\/search"/);
  assert.doesNotMatch(htmlAny, /type="hidden"/);

  const htmlCurrent = await renderToString(
    createElement(Form, { action: "" }, "Current")
  );
  assert.match(htmlCurrent, /method="get"/);
  assert.match(htmlCurrent, /action=""/);
  assert.doesNotMatch(htmlCurrent, /type="hidden"/);

  // 6. reloadDocument + target="_blank" suppression
  const htmlDoc = await renderToString(
    createElement(
      Form,
      { action: "/export", method: "POST", reloadDocument: true, frame: "x" },
      "Download"
    )
  );
  assert.match(htmlDoc, /data-rmx-document/);
  assert.doesNotMatch(htmlDoc, /data-rmx-target/);

  const htmlBlankForm = await renderToString(
    createElement(
      Form,
      { action: "/print", target: "_blank", frame: "x" },
      "Print"
    )
  );
  assert.match(htmlBlankForm, /target="_blank"/);
  assert.doesNotMatch(htmlBlankForm, /data-rmx-/);
});
