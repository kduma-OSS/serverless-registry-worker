import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

interface Grant {
  eco: string;
  package: string;
  versions: string;
  transitive: boolean;
  dependency?: boolean;
}

interface GrantText {
  parse(text: string, ecosystems: string[], opens?: boolean): Grant[];
  format(grants: Grant[], withTransitive: boolean, opens?: boolean): string;
}

const ECOSYSTEMS = ["composer", "npm", "cargo", "generic", "nuget", "swift", "maven"];

/** The pure part of `public/grants.js`, evaluated the way a browser reads the classic script. */
async function load(): Promise<GrantText> {
  const res = await exports.default.fetch(new Request("https://registry.example/grants.js"));
  expect(res.status).toBe(200);
  const source = await res.text();
  return new Function(`${source}\nreturn GrantText;`)() as GrantText;
}

const grant = (eco: string, pkg: string, versions = "*", transitive = true): Grant => ({
  eco,
  package: pkg,
  versions,
  transitive,
});

describe("grants as text", async () => {
  const text = await load();
  const parse = (value: string) => text.parse(value, ECOSYSTEMS);

  it("reads eco:package[:versions][:transitive] like the CLI shorthand", () => {
    expect(parse("npm:@licensing-kit/activation-client:1.2.*")).toEqual([
      grant("npm", "@licensing-kit/activation-client", "1.2.*"),
    ]);
    expect(parse("composer:acme/*")).toEqual([grant("composer", "acme/*")]);
    expect(parse("npm:@acme/sdk:>=2.0.0 <3.0.0:false")).toEqual([
      grant("npm", "@acme/sdk", ">=2.0.0 <3.0.0", false),
    ]);
    expect(parse("composer:acme/*:*:true")).toEqual([grant("composer", "acme/*")]);
  });

  it("keeps full expressions: spaces, ||, *, @pre and prerelease wildcards", () => {
    expect(parse("npm:@acme/sdk:1.* || 2.0.0-beta.*:false")).toEqual([
      grant("npm", "@acme/sdk", "1.* || 2.0.0-beta.*", false),
    ]);
    expect(parse("composer:acme/sdk:1.2.* || 1.5.* @pre")).toEqual([
      grant("composer", "acme/sdk", "1.2.* || 1.5.* @pre"),
    ]);
    expect(parse("maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0")).toEqual([
      grant("maven", "com.acme:sdk", ">=2.0.0-rc.2 <3.0.0"),
    ]);
    expect(parse("nuget:Acme.SDK:1.2.0-* || =1.2.0")).toEqual([
      grant("nuget", "Acme.SDK", "1.2.0-* || =1.2.0"),
    ]);
    expect(parse("cargo:acme-core:1.*:false:dependency")).toEqual([
      { ...grant("cargo", "acme-core", "1.*", false), dependency: true },
    ]);
    expect(parse("npm:a:1.* @pre:false")).toEqual([grant("npm", "a", "1.* @pre", false)]);
    // Blanks in front of a flag do not stay in the expression.
    expect(parse("npm:a:1.* || 2.* @pre   :false")).toEqual([
      grant("npm", "a", "1.* || 2.* @pre", false),
    ]);
    expect(parse("npm:a:1.2.0-beta.* :dependency")).toEqual([
      { ...grant("npm", "a", "1.2.0-beta.*"), dependency: true },
    ]);
  });

  it("keeps the colon of a dev build clause, in both directions", () => {
    const grants = [
      grant("npm", "@acme/sdk", "dev:main"),
      grant("npm", "@acme/sdk", "1.* || dev:main", false),
      grant("maven", "com.acme:sdk", "1.* || dev:pr-*", false),
      grant("maven", "com.acme:*", "dev:*"),
      grant("maven", "com.acme.*:*", "dev:main"),
      grant("maven", "*", "dev:main"),
      { ...grant("cargo", "acme-core", "dev:*", false), dependency: true },
    ];
    const lines = [
      "npm:@acme/sdk:dev:main",
      "npm:@acme/sdk:1.* || dev:main:false",
      "maven:com.acme:sdk:1.* || dev:pr-*:false",
      "maven:com.acme:*:dev:*",
      "maven:com.acme.*:*:dev:main",
      "maven:*:dev:main",
      "cargo:acme-core:dev:*:false:dependency",
    ].join("\n");
    expect(parse(lines)).toEqual(grants);
    expect(text.format(grants, true)).toBe(lines);
    // The public lists (transitive off unless said) and the lists without the flag.
    expect(text.parse(text.format(grants, true, false), ECOSYSTEMS, false)).toEqual(grants);
    const plain = [grant("npm", "@acme/sdk", "dev:main"), grant("maven", "com.acme:sdk", "dev:*")];
    expect(text.format(plain, false)).toBe("npm:@acme/sdk:dev:main\nmaven:com.acme:sdk:dev:*");
    expect(parse(text.format(plain, false))).toEqual(plain);
  });

  it("keeps whatever else the versions hold, for the Worker to judge", () => {
    expect(parse("npm:@acme/sdk:a:b")).toEqual([grant("npm", "@acme/sdk", "a:b")]);
    // Native syntax is not read specially: it reaches the Worker, which refuses it.
    expect(parse("npm:@acme/sdk:^2.0:false")).toEqual([grant("npm", "@acme/sdk", "^2.0", false)]);
    expect(parse("nuget:Acme.*:[1.0,2.0):false")).toEqual([
      grant("nuget", "Acme.*", "[1.0,2.0)", false),
    ]);
  });

  it("keeps the colon of a maven package", () => {
    expect(parse("maven:com.acme:sdk:1.2.* || 1.5.* @pre")).toEqual([
      grant("maven", "com.acme:sdk", "1.2.* || 1.5.* @pre"),
    ]);
    expect(parse("maven:com.acme:*")).toEqual([grant("maven", "com.acme:*")]);
    expect(parse("maven:com.acme:sdk:*:false")).toEqual([
      grant("maven", "com.acme:sdk", "*", false),
    ]);
  });

  it("separates Maven wildcard packages from versions and flags", () => {
    expect(parse("maven:*")).toEqual([grant("maven", "*")]);
    expect(parse("maven:*:1.*")).toEqual([grant("maven", "*", "1.*")]);
    expect(parse("maven:com.acme*:1.*")).toEqual([grant("maven", "com.acme*", "1.*")]);
    expect(parse("maven:com.acme.*:*")).toEqual([grant("maven", "com.acme.*")]);
    expect(parse("maven:com.acme.*:*:false")).toEqual([grant("maven", "com.acme.*", "*", false)]);
    expect(parse("maven:com.acme.*:*:dependency")).toEqual([
      { ...grant("maven", "com.acme.*"), dependency: true },
    ]);
    expect(parse("maven:com.acme.*:*:1.* || 2.* @pre:false:dependency")).toEqual([
      { ...grant("maven", "com.acme.*:*", "1.* || 2.* @pre", false), dependency: true },
    ]);
    const publicGrants = [
      grant("maven", "*", "*", false),
      { ...grant("maven", "com.acme.*"), dependency: true },
      grant("maven", "com.acme.*:*"),
    ];
    const lines = "maven:*:*\nmaven:com.acme.*:*:true:dependency\nmaven:com.acme.*:*:*:true";
    expect(text.format(publicGrants, true, false)).toBe(lines);
    expect(text.parse(lines, ECOSYSTEMS, false)).toEqual(publicGrants);
  });

  it("skips empty lines and comments, and accepts CRLF and indentation", () => {
    const input = "# release keys\r\n\r\n  npm:a:1.*  \r\n  # off\r\ncargo:b\n";
    expect(parse(input)).toEqual([grant("npm", "a", "1.*"), grant("cargo", "b")]);
    expect(parse("")).toEqual([]);
  });

  it("names the line and the problem of an invalid grant", () => {
    expect(() => parse("npm:a\nfoo")).toThrow("line 2: expected eco:package");
    expect(() => parse("\nrubygems:a")).toThrow("line 2: unknown ecosystem rubygems");
    expect(() => parse("npm:")).toThrow("line 1: missing package");
    expect(() => parse("maven:com.acme")).not.toThrow();
    expect(() => parse("npm: :1.0")).toThrow("line 1: missing package");
  });

  it("writes one line per grant, with the versions always and :false only when set", () => {
    const grants = [
      grant("npm", "@licensing-kit/activation-client", "1.2.*"),
      grant("composer", "acme/*"),
      grant("npm", "@acme/sdk", "*", false),
      grant("maven", "com.acme:sdk", ">=2.0.0-rc.2 <3.0.0", false),
    ];
    expect(text.format(grants, true)).toBe(
      [
        "npm:@licensing-kit/activation-client:1.2.*",
        "composer:acme/*:*",
        "npm:@acme/sdk:*:false",
        "maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0:false",
      ].join("\n"),
    );
    // Publish credentials have no `transitive`.
    expect(text.format(grants, false)).not.toContain(":false");
  });

  it("reads back what it writes, expressions and flags included", () => {
    const grants = [
      grant("cargo", "acme-core", "1.* || 2.0.0-beta.*", false),
      grant("maven", "com.acme:sdk", ">=2.0.0-rc.2 <3.0.0"),
      grant("npm", "@acme/*"),
      grant("composer", "acme/sdk", "1.2.* || 1.5.* @pre"),
      { ...grant("nuget", "Acme.SDK", "1.2.0-* || =1.2.0", false), dependency: true },
      { ...grant("cargo", "acme-core", "1.*", false), dependency: true },
      { ...grant("npm", "a", "1.* @pre"), dependency: true },
    ];
    expect(parse(text.format(grants, true))).toEqual(grants);
    // The public default (not transitive) round-trips as well.
    const publicGrants = grants.map((g) => ({
      ...g,
      transitive: g.transitive === true && g.package === "a",
    }));
    expect(text.parse(text.format(publicGrants, true, false), ECOSYSTEMS, false)).toEqual(
      publicGrants,
    );
  });

  it("writes the lines of the cheat sheet as they are written there", () => {
    const lines = [
      "npm:@acme/sdk:1.* || 2.0.0-beta.*:false",
      "composer:acme/sdk:1.2.* || 1.5.* @pre",
      "maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0",
      "nuget:Acme.SDK:1.2.0-* || =1.2.0",
      "cargo:acme-core:1.*:false:dependency",
    ];
    expect(text.format(parse(lines.join("\n")), true)).toBe(lines.join("\n"));
  });

  it("reads and writes the public grants, whose default is not to open dependencies", () => {
    expect(text.parse("npm:a\nnpm:b:*:true\nnpm:c:1.*:false", ECOSYSTEMS, false)).toEqual([
      grant("npm", "a", "*", false),
      grant("npm", "b", "*", true),
      grant("npm", "c", "1.*", false),
    ]);
    expect(
      text.format(
        [grant("npm", "a", "*", false), grant("npm", "b", "1.* || 3.*", true)],
        true,
        false,
      ),
    ).toBe("npm:a:*\nnpm:b:1.* || 3.*:true");
  });

  it("writes credential grants as before when no default is given", () => {
    const grants = [grant("npm", "a", "*", false), grant("npm", "b", "1.*", true)];
    expect(text.format(grants, true)).toBe("npm:a:*:false\nnpm:b:1.*");
    expect(text.format(grants, true, undefined)).toBe("npm:a:*:false\nnpm:b:1.*");
    expect(text.format(grants, false, false)).toBe("npm:a:*\nnpm:b:1.*");
  });

  it("reads and writes the :dependency suffix of read grants", () => {
    expect(parse("npm:a:*:dependency\nnpm:b:1.*:false:dependency")).toEqual([
      { ...grant("npm", "a"), dependency: true },
      { ...grant("npm", "b", "1.*", false), dependency: true },
    ]);
    expect(text.format([{ ...grant("npm", "a", "*", false), dependency: true }], true)).toBe(
      "npm:a:*:false:dependency",
    );
    expect(text.format([{ ...grant("npm", "a"), dependency: true }], false)).toBe("npm:a:*");
    expect(parse("npm:a:dependency")).toEqual([{ ...grant("npm", "a"), dependency: true }]);
  });
});

