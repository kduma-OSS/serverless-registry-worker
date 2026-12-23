import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Credential } from "../../src/core/auth";
import type { Grant } from "../../src/core/grants";
import { NO_GROUPS } from "../../src/core/groups";
import { credentialPage } from "../../src/pages/credentials";
import { El, FormEl, parseDocument } from "./dom";

// The wiring of the live preview and the picker in `public/grants.js`, on the grants tab as the Worker renders
// it without hints: the timers and the requests are answered by hand.

interface Request {
  body: { role: string; grants: { package: string }[] };
  signal: AbortSignal;
  /** Answers like the Worker: a package called `zzz…` matches nothing. */
  answer(): Promise<void>;
  refuse(message: string): Promise<void>;
  fail(): Promise<void>;
}

/** Lets the promises of the script run. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function checkOf(body: Request["body"]) {
  const missing = (g: { package: string }) => g.package.startsWith("zzz");
  return {
    grants: body.grants.map((g) =>
      missing(g) ? { packages: 0, versions: 0 } : { packages: 1, versions: 3 },
    ),
    warnings: body.grants.map((g, grant) =>
      missing(g)
        ? { code: "no_match", grant, message: "Nothing." }
        : { code: "not_transitive", grant, message: `About ${g.package}.` },
    ),
    yankCheckIncomplete: false,
  };
}

function grantsTab(read: string[], publish: string[] = []): string {
  const grants = (names: string[]) =>
    names.map((name) => ({ eco: "npm", package: name, versions: "*", transitive: true }) as Grant);
  const credential: Credential = {
    project: "shop",
    kind: "read",
    roles: publish.length > 0 ? ["read", "publish"] : ["read"],
    auth: [],
    grants: grants(read),
    read_grants: grants(read),
    publish_grants: grants(publish),
    yank_grants: [],
    delete_grants: [],
    include_public: false,
    group_display: "full",
    migrationIssues: [],
  };
  return credentialPage(
    {
      host: "packages.example.com",
      version: "1.0.0",
      user: { project: "root", roles: ["admin"] as const },
    },
    {
      credential,
      ecosystems: ["composer", "npm"],
      now: new Date("2026-10-28T10:00:00Z"),
      login: "shop",
      tab: "grants",
      live: true,
      picker: {
        groups: NO_GROUPS,
        packages: [
          { eco: "composer", name: "acme/app" },
          { eco: "npm", name: "a" },
          { eco: "npm", name: "composer-tools" },
        ],
      },
    },
  );
}

async function open(html: string) {
  const res = await exports.default.fetch("https://registry.example/grants.js");
  const source = await res.text();
  const document = await parseDocument(html);
  const requests: Request[] = [];
  const timers = new Map<number, () => void>();
  let ids = 0;
  const fetch = (_url: string, init: { body: string; signal: AbortSignal }) =>
    new Promise((resolve, reject) => {
      const body = JSON.parse(init.body) as Request["body"];
      const respond = (status: number, data: unknown) => {
        resolve({ ok: status === 200, status, json: () => Promise.resolve(data) });
        return flush();
      };
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      requests.push({
        body,
        signal: init.signal,
        answer: () => respond(200, checkOf(body)),
        refuse: (message) => respond(422, { error: "invalid", message }),
        fail: () => {
          reject(new TypeError("network"));
          return flush();
        },
      });
    });
  new Function(
    "document",
    "Element",
    "HTMLFormElement",
    "fetch",
    "setTimeout",
    "clearTimeout",
    source,
  )(
    document,
    El,
    FormEl,
    fetch,
    (fn: () => void) => {
      timers.set(++ids, fn);
      return ids;
    },
    (id: number) => timers.delete(id),
  );
  const list = (role: string) => {
    const fieldset = document.get(`[data-grants][data-grant-role="${role}"]`);
    const rows = () => fieldset.querySelectorAll("[data-grant-row]");
    const hintOf = (row: El) => row.get("[data-grant-hint]");
    return {
      fieldset,
      rows,
      hints: () => rows().map((row) => hintOf(row).textContent),
      dimmed: () => rows().some((row) => hintOf(row).classList.contains("stale")),
      warnings: () =>
        fieldset.querySelectorAll("[data-grant-warnings] li").map((li) => li.textContent),
      status: () => {
        const status = fieldset.get("[data-grants-check-status]");
        return status.hidden ? null : status.textContent;
      },
      type: (name: string, index = 0) => {
        const field = (rows()[index] as El).get('[data-field="package"]');
        field.value = name;
        field.dispatch("input");
      },
      toggle: () => fieldset.get("[data-grants-toggle]").dispatch("click"),
    };
  };
  return {
    document,
    requests,
    list,
    /** Ends the debounce: runs the timers that wait. */
    wait() {
      const due = [...timers.values()];
      timers.clear();
      for (const fn of due) fn();
    },
    request(index: number) {
      const request = requests[index];
      if (!request) throw new Error(`No request ${index}`);
      return request;
    },
    dialog: () => document.get('[id="grant-picker"]'),
  };
}

