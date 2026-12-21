// Water bodies (rivers, canals, lakes from OpenStreetMap) and the basin rules that mention them.
// Names are matched like tools/build_waters.py does: normalized text, whole words, and for
// "context keys" (e.g. "Sola" of Cavo Sola) a type word such as "roggia" or "lago" just before.

export const KIND_LABELS = {
  river: "Fiume / torrente", stream: "Torrente / rio", canal: "Canale / roggia", ditch: "Roggia / fosso", lake: "Lago",
};

let MATCH = { lakeWords: new Set(), waterWords: new Set(), window: 5 };
export function setMatchConfig(m) {
  if (!m) return;
  MATCH = { lakeWords: new Set(m.lakeWords), waterWords: new Set(m.waterWords), window: m.window };
}

const MARKS = /[\u0300-\u036f]/g;
export const norm = (s) => String(s).normalize("NFD").replace(MARKS, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Does a normalized line mention the water body? */
export function mentions(line, f) {
  const t = ` ${line} `;
  if (f.keys.some((k) => t.includes(` ${k} `))) return true;
  const words = f.kind === "lake" ? MATCH.lakeWords : MATCH.waterWords;
  for (const k of f.ctxKeys || []) {
    let i = t.indexOf(` ${k} `);
    while (i >= 0) {
      if (t.slice(0, i).split(" ").filter(Boolean).slice(-MATCH.window).some((w) => words.has(w))) return true;
      i = t.indexOf(` ${k} `, i + 1);
    }
  }
  return false;
}

/** Every piece of rule text in a basin, labelled with the section it comes from. */
function* ruleTexts(b) {
  const lines = (text) => String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);
  // headed text: "### heading" lines give context to the lines below them
  function* headed(text, section, page, anchor) {
    let head = null;
    for (const l of lines(text)) {
      if (l.startsWith("### ")) { head = l.slice(4); continue; }
      yield { section: head ? `${section} — ${head}` : section, text: l.replace(/^- /, ""), page, anchor };
    }
  }
  const each = function* (arr, section, page, anchor) {
    for (const t of arr || []) yield { section, text: t, page, anchor };
  };
  if (b.warning) yield { section: "Avviso", text: b.warning };
  const lic = b.license;
  if (lic) { yield* headed(lic.text, "Licenza e permessi", lic.page, "license"); yield* each(lic.notes, "Licenza e permessi", lic.page, "license"); }
  const cls = b.classification;
  if (cls) {
    yield* headed(cls.text, "Classificazione delle acque", cls.page, "classification");
    for (const g of cls.groups || []) {
      const s = g.label || `Acque di tipo ${g.type}`;
      yield* headed(g.text, s, cls.page, "classification");
      yield* each(g.items, s, cls.page, "classification");
    }
    yield* each(cls.notes, "Classificazione delle acque", cls.page, "classification");
  }
  if (b.boat) yield* headed(b.boat.text, "Pesca da natante", b.boat.page, "boat");
  const tables = [["closures", "Periodi di divieto"], ["sizes", "Misure minime"], ["limits", "Limiti di cattura"]];
  for (const [key, label] of tables) {
    const t = b[key];
    if (!t) continue;
    for (const g of t.groups || []) {
      if (g.scope) yield { section: label, text: `Regole specifiche per: ${g.scope}`, page: t.page, anchor: key, scope: g.scope };
      if (g.note) yield { section: label, text: g.note, page: t.page, anchor: key };
      for (const r of g.rows || []) {
        const extra = [r.text, r.note].filter(Boolean).join(" — ");
        if (extra) yield { section: label, text: `${r.species}: ${extra}`, page: t.page, anchor: key };
      }
    }
    yield* each(t.notes, label, t.page, key);
  }
  const p = b.protected;
  if (p) {
    for (const g of p.groups || []) yield { section: "Specie protette", text: `${g.scope}: ${g.species.join(", ")}`, page: p.page, anchor: "protected" };
    yield* each(p.notes, "Specie protette", p.page, "protected");
  }
  // a section whose title names the water: one snippet with its first line
  const first = (text, items) => lines(text).find((l) => !l.startsWith("### "))?.replace(/^- /, "") || items?.[0] || "";
  for (const r of b.rules || []) {
    yield { section: r.title, match: r.title, text: first(r.text), page: r.page, titleOnly: true };
    yield* headed(r.text, r.title, r.page);
  }
  if (b.prohibitions) {
    yield* each(b.prohibitions.items, "Divieti", b.prohibitions.page, "prohibitions");
    yield* each(b.prohibitions.notes, "Divieti", b.prohibitions.page, "prohibitions");
  }
  for (const z of b.zones || []) {
    const s = `${z.kind ? (ZONE_LABELS[z.kind] || z.kind) + ": " : ""}${z.title}`;
    yield* headed(z.text, s, z.page);
    yield* each(z.items, s, z.page);
    yield { section: s, match: z.title, text: first(z.text, z.items) || z.title, page: z.page, titleOnly: true };
  }
}
export const ZONE_LABELS = {
  protection: "Divieto assoluto", nokill: "No kill", restriction: "Limitazioni",
  competition: "Campi gara", special: "Regolamentazione speciale", winter: "Pesca invernale",
};

/** Rule snippets of the basin that mention the water body: [{section, text, page, anchor, kind}]. */
export function waterRules(basin, f) {
  if (!basin) return [];
  const hits = [], seen = new Set();
  for (const r of ruleTexts(basin)) {
    const key = `${r.section}\n${r.text}`;
    if (seen.has(key) || !mentions(norm(r.match ?? r.text), f)) continue;
    seen.add(key);
    hits.push(r);
  }
  // title snippets only for sections where no line names the water itself
  const withLines = new Set(hits.filter((h) => !h.titleOnly).map((h) => h.section));
  return hits.filter((h) => !h.titleOnly || !withLines.has(h.section));
}

// ---------- display: excerpt around the name, with the name highlighted ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
/** Folded copy of s with the same length: lowercase, no accents, so indexes map back to s. */
function fold(s) {
  let out = "";
  for (const c of s) {
    const f = c.normalize("NFD").replace(MARKS, "").toLowerCase();
    out += f.length === c.length ? f : " ".repeat(c.length);
  }
  return out;
}
function findName(text, f) {
  const folded = fold(text);
  const keys = [...f.keys, ...(f.ctxKeys || [])].sort((a, b) => b.length - a.length);
  for (const k of keys) {
    const re = new RegExp(`(^|[^a-z0-9])(${k.split(" ").join("[^a-z0-9]+")})(?![a-z0-9])`);
    const m = re.exec(folded);
    if (m) return [m.index + m[1].length, m.index + m[1].length + m[2].length];
  }
  return null;
}
/** HTML for a snippet: excerpt of at most `max` chars around the name (0 = whole text). */
export function snippetHtml(text, f, max = 0) {
  const hit = findName(text, f);
  let a = 0, b = text.length;
  if (max && text.length > max) {
    const [s, e] = hit || [0, 0];
    a = Math.max(0, Math.min(s - Math.floor(max * 0.35), text.length - max));
    b = Math.min(text.length, a + max);
    while (a > 0 && /\S/.test(text[a - 1])) a--; // don't cut words
    while (b < text.length && /\S/.test(text[b])) b++;
  }
  const part = (x, y) => esc(text.slice(x, y));
  let html = hit && hit[0] >= a && hit[1] <= b
    ? `${part(a, hit[0])}<mark>${part(hit[0], hit[1])}</mark>${part(hit[1], b)}`
    : part(a, b);
  return `${a > 0 ? "…" : ""}${html}${b < text.length ? "…" : ""}`;
}