// ---------------------------------------------------------------------------------------------
// The wiring of the script, on a hand-made document: just enough of the DOM for the toggle and
// the submit guard, which no browser test covers.
// ---------------------------------------------------------------------------------------------

type Listener = (event: unknown) => void;

class FakeElement {
  constructor(private readonly hit: unknown) {}
  closest(selector: string) {
    return selector === "[data-grants-toggle]" ? this.hit : null;
  }
}

class FakeField extends FakeElement {
  value = "";
  defaultValue = "";
  checked = false;
  defaultChecked = false;
  options = ECOSYSTEMS.map((value) => ({ value, defaultSelected: false }));
  constructor(private readonly row: FakeRow) {
    super(null);
  }
  get selectedIndex() {
    return this.options.findIndex((option) => option.value === this.value);
  }
  override closest(selector: string) {
    return selector === "[data-grant-row]" ? this.row : null;
  }
}

class FakeNote {
  hidden = false;
  summary = { hidden: false };
  stale = { hidden: true };
  narrowed = { hidden: false };
  constructor(readonly id: string) {}
  querySelector(selector: string) {
    if (selector === "[data-grant-summary]") return this.summary;
    if (selector === "[data-grant-stale]") return this.stale;
    return null;
  }
  querySelectorAll(selector: string) {
    return selector === "[data-grant-narrowed]" ? [this.narrowed] : [];
  }
}