/** The tab with the read grant `a`, checked. */
async function checked() {
  const page = await open(grantsTab(["a"]));
  const read = page.list("read");
  page.wait();
  await page.request(0).answer();
  expectHintsOfA(read);
  return { page, read };
}

const MATCHES = "Matches 1 package, 3 versions.";

function expectHintsOfA(read: ReturnType<Awaited<ReturnType<typeof open>>["list"]>) {
  expect(read.hints()).toEqual([MATCHES]);
  expect(read.warnings()).toEqual(["Grant 1 (npm:a:*): About a."]);
  expect(read.status()).toBeNull();
  expect(read.dimmed()).toBe(false);
}

describe("the live preview", () => {
  it("cancels the request in flight as soon as a row is edited", async () => {
    const { page, read } = await checked();
    read.type("zzz");
    page.wait();
    expect(page.request(1).signal.aborted).toBe(false);
    read.type("a");
    // Before the debounce is over: the answer may arrive in the meantime.
    expect(page.request(1).signal.aborted).toBe(true);
    await page.request(1).answer();
    expectHintsOfA(read);
  });

  it.each([
    ["answers", (request: Request) => request.answer()],
    ["is refused", (request: Request) => request.refuse("Too many grants.")],
    ["fails", (request: Request) => request.fail()],
  ])(
    "keeps the hints of the last check when the edit is reverted and its request %s",
    async (_, end) => {
      const { page, read } = await checked();
      read.type("zzz");
      page.wait();
      read.type("a");
      page.wait();
      await end(page.request(1));
      expectHintsOfA(read);
      expect(page.requests).toHaveLength(2);
    },
  );

  it("checks again when an edit is reverted after a failed check", async () => {
    const { page, read } = await checked();
    read.type("zzz");
    page.wait();
    await page.request(1).fail();
    expect(read.status()).toBe("The grants could not be checked right now.");
    expect(read.dimmed()).toBe(true);
    read.type("a");
    page.wait();
    await page.request(2).answer();
    expectHintsOfA(read);
  });

  it("cancels the request in flight when the view is switched, and hints the rebuilt rows", async () => {
    const { page, read } = await checked();
    read.type("zzz");
    page.wait();
    read.toggle();
    expect(page.request(1).signal.aborted).toBe(true);
    read.toggle();
    // The old answer arrives before the rebuilt rows are checked.
    await page.request(1).answer();
    page.wait();
    await page.request(2).answer();
    expect(read.hints()).toEqual(["Matches no package."]);
    expect(read.warnings()).toEqual([]);
  });

  it("does not check rows that were left for the text view before the debounce was over", async () => {
    const { page, read } = await checked();
    read.type("zzz");
    read.toggle();
    page.wait();
    expect(page.requests).toHaveLength(1);
  });

  it("gives a row that was removed and picked again its hint", async () => {
    const { page, read } = await checked();
    const remove = (read.rows()[0] as El).get("[data-remove-grant]");
    // The order of `app.js` and this script on one click: the event keeps its path.
    const row = read.rows()[0] as El;
    remove.dispatch("click");
    row.remove();
    read.fieldset.get("[data-grants-picker]").dispatch("click");
    page.dialog().get('[value="npm:a"]').checked = true;
    page.dialog().get("[data-picker-add]").dispatch("click");
    expect(read.hints()).toEqual([""]);
    page.wait();
    // The grants are the ones last checked, so nothing has to be asked.
    expectHintsOfA(read);
    expect(page.requests).toHaveLength(1);
  });
});

