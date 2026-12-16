// Serverless Registry panel: the grants of a credential as text, next to the rows.
// One grant per line in the shorthand of `sreg` and docs/api.md 5.1,
// `eco:package[:versions[:transitive]]`, so a list can be copied, pasted and kept in a file.
// The rows stay the form: the text is read into rows (and the rows into text) when the view
// is switched and when the form is sent, so the code that saves them does not change. The
// Worker validates the grants as before. It also helps to fill them in: name suggestions, the
// "Add packages…" picker (a package group is expanded into plain rows at that moment; a grant
// never knows about groups) and a live preview from `POST /api/v1/grants/check`. All of it is
// optional: without scripts the form works as it is. No dependencies, no inline scripts.
"use strict";

// The pure part: lines <-> grants. `GrantText` is a global of the classic script, which the
// tests read the same way.
const GrantText = (function () {
  // The first two `:` split `eco:package:versions` (for maven, whose names are
  // `group:artifact`, the first three); a rest that ends in `:true` or `:false` is `transitive`,
  // so versions with colons or commas (`>=1.4, <2`) stay intact. Mirrors `parseGrantShorthand`
  // in src/core/grants.ts and `Grant::parse_shorthand` of the CLI.
  // `opens` is the `transitive` of a line without the suffix: `true` for credential grants,
  // `false` for the public grants, which open no dependencies unless told to.
  function parseLine(line, ecosystems, opens) {
    const first = line.indexOf(":");
    if (first === -1) {
      throw new Error("expected eco:package[:versions[:transitive]]");
    }
    const eco = line.slice(0, first).trim();
    if (ecosystems.indexOf(eco) === -1) {
      throw new Error("unknown ecosystem " + eco + " (use " + ecosystems.join(", ") + ")");
    }
    const nameColon = eco === "maven" ? line.indexOf(":", first + 1) : first;
    const second = nameColon === -1 ? -1 : line.indexOf(":", nameColon + 1);
    const pkg = (second === -1 ? line.slice(first + 1) : line.slice(first + 1, second)).trim();
    if (pkg === "") throw new Error("missing package");
    let versions = second === -1 ? "*" : line.slice(second + 1);
    let transitive = opens;
    let dependency = false;
    const marker = /(?:^|:)dependency$/.exec(versions);
    if (marker !== null) {
      dependency = true;
      versions = versions.slice(0, marker.index);
    }
    const suffix = /:(true|false)$/.exec(versions);
    if (suffix !== null) {
      transitive = suffix[1] === "true";
      versions = versions.slice(0, suffix.index);
    }
    const grant = {
      eco: eco,
      package: pkg,
      versions: versions.trim() || "*",
      transitive: transitive,
    };
    if (dependency) grant.dependency = true;
    return grant;
  }

  // Throws an Error naming the line (`line 3: …`); blank lines and `#` comments are skipped.
  function parse(text, ecosystems, opens) {
    const byDefault = opens !== false;
    const grants = [];
    text.split(/\r?\n/).forEach(function (raw, index) {
      const line = raw.trim();
      if (line === "" || line.charAt(0) === "#") return;
      try {
        grants.push(parseLine(line, ecosystems, byDefault));
      } catch (err) {
        throw new Error("line " + (index + 1) + ": " + err.message, { cause: err });
      }
    });
    return grants;
  }

  // `transitive` only means something for read grants, so it is written for those only, and
  // only when it differs from the default (`opens`: on, except for the public grants).
  function format(grants, withTransitive, opens) {
    const byDefault = opens !== false;
    return grants
      .map(function (g) {
        const line = g.eco + ":" + g.package + ":" + (g.versions || "*");
        const flags =
          withTransitive && (g.transitive !== false) !== byDefault
            ? byDefault
              ? ":false"
              : ":true"
            : "";
        return line + flags + (withTransitive && g.dependency === true ? ":dependency" : "");
      })
      .join("\n");
  }

  return { parse: parse, format: format };
})();