/** A row of a list: the fields by selector, as the script reads and writes them. */
class FakeRow {
  fields = new Map<string, FakeField>();
  /** The note a stored grant carries (summary, migration badge); `null` for a new row. */
  note: FakeNote | null = null;
  field(name: string) {
    let field = this.fields.get(name);
    if (!field) {
      field = new FakeField(this);
      this.fields.set(name, field);
    }
    return field;
  }
  querySelector(selector: string) {
    if (selector === "[data-grant-note]") return this.note;
    if (selector === "[data-grant-row]") return this;
    return this.field(selector.replace(/^\[data-field="(.+)"\]$/, "$1"));
  }
  appendChild(note: FakeNote) {
    this.note = note;
  }
  querySelectorAll() {
    return [];
  }
}

class FakeFieldset {
  textMode: boolean;
  text = { value: "" };
  error = { textContent: "", hidden: true };
  textPane: { hidden: boolean };
  rowsPane: { hidden: boolean };
  list = {
    rows: [] as FakeRow[],
    // The script empties the list by setting its text.
    set textContent(_value: string) {
      this.rows = [];
    },
    appendChild(row: FakeRow) {
      this.rows.push(row);
    },
  };
  toggle = { textContent: "Edit as text", hidden: true, closest: () => this as unknown };
  constructor(
    readonly role: string,
    readonly form: { hasAttribute(name: string): boolean },
    textMode: boolean,
    text: string,
  ) {
    this.textMode = textMode;
    this.text.value = text;
    this.textPane = { hidden: !textMode };
    this.rowsPane = { hidden: textMode };
  }
  getAttribute(name: string) {
    return { "data-grant-kind": this.role, "data-grant-role": this.role }[name] ?? null;
  }
  closest() {
    return this.form;
  }
  querySelector(selector: string) {
    switch (selector) {
      case "[data-grants-text-pane]":
        return this.textPane;
      case "[data-grants-rows-pane]":
        return this.rowsPane;
      case "[data-grants-text]":
        return this.text;
      case "[data-grants-text-error]":
        return this.error;
      case "[data-grant-rows]":
        return this.list;
      case "[data-grants-toggle]":
        return this.toggle;
      default:
        return null;
    }
  }
  querySelectorAll(selector: string) {
    return selector === "[data-grant-row]" ? this.list.rows : [];
  }
  row(index = 0) {
    const row = this.list.rows[index];
    if (!row) throw new Error("Missing grant row " + index);
    return row;
  }
  /** The grants the rows hold, the way `rowsOf` reads them. */
  rowValues() {
    return this.list.rows.map((row) => ({
      eco: row.field("eco").value,
      package: row.field("package").value,
      versions: row.field("versions").value,
      transitive: row.field("transitive").checked,
      dependency: row.field("dependency").checked,
    }));
  }
  /** Puts rows in, as the server renders them. */
  setValues(grants: Grant[]) {
    this.list.rows = grants.map((g) => {
      const row = new FakeRow();
      const eco = row.field("eco");
      eco.value = g.eco;
      for (const option of eco.options) option.defaultSelected = option.value === g.eco;
      const pkg = row.field("package");
      pkg.value = pkg.defaultValue = g.package;
      const versions = row.field("versions");
      versions.value = versions.defaultValue = g.versions;
      const transitive = row.field("transitive");
      transitive.checked = transitive.defaultChecked = g.transitive;
      const dependency = row.field("dependency");
      dependency.checked = dependency.defaultChecked = g.dependency === true;
      return row;
    });
  }
}

