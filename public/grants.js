// Serverless Registry panel: the grants of a credential as text, next to the rows.
// One grant per line in the shorthand of `sreg` and docs/api.md 5.1,
// `eco:package[:versions][:true|:false][:dependency]`, so a list can be copied, pasted and kept in
// a file. The versions are an expression of the shared grant syntax (`1.* || 2.0.0-beta.*`,
// `>=1.2.0 <2.0.0 @pre`, ...): this script never reads them, it only moves the text between the
// rows and the text view, spaces, `||`, `*` and `@pre` included.
// The rows stay the form: the text is read into rows (and the rows into text) when the view
// is switched and when the form is sent, so the code that saves them does not change. The
// Worker validates the grants (and says which clause is wrong). The script also helps to fill
// them in: name suggestions, the "Add packages…" picker (a package group is expanded into plain
// rows at that moment; a grant never knows about groups) and a live preview from
// `POST /api/v1/grants/check`. All of it is optional: without scripts the form shows the saved
// grants as they are. No dependencies, no inline scripts.
"use strict";

// The pure part: lines <-> grants. `GrantText` is a global of the classic script, which the
// tests read the same way.
const GrantText = (function () {
  // Mirrors `parseGrantShorthand` in src/core/grants.ts and `Grant::parse_shorthand` of the CLI.
  // Maven coordinates contain a colon, but `*` and legacy prefixes are complete packages.
  // In `maven:com.acme.*:*:false` the second star is the version. The subgroup pattern
  // `com.acme.*:*` needs its own explicit version, as in `maven:com.acme.*:*:1.*`.
  function packageEnd(line, eco, first) {
    const colon = line.indexOf(":", first + 1);
    if (eco !== "maven" || colon === -1) return colon;
    const group = line.slice(first + 1, colon).trim();
    if (!group.endsWith("*")) return line.indexOf(":", colon + 1);
    if (group.endsWith(".*") && line.startsWith(":*:", colon)) {
      const version = line
        .slice(colon + 3)
        .split(":", 1)[0]
        .trim();
      if (version && !["true", "false", "dependency"].includes(version)) return colon + 2;
    }
    return colon;
  }

  // `opens` is the `transitive` of a line without the suffix: `true` for credential grants,
  // `false` for the public grants, which open no dependencies unless told to.
  function parseLine(line, ecosystems, opens) {
    const first = line.indexOf(":");
    if (first === -1) {
      throw new Error("expected eco:package[:versions] (see the cheat sheet)");
    }
    const eco = line.slice(0, first).trim();
    if (ecosystems.indexOf(eco) === -1) {
      throw new Error("unknown ecosystem " + eco + " (use " + ecosystems.join(", ") + ")");
    }
    const second = packageEnd(line, eco, first);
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
      .map(function (g, index) {
        const line = g.eco + ":" + g.package + ":" + (g.versions || "*");
        const flags =
          withTransitive && (g.transitive !== false) !== byDefault
            ? byDefault
              ? ":false"
              : ":true"
            : "";
        const text = line + flags + (withTransitive && g.dependency === true ? ":dependency" : "");
        // An unfinished Maven row can look like a different grant in shorthand. For example,
        // "false" in Versions after group.*:* would become a flag on an all-versions grant.
        if (g.eco === "maven") {
          const parsed = parseLine(text, [g.eco], byDefault);
          if (parsed.package !== g.package || parsed.versions !== (g.versions || "*")) {
            throw new Error(
              "Maven grant " +
                (index + 1) +
                " cannot be shown as text. Check Package and Versions.",
            );
          }
        }
        return text;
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

  // Whether the filters of the dialog show a candidate (`{eco, name, group}`, the group `""`
  // when it has none). `text` is a substring of the NAME, ignoring case: the ecosystem has a
  // filter of its own. `group` is `""` (any), `"_"` (ungrouped) or a group id; `covered` are
  // the ids that group stands for, itself and its subgroups.
  function shows(candidate, filters) {
    if (candidate.name.toLowerCase().indexOf(filters.text.trim().toLowerCase()) === -1) {
      return false;
    }
    if (filters.eco !== "" && candidate.eco !== filters.eco) return false;
    if (filters.group === "") return true;
    if (filters.group === "_") return candidate.group === "";
    return candidate.group !== "" && filters.covered.indexOf(candidate.group) !== -1;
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
    shows: shows,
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

    // The ecosystem a row was rendered with (a select has no `defaultValue`).
    function savedEco(select) {
      for (const option of select.options) {
        if (option.defaultSelected) return option.value;
      }
      return select.options[0]?.value ?? "";
    }

    function rowGrant(row, saved) {
      const eco = row.querySelector('[data-field="eco"]');
      const pkg = row.querySelector('[data-field="package"]');
      const versions = row.querySelector('[data-field="versions"]');
      const transitive = row.querySelector('[data-field="transitive"]');
      const dependency = row.querySelector('[data-field="dependency"]');
      return {
        eco: saved ? savedEco(eco) : eco.value,
        package: (saved ? pkg.defaultValue : pkg.value).trim(),
        versions: (saved ? versions.defaultValue : versions.value).trim(),
        transitive: saved ? transitive.defaultChecked : transitive.checked,
        dependency: (saved ? dependency?.defaultChecked : dependency?.checked) === true,
      };
    }

    // The rows that name a package (an empty row is no grant) with the grant each one holds.
    function filledRows(fieldset) {
      return Array.from(fieldset.querySelectorAll("[data-grant-row]"), function (row) {
        const grant = rowGrant(row, false);
        grant.versions = grant.versions || "*";
        return { row: row, grant: grant };
      }).filter(function (entry) {
        return entry.grant.package !== "";
      });
    }

    function rowsOf(fieldset) {
      return filledRows(fieldset).map(function (entry) {
        return entry.grant;
      });
    }

    // The migration badge belongs to the whole grant, including both flags.
    function noteKey(grant) {
      return JSON.stringify([
        grant.eco,
        grant.package,
        grant.versions,
        grant.transitive,
        grant.dependency === true,
      ]);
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
      // A note follows its saved grant when the rows are rebuilt.
      const notes = new Map();
      fieldset.querySelectorAll("[data-grant-row]").forEach(function (old) {
        const note = old.querySelector("[data-grant-note]");
        if (!note) return;
        const key = noteKey(rowGrant(old, true));
        if (key !== noteKey(rowGrant(old, false))) return;
        if (!notes.has(key)) notes.set(key, []);
        notes.get(key).push(note);
      });
      rows.textContent = "";
      grants.forEach(function (grant) {
        const row = buildRow(fieldset, grant, "text-");
        const note = notes.get(noteKey(grant))?.shift();
        if (note) keepNote(row.querySelector("[data-grant-row]"), note);
        rows.appendChild(row);
      });
    }

    // Gives a rebuilt row the note of its saved grant, with the saved values as the defaults of
    // its fields so subsequent edits can be compared with them.
    function keepNote(row, note) {
      const eco = row.querySelector('[data-field="eco"]');
      if (eco.selectedIndex >= 0) eco.options[eco.selectedIndex].defaultSelected = true;
      ["package", "versions"].forEach(function (name) {
        const field = row.querySelector('[data-field="' + name + '"]');
        field.defaultValue = field.value;
      });
      ["transitive", "dependency"].forEach(function (name) {
        const box = row.querySelector('[data-field="' + name + '"]');
        if (box) box.defaultChecked = box.checked;
      });
      row.appendChild(note);
      updateGrantNote(row, note);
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
        try {
          fieldset.querySelector("[data-grants-text]").value = GrantText.format(
            rowsOf(fieldset),
            read,
            opensByDefault(fieldset),
          );
        } catch (err) {
          showError(fieldset, err.message);
          return;
        }
        showError(fieldset, "");
      } else if (!applyText(fieldset)) {
        return;
      }
      pane(fieldset, "text").hidden = mode !== "text";
      pane(fieldset, "rows").hidden = mode === "text";
      toggle.textContent = mode === "text" ? "Edit as rows" : "Edit as text";
      // The preview follows the rows. They were rebuilt without hints, so it is asked again
      // even when the grants are the ones last checked.
      // In the text view nothing is previewed: an answer still on its way has no rows to go to.
      if (mode !== "text") {
        previewState(fieldset).last = "";
        schedule(fieldset);
      } else {
        cancelPreview(fieldset);
      }
    }

    document.addEventListener("click", function (event) {
      const target = event.target instanceof Element ? event.target : null;
      const toggle = target ? target.closest("[data-grants-toggle]") : null;
      if (!toggle) return;
      const fieldset = toggle.closest("[data-grants]");
      show(fieldset, inTextMode(fieldset) ? "rows" : "text");
    });

    // A form sent from the text view: the text becomes the rows first (capturing, so before
    // `app.js` reads them), in EVERY grants list of the form (the create form has four); a line
    // that is not a grant stops the form, and each list shows its own error.
    document.addEventListener(
      "submit",
      function (event) {
        const form = event.target instanceof HTMLFormElement ? event.target : null;
        if (!form) return;
        let refused = false;
        form.querySelectorAll("[data-grants]").forEach(function (fieldset) {
          if (!pane(fieldset, "text") || !inTextMode(fieldset)) return;
          if (!applyText(fieldset)) refused = true;
        });
        if (refused) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      true,
    );

    // Keep the saved note attached so it can reappear when the edit is reverted.
    function updateGrantNote(row, note) {
      const saved = rowGrant(row, true);
      const current = rowGrant(row, false);
      note.hidden = current.eco !== saved.eco || current.package !== saved.package;
      const versionsEdited = current.versions !== saved.versions;
      const summary = note.querySelector("[data-grant-summary]");
      const stale = note.querySelector("[data-grant-stale]");
      if (summary) summary.hidden = versionsEdited;
      if (stale) stale.hidden = !versionsEdited;
      const flagsEdited =
        current.transitive !== saved.transitive || current.dependency !== saved.dependency;
      note.querySelectorAll("[data-grant-narrowed]").forEach(function (narrowed) {
        narrowed.hidden = versionsEdited || flagsEdited;
      });
    }

    function grantFieldChanged(event) {
      const field = event.target instanceof Element ? event.target : null;
      const row = field?.closest("[data-grant-row]");
      const note = row?.querySelector("[data-grant-note]");
      if (note) updateGrantNote(row, note);
    }
    document.addEventListener("input", grantFieldChanged);
    document.addEventListener("change", grantFieldChanged);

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
    // Per fieldset: the timer, the request in flight, the body last checked and its answer.
    const previews = new WeakMap();

    function previewState(fieldset) {
      let state = previews.get(fieldset);
      if (!state) {
        state = { timer: 0, controller: null, last: "", check: null };
        previews.set(fieldset, state);
      }
      return state;
    }

    function checks(fieldset) {
      return fieldset.hasAttribute("data-grants-check");
    }

    // Drops the preview that is waiting and the request in flight: its answer is ignored.
    function cancelPreview(fieldset) {
      const state = previewState(fieldset);
      clearTimeout(state.timer);
      if (state.controller) state.controller.abort();
      state.controller = null;
    }

    // Cancels at once, not when the timer fires: the request in flight is about grants that
    // have changed since, and the next preview may need no request of its own.
    function schedule(fieldset) {
      if (!checks(fieldset)) return;
      cancelPreview(fieldset);
      previewState(fieldset).timer = setTimeout(function () {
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
      // Text between backticks becomes a <code> element, as `showError` of app.js does.
      status.textContent = "";
      (message || "").split(/`([^`]+)`/).forEach(function (part, index) {
        if (index % 2 === 0) return status.append(part);
        const code = document.createElement("code");
        code.textContent = part;
        status.appendChild(code);
      });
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
      // Back at the grants last checked: show that answer again, since a row may be a new one
      // without a hint (removed and picked again).
      if (body === state.last) {
        showCheck(fieldset, entries, state.check);
        return;
      }
      // Only the latest request counts: `schedule` has cancelled an older one.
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
          state.check = check;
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

    // Hides the packages the filters rule out (`data-groups` lists the ids a group covers).
    function filterPicker() {
      const group = part("group");
      const option = group.selectedOptions[0];
      const filters = {
        text: part("filter").value,
        eco: part("eco").value,
        group: group.value,
        covered: ((option && option.getAttribute("data-groups")) || "").split(" "),
      };
      let shown = 0;
      boxes().forEach(function (box) {
        const candidate = GrantPicker.parseKey(box.value);
        candidate.group = box.getAttribute("data-group") || "";
        const matches = GrantPicker.shows(candidate, filters);
        box.closest("[data-picker-item]").hidden = !matches;
        if (matches) shown++;
      });
      part("empty").hidden = shown !== 0;
    }

    function resetPicker() {
      boxes().forEach(function (box) {
        box.checked = false;
      });
      part("versions").value = "*";
      ["filter", "eco", "group"].forEach(function (name) {
        part(name).value = "";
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
        let lines;
        try {
          lines = GrantText.format(added, read, opens);
        } catch (err) {
          const note = part("note");
          note.textContent = err.message;
          note.hidden = false;
          return;
        }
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
          // A fresh pick for every list: nothing chosen for another list carries over.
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