// The pure part of the picker and the preview: which grants a pick adds and what the check
// says about a row. `GrantPicker` is a global of the classic script, like `GrantText`.
const GrantPicker = (function () {
  // `eco:name` as the checklist writes it. Split at the FIRST colon only: a Maven name is
  // `group:artifact` and keeps its own colon.
  function parseKey(key) {
    const at = key.indexOf(":");
    return { eco: key.slice(0, at), name: key.slice(at + 1) };
  }

  // npm, Composer, NuGet and Swift names compare without regard to case (`foldCase` in
  // src/core/grants.ts); cargo, generic and Maven names as written.
  function fold(eco, name) {
    return eco === "npm" || eco === "composer" || eco === "nuget" || eco === "swift"
      ? name.toLowerCase()
      : name;
  }

  // The candidates (`{eco, name}`) that have no grant yet for the same package and the same
  // versions: picking twice, or a package that is already in the list, adds nothing.
  function missing(existing, candidates, versions) {
    const wanted = (versions || "").trim() || "*";
    return candidates.filter(function (candidate) {
      return !existing.some(function (grant) {
        return (
          grant.eco === candidate.eco &&
          fold(grant.eco, grant.package) === fold(candidate.eco, candidate.name) &&
          ((grant.versions || "").trim() || "*") === wanted
        );
      });
    });
  }

  function plural(count, noun) {
    return count + " " + noun + (count === 1 ? "" : "s");
  }

  // What a row matches, in the words of `grantHint` in src/pages/credentials.ts, so a hint is
  // the same whether the server or the script wrote it. `match` is `{packages, versions}`.
  function hintText(match, disabled) {
    if (disabled) return "This ecosystem is not enabled.";
    if (match.packages === 0) return "Matches no package.";
    if (match.versions === 0) return "Matches no version of this package.";
    return (
      "Matches " +
      plural(match.packages, "package") +
      ", " +
      plural(match.versions, "version") +
      "."
    );
  }

  // Whether the hint is in the warning style.
  function hintWarns(match, disabled) {
    return disabled || match.versions === 0;
  }

  // The warnings that are not about one row's match (the row-level ones show on their row), as
  // the server lists them. `grants` are the grants that were checked; `grant` is 1-based.
  const LIST_CODES = ["not_transitive", "unsatisfiable", "all_yanked"];

  function listWarnings(check, grants) {
    return check.warnings
      .filter(function (w) {
        return LIST_CODES.indexOf(w.code) !== -1;
      })
      .map(function (w) {
        const grant = typeof w.grant === "number" ? grants[w.grant] : undefined;
        return {
          code: w.code,
          grant: grant === undefined ? null : w.grant + 1,
          label:
            grant === undefined ? null : grant.eco + ":" + grant.package + ":" + grant.versions,
          message: w.message,
        };
      });
  }

  return {
    parseKey: parseKey,
    missing: missing,
    hintText: hintText,
    hintWarns: hintWarns,
    listWarnings: listWarnings,
  };
})();