class FakeForm {
  fieldsets: FakeFieldset[] = [];
  hasAttribute() {
    return false;
  }
  querySelectorAll(selector: string) {
    return selector === "[data-grants]" ? this.fieldsets : [];
  }
}

/** Loads the script against a fake document; returns the listeners it registered. */
async function wire() {
  const res = await exports.default.fetch(new Request("https://registry.example/grants.js"));
  const source = await res.text();
  const listeners: Record<string, { fn: Listener; capture: boolean }[]> = {};
  const document = {
    addEventListener(type: string, fn: Listener, capture?: boolean) {
      (listeners[type] ??= []).push({ fn, capture: capture === true });
    },
    getElementById: () => ({
      content: {
        querySelector: () => ({ options: ECOSYSTEMS.map((value) => ({ value })) }),
        cloneNode: () => new FakeRow(),
      },
    }),
    querySelectorAll: () => [],
  };
  new Function("document", "HTMLFormElement", "Element", `${source}\nreturn GrantText;`)(
    document,
    FakeForm,
    FakeElement,
  );
  return {
    /** Sends a submit event; returns whether the script stopped it. */
    submit(form: FakeForm): boolean {
      let stopped = false;
      const event = {
        target: form,
        preventDefault: () => (stopped = true),
        stopImmediatePropagation: () => (stopped = true),
      };
      for (const l of listeners.submit ?? []) l.fn(event);
      return stopped;
    },
    click(fieldset: FakeFieldset) {
      for (const l of listeners.click ?? []) {
        l.fn({ target: new FakeElement(fieldset.toggle) });
      }
    },
    edit(target: FakeField, type = "input") {
      for (const l of listeners[type] ?? []) l.fn({ target });
    },
    capturesSubmit: (listeners.submit ?? []).every((l) => l.capture),
  };
}

