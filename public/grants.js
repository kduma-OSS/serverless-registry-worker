// Serverless Registry panel: the grants of a credential as text, next to the rows.
// One grant per line in the shorthand of `sreg` and docs/api.md 5.1,
// `eco:package[:versions][:true|:false][:dependency]`, so a list can be copied, pasted and kept in
// a file. The versions are an expression of the shared grant syntax (`1.* || 2.0.0-beta.*`,
// `>=1.2.0 <2.0.0 @pre`, `dev:main`, ...): this script never reads them, it only moves the text
// between the rows and the text view, spaces, colons, `||`, `*` and `@pre` included.
// The rows stay the form: the text is read into rows (and the rows into text) when the view
// is switched and when the form is sent, so the code that saves them does not change. The
// Worker validates the grants (and says which clause is wrong). No dependencies, no inline
// scripts.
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

    function rowsOf(fieldset) {
      return Array.from(fieldset.querySelectorAll("[data-grant-row]"), function (row) {
        return rowGrant(row, false);
      }).filter(function (grant) {
        return grant.package !== "";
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

    // Replaces the rows with one per grant, built from the page's row template.
    function setRows(fieldset, grants) {
      const template = document.getElementById("grant-row");
      const rows = fieldset.querySelector("[data-grant-rows]");
      if (!template || !rows) return;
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
        const row = template.content.cloneNode(true);
        const key = "text-" + ++keys;
        // In the create form (two lists) the field names carry the role of the list.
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
        const eco = row.querySelector('[data-field="eco"]');
        eco.value = grant.eco;
        const pkg = row.querySelector('[data-field="package"]');
        pkg.value = grant.package;
        const versions = row.querySelector('[data-field="versions"]');
        versions.value = grant.versions;
        const note = notes.get(noteKey(grant))?.shift();
        if (note) {
          // Keep the saved defaults so subsequent edits can be compared with them.
          if (eco.selectedIndex >= 0) eco.options[eco.selectedIndex].defaultSelected = true;
          pkg.defaultValue = grant.package;
          versions.defaultValue = grant.versions;
          transitive.defaultChecked = grant.transitive;
          if (dependency) dependency.defaultChecked = dependency.checked;
          const grantRow = row.querySelector("[data-grant-row]");
          grantRow.appendChild(note);
          updateGrantNote(grantRow, note);
        }
        rows.appendChild(row);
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

    // The toggle needs scripts, so it is rendered hidden.
    document.querySelectorAll("[data-grants-toggle]").forEach(function (toggle) {
      toggle.hidden = false;
    });
  })();
}