describe("a page that came without hints", () => {
  it("checks every list on its own, and a failed one stays usable", async () => {
    const page = await open(grantsTab(["a", "zzz"], ["b"]));
    const read = page.list("read");
    const publish = page.list("publish");
    expect([...read.hints(), ...publish.hints()]).toEqual(["", "", ""]);
    page.wait();
    expect(page.requests.map((r) => [r.body.role, r.body.grants.map((g) => g.package)])).toEqual([
      ["read", ["a", "zzz"]],
      ["publish", ["b"]],
    ]);
    await page.request(1).fail();
    await page.request(0).answer();
    expect(read.hints()).toEqual([MATCHES, "Matches no package."]);
    expect(read.status()).toBeNull();
    expect(publish.hints()).toEqual([""]);
    expect(publish.status()).toBe("The grants could not be checked right now.");
    // The form can be sent, shown as text and back, and is checked again by the next change.
    expect((publish.fieldset.closest("form") as El).dispatch("submit")).toBe(false);
    publish.toggle();
    expect(publish.fieldset.get("[data-grants-text]").value).toBe("npm:b:*");
    publish.toggle();
    page.wait();
    await page.request(2).answer();
    expect(publish.hints()).toEqual([MATCHES]);
    expect(publish.status()).toBeNull();
  });
});

describe("the picker dialog", () => {
  it("selects only the packages whose name has the text of the filter", async () => {
    const page = await open(grantsTab(["a"]));
    const dialog = page.dialog();
    page.list("read").fieldset.get("[data-grants-picker]").dispatch("click");
    const filter = dialog.get("[data-picker-filter]");
    filter.value = "composer";
    filter.dispatch("input");
    dialog.get("[data-picker-all]").dispatch("click");
    expect(
      dialog
        .querySelectorAll("[data-picker-item] input")
        .filter((box) => box.checked)
        .map((box) => box.value),
    ).toEqual(["npm:composer-tools"]);
  });

  it("starts afresh for every list: versions, filters and checks", async () => {
    const page = await open(grantsTab(["a"], ["b"]));
    const dialog = page.dialog();
    const part = (name: string) => dialog.get(`[data-picker-${name}]`);
    page.list("read").fieldset.get("[data-grants-picker]").dispatch("click");
    part("versions").value = "1.*";
    part("filter").value = "app";
    part("eco").value = "composer";
    part("group").value = "_";
    part("filter").dispatch("input");
    part("all").dispatch("click");
    part("cancel").dispatch("click");
    expect(dialog.open).toBe(false);

    page.list("publish").fieldset.get("[data-grants-picker]").dispatch("click");
    expect(dialog.open).toBe(true);
    expect(["versions", "filter", "eco", "group"].map((name) => part(name).value)).toEqual([
      "*",
      "",
      "",
      "",
    ]);
    const items = dialog.querySelectorAll("[data-picker-item]");
    expect(items).toHaveLength(3);
    expect(items.some((item) => item.hidden || item.get("input").checked)).toBe(false);
    expect(part("count").textContent).toBe("0");
  });
});