describe("the script's wiring", () => {
  const EXPRESSIONS = [
    "npm:@acme/sdk:1.* || 2.0.0-beta.*:false",
    "composer:acme/sdk:1.2.* || 1.5.* @pre",
    "maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0",
    "nuget:Acme.SDK:1.2.0-* || =1.2.0",
    "cargo:acme-core:1.*:false:dependency",
  ];

  it("turns the text of EVERY grants list of a form into rows before it is sent", async () => {
    const page = await wire();
    expect(page.capturesSubmit).toBe(true);
    const form = new FakeForm();
    const read = new FakeFieldset("read", form, true, EXPRESSIONS[0] as string);
    const publish = new FakeFieldset("publish", form, true, EXPRESSIONS[1] as string);
    const yank = new FakeFieldset("yank", form, false, "");
    const del = new FakeFieldset("delete", form, true, "# nothing\n");
    form.fieldsets = [read, publish, yank, del];
    expect(page.submit(form)).toBe(false);
    expect(read.rowValues()).toEqual([
      {
        eco: "npm",
        package: "@acme/sdk",
        versions: "1.* || 2.0.0-beta.*",
        transitive: false,
        dependency: false,
      },
    ]);
    // Before the fix only the first list was converted.
    expect(publish.rowValues()).toEqual([
      {
        eco: "composer",
        package: "acme/sdk",
        versions: "1.2.* || 1.5.* @pre",
        transitive: true,
        dependency: false,
      },
    ]);
    expect(del.rowValues()).toEqual([]);
    expect(yank.rowValues()).toEqual([]);
  });

  it("stops the form, and shows the error in the list that has it, when a later list is invalid", async () => {
    const page = await wire();
    const form = new FakeForm();
    const read = new FakeFieldset("read", form, true, EXPRESSIONS[0] as string);
    const publish = new FakeFieldset("publish", form, true, "cargo:acme-core:1.*\nrubygems:x");
    form.fieldsets = [read, publish];
    expect(page.submit(form)).toBe(true);
    expect(publish.error.hidden).toBe(false);
    expect(publish.error.textContent).toContain("line 2: unknown ecosystem rubygems");
    expect(read.error.hidden).toBe(true);
    // The text stays, so nothing typed is lost.
    expect(publish.text.value).toContain("rubygems:x");
    expect(publish.textPane.hidden).toBe(false);
  });

  it("leaves a form without grants lists alone", async () => {
    const page = await wire();
    expect(page.submit(new FakeForm())).toBe(false);
  });

  it("keeps ambiguous Maven rows editable instead of granting every version", async () => {
    const page = await wire();
    const list = new FakeFieldset("read", new FakeForm(), false, "");
    for (const version of ["false", "true", "dependency"]) {
      list.setValues([grant("maven", "com.acme.*:*", version)]);
      page.click(list);
      expect(list.rowsPane.hidden).toBe(false);
      expect(list.error.hidden).toBe(false);
      expect(list.error.textContent).toContain("Maven grant 1");
      expect(list.row().field("versions").value).toBe(version);
    }
    list.row().field("versions").value = "1.*";
    page.click(list);
    expect(list.error.hidden).toBe(true);
    expect(list.text.value).toBe("maven:com.acme.*:*:1.*");
  });

  it("preserves Maven wildcard rows and their notes through toggles and text submission", async () => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, false, "");
    form.fieldsets = [list];
    list.setValues([
      grant("maven", "*"),
      grant("maven", "com.acme:*"),
      { ...grant("maven", "com.acme.*", "*", false), dependency: true },
      grant("maven", "com.acme.*:*"),
      grant("npm", "@acme/*"),
    ]);
    const saved = list.rowValues();
    const note = new FakeNote("saved");
    list.row(2).note = note;
    const lines = [
      "maven:*:*",
      "maven:com.acme:*:*",
      "maven:com.acme.*:*:false:dependency",
      "maven:com.acme.*:*:*",
      "npm:@acme/*:*",
    ].join("\n");
    for (let i = 0; i < 2; i++) {
      page.click(list);
      expect(list.text.value).toBe(lines);
      page.click(list);
      expect(list.rowValues()).toEqual(saved);
      expect(list.row(2).note).toBe(note);
    }
    page.click(list);
    list.text.value += "\nmaven:com.acme.*:*:1.*:false:dependency";
    expect(page.submit(form)).toBe(false);
    expect(list.rowValues()).toEqual([
      ...saved,
      { ...grant("maven", "com.acme.*:*", "1.*", false), dependency: true },
    ]);
    expect(list.row(2).note).toBe(note);
  });

  it("keeps full expressions through rows -> text -> rows -> text", async () => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, false, "");
    form.fieldsets = [list];
    const grants: Grant[] = [
      grant("npm", "@acme/sdk", "1.* || 2.0.0-beta.*", false),
      grant("composer", "acme/sdk", "1.2.* || 1.5.* @pre"),
      grant("maven", "com.acme:sdk", ">=2.0.0-rc.2 <3.0.0"),
      grant("nuget", "Acme.SDK", "1.2.0-* || =1.2.0"),
      { ...grant("cargo", "acme-core", "1.*", false), dependency: true },
    ];
    list.setValues(grants);
    // rows -> text
    page.click(list);
    expect(list.textPane.hidden).toBe(false);
    expect(list.text.value).toBe(EXPRESSIONS.join("\n"));
    expect(list.toggle.textContent).toBe("Edit as rows");
    // text -> rows
    page.click(list);
    expect(list.textPane.hidden).toBe(true);
    expect(list.rowValues()).toEqual(
      grants.map((g) => ({
        eco: g.eco,
        package: g.package,
        versions: g.versions,
        transitive: g.transitive,
        dependency: g.dependency === true,
      })),
    );
    // and once more to text
    page.click(list);
    expect(list.text.value).toBe(EXPRESSIONS.join("\n"));
  });

  it("stays in the text view, with the error, when the text is not a grant list", async () => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, true, "nonsense");
    form.fieldsets = [list];
    page.click(list);
    expect(list.textPane.hidden).toBe(false);
    expect(list.error.textContent).toContain("line 1: expected eco:package");
  });

  it("keeps the note of a saved grant when the rows are rebuilt, but not of an edited one", async () => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, false, "");
    form.fieldsets = [list];
    list.setValues([grant("npm", "@acme/a", "1.*"), grant("npm", "@acme/b", "3.*")]);
    const [saved, edited] = list.list.rows as [FakeRow, FakeRow];
    saved.note = new FakeNote("saved");
    edited.note = new FakeNote("edited");
    edited.field("versions").value = "2.*";
    page.click(list); // to text
    page.click(list); // back to rows
    const [first, second] = list.list.rows as [FakeRow, FakeRow];
    expect(first.note).toBe(saved.note);
    expect(first.field("versions").defaultValue).toBe("1.*");
    // The note of the edited row described other versions.
    expect(second.note).toBeNull();
    // The kept row is still "as saved": a second round trip keeps its note too.
    page.click(list);
    page.click(list);
    expect(list.list.rows[0]?.note).toBe(saved.note);
  });

  it.each([
    { name: "package", edited: "@acme/b", type: "input" },
    { name: "eco", edited: "cargo", type: "change" },
  ])("hides and restores the saved note when $name is edited and reverted", async (change) => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, false, "");
    form.fieldsets = [list];
    list.setValues([grant("npm", "@acme/a", "1.*")]);
    const note = new FakeNote("saved");
    list.row().note = note;

    page.click(list);
    page.click(list);
    const row = list.row();
    const field = row.field(change.name);
    const original = field.value;
    field.value = change.edited;
    page.edit(field, change.type);
    expect(note.hidden).toBe(true);
    field.value = original;
    page.edit(field, change.type);
    expect(note.hidden).toBe(false);
    expect(note.summary.hidden).toBe(false);
    expect(note.narrowed.hidden).toBe(false);

    field.value = change.edited;
    page.edit(field, change.type);
    page.click(list);
    page.click(list);
    expect(list.list.rows[0]?.note).toBeNull();
  });

  it.each(["transitive", "dependency"])(
    "hides the migration action while %s differs from the saved grant",
    async (name) => {
      const page = await wire();
      const form = new FakeForm();
      const list = new FakeFieldset("read", form, false, "");
      list.setValues([{ ...grant("npm", "@acme/a", "1.*", false), dependency: true }]);
      const note = new FakeNote("saved");
      list.row().note = note;
      page.click(list);
      page.click(list);

      const field = list.row().field(name);
      const original = field.checked;
      field.checked = !original;
      page.edit(field, "change");
      expect(note.hidden).toBe(false);
      expect(note.summary.hidden).toBe(false);
      expect(note.narrowed.hidden).toBe(true);
      field.checked = original;
      page.edit(field, "change");
      expect(note.narrowed.hidden).toBe(false);

      field.checked = !original;
      page.edit(field, "change");
      page.click(list);
      page.click(list);
      expect(list.row().note).toBeNull();
    },
  );

  it("keeps each migration action with its grant when text lines with different flags are reordered", async () => {
    const page = await wire();
    const form = new FakeForm();
    const list = new FakeFieldset("read", form, false, "");
    list.setValues([
      grant("npm", "@acme/a", "1.*"),
      grant("npm", "@acme/a", "1.*", false),
      { ...grant("npm", "@acme/a", "1.*", false), dependency: true },
    ]);
    const notes = [
      new FakeNote("original"),
      new FakeNote("non-transitive"),
      new FakeNote("dependency"),
    ];
    notes.forEach((note, index) => {
      list.row(index).note = note;
    });
    page.click(list);
    list.text.value = list.text.value.split("\n").reverse().join("\n");
    page.click(list);
    expect(list.list.rows.map((row) => row.note)).toEqual(notes.slice().reverse());
  });

  it("replaces the summary by a note to save while the versions differ from the saved ones", async () => {
    const page = await wire();
    const list = new FakeFieldset("read", new FakeForm(), false, "");
    list.setValues([grant("npm", "@acme/a", "1.*")]);
    const row = list.row();
    const note = new FakeNote("saved");
    row.note = note;
    const versions = row.field("versions");
    page.edit(versions);
    expect(note.summary.hidden).toBe(false);
    expect(note.stale.hidden).toBe(true);
    versions.value = "2.*";
    page.edit(versions);
    expect(note.summary.hidden).toBe(true);
    expect(note.stale.hidden).toBe(false);
    expect(note.narrowed.hidden).toBe(true);
    versions.value = " 1.* ";
    page.edit(versions);
    expect(note.summary.hidden).toBe(false);
    expect(note.stale.hidden).toBe(true);
    expect(note.narrowed.hidden).toBe(false);
    // A row without a summary (added in the browser) is left alone.
    const added = new FakeRow();
    const addedVersions = added.field("versions");
    addedVersions.value = "2.*";
    page.edit(addedVersions);
    expect(added.note).toBeNull();
  });
});