// The wiring: only in a browser, only on forms that have grants.
if (typeof document !== "undefined") {
  (function () {
    let keys = 0;

    function pane(fieldset, name) {
      return fieldset.querySelector("[data-grants-" + name + "-pane]");
    }

    // The ecosystems this registry serves: the options of the row template's select.
    function ecosystems() {
      const template = document.getElementById("grant-row");
      const select = template ? template.content.querySelector('[data-field="eco"]') : null;
      return select
        ? Array.prototype.map.call(select.options, function (option) {
            return option.value;
          })
        : [];
    }

    // The rows that name a package (an empty row is no grant) with the grant each one holds.
    function filledRows(fieldset) {
      const out = [];
      fieldset.querySelectorAll("[data-grant-row]").forEach(function (row) {
        const field = function (name) {
          return row.querySelector('[data-field="' + name + '"]');
        };
        const pkg = field("package").value.trim();
        if (pkg === "") return;
        out.push({
          row: row,
          grant: {
            eco: field("eco").value,
            package: pkg,
            versions: field("versions").value.trim() || "*",
            transitive: field("transitive").checked,
            dependency: field("dependency") ? field("dependency").checked : false,
          },
        });
      });
      return out;
    }

    function rowsOf(fieldset) {
      return filledRows(fieldset).map(function (entry) {
        return entry.grant;
      });
    }

    // A row of `grant` from the page's row template, with a key of its own (it pairs
    // `grant_transitive`), not yet in the list. As in `addGrantRow` of app.js, the field names
    // carry the role of the list in the create form (two lists).
    function buildRow(fieldset, grant, prefix) {
      const template = document.getElementById("grant-row");
      if (!template) return null;
      const row = template.content.cloneNode(true);
      const key = prefix + ++keys;
      const role = fieldset.getAttribute("data-grant-role");
      if (role && fieldset.closest("form").hasAttribute("data-credential-form")) {
        row.querySelectorAll("[name]").forEach(function (input) {
          input.name = role + "_" + input.name;
        });
      }
      row.querySelector("[data-grant-key]").value = key;
      const transitive = row.querySelector('[data-field="transitive"]');
      transitive.value = key;
      transitive.checked = grant.transitive;
      const dependency = row.querySelector('[data-field="dependency"]');
      if (dependency) {
        dependency.value = key;
        dependency.checked = grant.dependency === true;
      }
      row.querySelector('[data-field="eco"]').value = grant.eco;
      row.querySelector('[data-field="package"]').value = grant.package;
      row.querySelector('[data-field="versions"]').value = grant.versions;
      return row;
    }

    // Replaces the rows with one per grant, built from the page's row template.
    function setRows(fieldset, grants) {
      const rows = fieldset.querySelector("[data-grant-rows]");
      if (!document.getElementById("grant-row") || !rows) return;
      rows.textContent = "";
      grants.forEach(function (grant) {
        rows.appendChild(buildRow(fieldset, grant, "text-"));
      });
    }

    function showError(fieldset, message) {
      const error = fieldset.querySelector("[data-grants-text-error]");
      error.textContent = message || "";
      error.hidden = !message;
    }

    // The `transitive` of a grant that does not say: off for the public grants.
    function opensByDefault(fieldset) {
      return fieldset.getAttribute("data-transitive-default") !== "false";
    }

    function inTextMode(fieldset) {
      return !pane(fieldset, "text").hidden;
    }

    // Text -> rows. False (the error shown, the text kept) when a line is not a grant.
    function applyText(fieldset) {
      const text = fieldset.querySelector("[data-grants-text]");
      const read = fieldset.getAttribute("data-grant-kind") === "read";
      try {
        const grants = GrantText.parse(text.value, ecosystems(), opensByDefault(fieldset));
        // `dependency` only means something for read grants.
        setRows(
          fieldset,
          read
            ? grants
            : grants.map(function (g) {
                return {
                  eco: g.eco,
                  package: g.package,
                  versions: g.versions,
                  transitive: g.transitive,
                };
              }),
        );
      } catch (err) {
        showError(fieldset, err.message);
        return false;
      }
      showError(fieldset, "");
      return true;
    }

    function show(fieldset, mode) {
      const toggle = fieldset.querySelector("[data-grants-toggle]");
      if (mode === "text") {
        const read = fieldset.getAttribute("data-grant-kind") === "read";
        fieldset.querySelector("[data-grants-text]").value = GrantText.format(
          rowsOf(fieldset),
          read,
          opensByDefault(fieldset),
        );
        showError(fieldset, "");
      } else if (!applyText(fieldset)) {
        return;
      }
      pane(fieldset, "text").hidden = mode !== "text";
      pane(fieldset, "rows").hidden = mode === "text";
      toggle.textContent = mode === "text" ? "Edit as rows" : "Edit as text";
      // The preview follows the rows; the text may have changed them.
      if (mode !== "text") schedule(fieldset);
    }

    document.addEventListener("click", function (event) {
      const target = event.target instanceof Element ? event.target : null;
      const toggle = target ? target.closest("[data-grants-toggle]") : null;
      if (!toggle) return;
      const fieldset = toggle.closest("[data-grants]");
      show(fieldset, inTextMode(fieldset) ? "rows" : "text");
    });

    // A form sent from the text view: the text becomes the rows first (capturing, so before
    // `app.js` reads them); a line that is not a grant stops the form.
    document.addEventListener(
      "submit",
      function (event) {
        const form = event.target instanceof HTMLFormElement ? event.target : null;
        const fieldset = form ? form.querySelector("[data-grants]") : null;
        if (!fieldset || !pane(fieldset, "text") || !inTextMode(fieldset)) return;
        if (!applyText(fieldset)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      true,
    );

    // --- Name suggestions: the datalist of the row's ecosystem. -------------------------
    // Set when a package field gets the focus (so rows added later and rows rebuilt from text
    // need nothing of their own) and when the ecosystem changes.
    function suggest(row) {
      const field = row.querySelector('[data-field="package"]');
      const eco = row.querySelector('[data-field="eco"]');
      if (!field || !eco) return;
      const id = "grant-packages-" + eco.value;
      if (document.getElementById(id)) field.setAttribute("list", id);
      else field.removeAttribute("list");
    }

    document.addEventListener("focusin", function (event) {
      const target = event.target instanceof Element ? event.target : null;
      const field = target ? target.closest('[data-field="package"]') : null;
      const row = field ? field.closest("[data-grant-row]") : null;
      if (row && row.closest("[data-grants]")) suggest(row);
    });

    document.querySelectorAll("[data-grants] [data-grant-row]").forEach(suggest);

    // --- Live preview: POST /api/v1/grants/check as the rows change. ------------------------
    const DEBOUNCE = 400;
    // Per fieldset: the timer, the request in flight, the body last checked.
    const previews = new WeakMap();

    function previewState(fieldset) {
      let state = previews.get(fieldset);
      if (!state) {
        state = { timer: 0, controller: null, last: "" };
        previews.set(fieldset, state);
      }
      return state;
    }

    function checks(fieldset) {
      return fieldset.hasAttribute("data-grants-check");
    }

    function schedule(fieldset) {
      if (!checks(fieldset)) return;
      const state = previewState(fieldset);
      clearTimeout(state.timer);
      state.timer = setTimeout(function () {
        preview(fieldset);
      }, DEBOUNCE);
    }

    // The saved grants are all "Effective access" shows: say so once the rows are edited.
    function markEdited(fieldset) {
      if (fieldset.getAttribute("data-grant-role") !== "read") return;
      const note = document.querySelector("[data-effective-stale]");
      if (note) note.hidden = false;
    }

    function setHint(row, text, warn, stale) {
      const hint = row.querySelector("[data-grant-hint]");
      if (!hint) return;
      hint.textContent = text;
      hint.classList.toggle("warn", warn);
      hint.classList.toggle("stale", stale);
    }

    function setStatus(fieldset, message) {
      const status = fieldset.querySelector("[data-grants-check-status]");
      if (!status) return;
      status.textContent = message || "";
      status.hidden = !message;
      fieldset.querySelectorAll("[data-grant-hint]").forEach(function (hint) {
        hint.classList.toggle("stale", !!message);
      });
    }

    // Rebuilt with DOM methods and `textContent`: the messages hold package names.
    function showWarnings(fieldset, items, incomplete) {
      const list = fieldset.querySelector("[data-grant-warnings]");
      if (list) {
        list.textContent = "";
        items.forEach(function (item) {
          const li = document.createElement("li");
          li.setAttribute("data-warning", item.code);
          if (item.grant !== null) {
            const strong = document.createElement("strong");
            strong.textContent = "Grant " + item.grant;
            const code = document.createElement("code");
            code.textContent = item.label;
            li.append(strong, " (", code, "): ");
          }
          li.append(item.message);
          list.appendChild(li);
        });
        list.hidden = items.length === 0;
      }
      const note = fieldset.querySelector("[data-grant-yank-incomplete]");
      if (note) note.hidden = !incomplete;
    }

    function showCheck(fieldset, entries, check) {
      const rows = fieldset.querySelectorAll("[data-grant-row]");
      const hinted = new Set(
        entries.map(function (entry) {
          return entry.row;
        }),
      );
      // Rows without a package were not sent: their hint is empty.
      rows.forEach(function (row) {
        if (!hinted.has(row)) setHint(row, "", false, false);
      });
      entries.forEach(function (entry, i) {
        const match = check.grants[i];
        if (!match) return setHint(entry.row, "", false, false);
        const disabled = check.warnings.some(function (w) {
          return w.grant === i && w.code === "ecosystem_disabled";
        });
        setHint(
          entry.row,
          GrantPicker.hintText(match, disabled),
          GrantPicker.hintWarns(match, disabled),
          false,
        );
      });
      showWarnings(
        fieldset,
        GrantPicker.listWarnings(
          check,
          entries.map(function (entry) {
            return entry.grant;
          }),
        ),
        check.yankCheckIncomplete === true,
      );
      setStatus(fieldset, "");
    }

    // The text view is not previewed: its lines are only grants once they are read into rows,
    // which happens when the view is switched back (that schedules a preview).
    function preview(fieldset) {
      if (!checks(fieldset) || fieldset.hidden || inTextMode(fieldset)) return;
      const state = previewState(fieldset);
      const entries = filledRows(fieldset);
      if (entries.length === 0) {
        if (state.controller) state.controller.abort();
        state.controller = null;
        state.last = "";
        showCheck(fieldset, [], { grants: [], warnings: [], yankCheckIncomplete: false });
        return;
      }
      const role = fieldset.getAttribute("data-grant-role") || "read";
      const form = fieldset.closest("form");
      const include = form ? form.querySelector('input[name="include_public"]') : null;
      const body = JSON.stringify({
        role: role,
        grants: entries.map(function (entry) {
          return entry.grant;
        }),
        include_public: role === "read" && include !== null && include.checked,
      });
      if (body === state.last) return;
      // Only the latest request counts: an older one is cancelled, and its answer ignored.
      if (state.controller) state.controller.abort();
      const controller = new AbortController();
      state.controller = controller;
      fetch(fieldset.getAttribute("data-grants-check"), {
        method: "POST",
        headers: {
          "X-Requested-With": "fetch",
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        credentials: "same-origin",
        body: body,
        signal: controller.signal,
      })
        .then(function (response) {
          return response
            .json()
            .catch(function () {
              return {};
            })
            .then(function (data) {
              if (!response.ok) {
                throw new Error(data.message || "The check failed (" + response.status + ").");
              }
              return data;
            });
        })
        .then(function (check) {
          if (state.controller !== controller) return;
          state.last = body;
          showCheck(fieldset, entries, check);
        })
        .catch(function (err) {
          if (state.controller !== controller) return;
          // Keep the last hints, dimmed, and say why they are old.
          state.last = "";
          setStatus(
            fieldset,
            err instanceof TypeError ? "The grants could not be checked right now." : err.message,
          );
        });
    }

    // The fieldset an event came from. The path is read, not `closest`, because a row that
    // "Remove" took out of the page no longer has one.
    function fieldsetOf(event) {
      const path = event.composedPath ? event.composedPath() : [];
      for (const node of path) {
        if (node instanceof Element && node.hasAttribute("data-grants")) return node;
      }
      return null;
    }

    function edited(event) {
      const fieldset = fieldsetOf(event);
      if (!fieldset) return;
      markEdited(fieldset);
      schedule(fieldset);
    }

    document.addEventListener("input", edited);
    document.addEventListener("change", function (event) {
      edited(event);
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const eco = target.closest('[data-field="eco"]');
      if (eco) suggest(eco.closest("[data-grant-row]"));
      // The switch is outside the fieldset but changes what the read grants reach.
      if (target.matches('input[name="include_public"]') && target.form) {
        target.form
          .querySelectorAll('[data-grants-check][data-grant-role="read"]')
          .forEach(function (fieldset) {
            markEdited(fieldset);
            schedule(fieldset);
          });
      }
      // A role switched on shows its list: check what it already holds.
      if (target.closest("[data-kind]")) {
        document.querySelectorAll("[data-grants-check]").forEach(schedule);
      }
    });
    document.addEventListener("click", function (event) {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || !target.closest("[data-add-grant], [data-remove-grant]")) return;
      edited(event);
    });

    // A form that came with rows but no hints (the create form after a refused post).
    document.querySelectorAll("[data-grants-check]").forEach(function (fieldset) {
      const unhinted = Array.prototype.some.call(
        fieldset.querySelectorAll("[data-grant-row]"),
        function (row) {
          const hint = row.querySelector("[data-grant-hint]");
          return hint !== null && hint.textContent === "";
        },
      );
      if (unhinted) schedule(fieldset);
    });

    // --- The picker: "Add packages…" opens the dialog of the page. -------------------------
    const dialog = document.getElementById("grant-picker");
    const canPick = dialog !== null && typeof dialog.showModal === "function";
    let target = null;

    function part(name) {
      return dialog.querySelector("[data-picker-" + name + "]");
    }

    function boxes() {
      return Array.prototype.slice.call(dialog.querySelectorAll("[data-picker-item] input"));
    }

    function shownBoxes() {
      return boxes().filter(function (box) {
        return !box.closest("[data-picker-item]").hidden;
      });
    }

    function pickedCount() {
      part("count").textContent = String(
        boxes().filter(function (box) {
          return box.checked;
        }).length,
      );
    }

    // Hides the packages the filters rule out: the name (a substring, ignoring case), the
    // ecosystem and the group. A chosen group covers its subgroups (`data-groups` lists them).
    function filterPicker() {
      const text = part("filter").value.trim().toLowerCase();
      const eco = part("eco").value;
      const group = part("group");
      const choice = group.value;
      const covered = group.selectedOptions[0]
        ? (group.selectedOptions[0].getAttribute("data-groups") || "").split(" ")
        : [];
      let shown = 0;
      boxes().forEach(function (box) {
        const inGroup = box.getAttribute("data-group");
        const matches =
          box.value.toLowerCase().indexOf(text) !== -1 &&
          (eco === "" || box.getAttribute("data-eco") === eco) &&
          (choice === "" || (choice === "_" ? inGroup === "" : covered.indexOf(inGroup) !== -1));
        box.closest("[data-picker-item]").hidden = !matches;
        if (matches) shown++;
      });
      part("empty").hidden = shown !== 0;
    }

    function resetPicker() {
      boxes().forEach(function (box) {
        box.checked = false;
      });
      part("note").hidden = true;
      pickedCount();
    }

    // The grants a pick adds to a fieldset: one per checked package that has no grant with
    // the same versions yet. The group is only how they were chosen: these are plain rows.
    function addPicked() {
      const versions = part("versions").value.trim() || "*";
      const chosen = boxes()
        .filter(function (box) {
          return box.checked;
        })
        .map(function (box) {
          return GrantPicker.parseKey(box.value);
        });
      const read = target.getAttribute("data-grant-kind") === "read";
      const opens = opensByDefault(target);
      let existing;
      if (inTextMode(target)) {
        try {
          existing = GrantText.parse(
            target.querySelector("[data-grants-text]").value,
            ecosystems(),
            opens,
          );
        } catch (err) {
          dialog.close();
          showError(target, err.message);
          return;
        }
      } else {
        existing = rowsOf(target);
      }
      const added = GrantPicker.missing(existing, chosen, versions).map(function (c) {
        return { eco: c.eco, package: c.name, versions: versions, transitive: opens };
      });
      if (added.length === 0) {
        const note = part("note");
        note.textContent =
          chosen.length === 0
            ? "Check at least one package."
            : "Every checked package already has a grant with these versions.";
        note.hidden = false;
        return;
      }
      if (inTextMode(target)) {
        const text = target.querySelector("[data-grants-text]");
        const lines = GrantText.format(added, read, opens);
        text.value =
          text.value === "" || /\n$/.test(text.value)
            ? text.value + lines
            : text.value + "\n" + lines;
      } else {
        const rows = target.querySelector("[data-grant-rows]");
        // The blank row a new form starts with would only be in the way above the picked ones.
        rows.querySelectorAll("[data-grant-row]").forEach(function (row) {
          if (row.querySelector('[data-field="package"]').value.trim() === "") row.remove();
        });
        added.forEach(function (grant) {
          rows.appendChild(buildRow(target, grant, "picked-"));
        });
      }
      markEdited(target);
      schedule(target);
      resetPicker();
      dialog.close();
    }

    if (canPick) {
      document.querySelectorAll("[data-grants-picker]").forEach(function (button) {
        button.hidden = false;
      });

      document.addEventListener("click", function (event) {
        const el = event.target instanceof Element ? event.target : null;
        if (!el) return;
        const open = el.closest("[data-grants-picker]");
        if (open) {
          // A fresh pick for every list: what was checked for another list does not carry over.
          target = open.closest("[data-grants]");
          resetPicker();
          filterPicker();
          dialog.showModal();
          part("filter").focus();
          return;
        }
        if (!dialog.contains(el)) return;
        if (el.closest("[data-picker-all]")) {
          shownBoxes().forEach(function (box) {
            box.checked = true;
          });
          pickedCount();
        } else if (el.closest("[data-picker-clear]")) {
          boxes().forEach(function (box) {
            box.checked = false;
          });
          pickedCount();
        } else if (el.closest("[data-picker-add]")) {
          if (target) addPicked();
        } else if (el.closest("[data-picker-cancel]")) {
          dialog.close();
        }
      });
      dialog.addEventListener("input", function (event) {
        if (event.target === part("filter")) filterPicker();
      });
      dialog.addEventListener("change", function (event) {
        const el = event.target;
        if (el === part("eco") || el === part("group")) filterPicker();
        else pickedCount();
      });
    }

    // The toggle needs scripts, so it is rendered hidden.
    document.querySelectorAll("[data-grants-toggle]").forEach(function (toggle) {
      toggle.hidden = false;
    });
  })();
}
