/**
 * A minimal document for the tests of the panel's scripts: built from the HTML the pages really
 * render (parsed by the runtime's `HTMLRewriter`), with just the parts of the DOM that
 * `public/grants.js` uses. Selectors: tags and attributes, descendants and lists of them.
 */

type Child = El | string;
interface FakeEvent {
  type: string;
  target: El;
  stopped: boolean;
  composedPath(): El[];
  preventDefault(): void;
  stopImmediatePropagation(): void;
}

function matchesCompound(el: El, compound: string): boolean {
  const tag = /^[a-z]+/.exec(compound)?.[0];
  if (tag !== undefined && el.tag !== tag) return false;
  return [...compound.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].every(
    ([, name, value]) =>
      el.hasAttribute(name as string) &&
      (value === undefined || el.getAttribute(name as string) === value),
  );
}

export class El {
  children: Child[] = [];
  parent: El | null = null;
  /** The content of a `<template>`, which is no part of the document. */
  content: El | null = null;
  open = false;
  private attrs = new Map<string, string>();
  private listeners: { type: string; fn: (event: FakeEvent) => void }[] = [];
  private typed: string | undefined;
  private ticked: boolean | undefined;

  constructor(readonly tag: string) {}

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attrs.has(name);
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  private flag(name: string, on: boolean) {
    if (on) this.attrs.set(name, "");
    else this.attrs.delete(name);
  }

  get hidden() {
    return this.hasAttribute("hidden");
  }
  set hidden(on: boolean) {
    this.flag("hidden", on);
  }
  get defaultSelected() {
    return this.hasAttribute("selected");
  }
  set defaultSelected(on: boolean) {
    this.flag("selected", on);
  }
  get defaultChecked() {
    return this.hasAttribute("checked");
  }
  set defaultChecked(on: boolean) {
    this.flag("checked", on);
  }
  get checked() {
    return this.ticked ?? this.defaultChecked;
  }
  set checked(on: boolean) {
    this.ticked = on;
  }
  get name() {
    return this.getAttribute("name") ?? "";
  }
  set name(value: string) {
    this.setAttribute("name", value);
  }
  get defaultValue() {
    return this.getAttribute("value") ?? "";
  }
  set defaultValue(value: string) {
    this.setAttribute("value", value);
  }
  get value(): string {
    if (this.tag === "select") return this.selectedOptions[0]?.value ?? "";
    return this.typed ?? this.defaultValue;
  }
  set value(value: string) {
    this.typed = value;
  }
  get options() {
    return this.querySelectorAll("option");
  }
  get selectedOptions(): El[] {
    const { options, typed } = this;
    const chosen =
      typed === undefined
        ? (options.find((o) => o.defaultSelected) ?? options[0])
        : options.find((o) => o.value === typed);
    return chosen ? [chosen] : [];
  }
  get selectedIndex() {
    return this.options.indexOf(this.selectedOptions[0] as El);
  }
  get form() {
    return this.closest("form");
  }
  readonly classList = {
    toggle: (name: string, on: boolean) => {
      const names = new Set((this.getAttribute("class") ?? "").split(" "));
      if (on) names.add(name);
      else names.delete(name);
      this.setAttribute("class", [...names].join(" "));
    },
    contains: (name: string) => (this.getAttribute("class") ?? "").split(" ").includes(name),
  };

  get textContent(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(text: string) {
    for (const child of this.children) if (child instanceof El) child.parent = null;
    this.children = text === "" ? [] : [text];
  }
  append(...nodes: Child[]) {
    for (const node of nodes) {
      if (typeof node === "string") {
        this.children.push(node);
      } else if (node.tag === "#fragment") {
        this.append(...node.children.splice(0));
      } else {
        node.remove();
        node.parent = this;
        this.children.push(node);
      }
    }
  }
  appendChild(node: El) {
    this.append(node);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  cloneNode(): El {
    const copy = new El(this.tag);
    copy.attrs = new Map(this.attrs);
    copy.append(...this.children.map((c) => (typeof c === "string" ? c : c.cloneNode())));
    return copy;
  }

  private path(): El[] {
    return [this, ...(this.parent?.path() ?? [])];
  }
  contains(other: El) {
    return other.path().includes(this);
  }
  matches(selector: string): boolean {
    return selector.split(",").some((option) => {
      const parts = option.trim().split(/\s+/);
      if (!matchesCompound(this, parts.pop() as string)) return false;
      let above = this.parent;
      for (const part of parts.reverse()) {
        while (above && !matchesCompound(above, part)) above = above.parent;
        if (!above) return false;
        above = above.parent;
      }
      return true;
    });
  }
  closest(selector: string): El | null {
    return this.path().find((el) => el.matches(selector)) ?? null;
  }
  querySelectorAll(selector: string): El[] {
    return this.children.flatMap((c) =>
      typeof c === "string"
        ? []
        : [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)],
    );
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  /** `querySelector` for a test that knows the element is there. */
  get(selector: string): El {
    const found = this.querySelector(selector);
    if (!found) throw new Error(`Nothing matches ${selector}`);
    return found;
  }

  // Of the document.
  getElementById(id: string) {
    return this.querySelector(`[id="${id}"]`);
  }
  createElement(tag: string) {
    return new El(tag);
  }

  // Of the dialog.
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  focus() {
    // Nothing follows the focus here.
  }

  addEventListener(type: string, fn: (event: FakeEvent) => void) {
    this.listeners.push({ type, fn });
  }
  /** Sends an event up from this element; returns whether a listener stopped it. */
  dispatch(type: string): boolean {
    const path = this.path();
    const event: FakeEvent = {
      type,
      target: this,
      stopped: false,
      composedPath: () => path,
      preventDefault: () => (event.stopped = true),
      stopImmediatePropagation: () => (event.stopped = true),
    };
    for (const el of path) {
      for (const listener of el.listeners) if (listener.type === type) listener.fn(event);
    }
    return event.stopped;
  }
}

export class FormEl extends El {}

/** The document of a rendered page. */
export async function parseDocument(html: string): Promise<El> {
  const root = new El("#document");
  let current = root;
  const rewriter = new HTMLRewriter()
    .on("*", {
      element(element) {
        const el = element.tagName === "form" ? new FormEl("form") : new El(element.tagName);
        for (const [name, value] of element.attributes)
          el.setAttribute(name as string, value ?? "");
        const outer = current;
        outer.append(el);
        try {
          element.onEndTag(() => {
            current = outer;
          });
        } catch {
          return; // A void element: no end tag, no content.
        }
        if (el.tag === "template") el.content = new El("#fragment");
        current = el.content ?? el;
      },
    })
    .onDocument({
      text(chunk) {
        if (chunk.text !== "") current.append(chunk.text);
      },
    });
  await rewriter.transform(new Response(html)).text();
  return root;
}
