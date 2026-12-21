// Sanity checks for the curated basin data.
// Usage: node tools/validate.mjs
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDateExpr } from "../site/js/dates.js";
import { speciesOf } from "../site/js/species.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const region = "lombardia";
const dir = join(root, "site/data", region, "bacini");
const IGNORE = /peso|complessiv|altre specie|specie ittiche|totale/i;

let errors = 0, warnings = 0;
const err = (f, m) => { errors++; console.log(`ERROR ${f}: ${m}`); };
const warn = (f, m) => { warnings++; console.log(`warn  ${f}: ${m}`); };

const geo = JSON.parse(readFileSync(join(root, "site/data", region, "bacini.geojson"), "utf8"));
const ids = geo.features.map((f) => f.properties.id);

for (const id of ids) {
  const f = `${id}.json`;
  const p = join(dir, f);
  if (!existsSync(p)) { warn(f, "missing"); continue; }
  let b;
  try { b = JSON.parse(readFileSync(p, "utf8")); } catch (e) { err(f, e.message); continue; }
  if (b.id !== id) err(f, `id ${b.id} != ${id}`);
  for (const k of ["name", "pdf", "closures", "sizes", "limits"]) if (!b[k]) warn(f, `no ${k}`);
  if (b.pdf && !existsSync(join(root, "site/pdf", region, b.pdf))) err(f, `pdf not found: ${b.pdf}`);
  const check = (label, where) => {
    if (IGNORE.test(label)) return;
    if (!speciesOf(label).length) warn(f, `${where}: unknown species "${label}"`);
  };
  for (const g of b.closures?.groups || []) {
    for (const x of g.extraDays || []) {
      if (!parseDateExpr(x.from) || !parseDateExpr(x.to)) err(f, `bad extraDays period in "${g.scope}"`);
    }
    for (const r of g.rows) {
      check(r.species, "closures");
      for (const e of r.except || []) check(e, "closures.except");
      if (r.always) continue;
      if (!r.from && !r.text) err(f, `closure without period: ${r.species}`);
      if (r.from && !parseDateExpr(r.from)) err(f, `bad date "${r.from}" (${r.species})`);
      if (r.to && !parseDateExpr(r.to)) err(f, `bad date "${r.to}" (${r.species})`);
    }
  }
  for (const g of b.sizes?.groups || []) for (const r of g.rows) {
    check(r.species, "sizes");
    if (r.cm == null && !r.text) err(f, `size without value: ${r.species}`);
  }
  for (const s of b.protected?.species || []) check(s, "protected");
  for (const g of b.protected?.groups || []) for (const s of g.species) check(s, "protected");
  for (const sec of [b.closures, b.sizes, b.limits, b.protected, ...(b.rules || []), ...(b.zones || [])]) {
    if (sec && sec.page == null) warn(f, `section without page: ${sec.title || Object.keys(sec)[0]}`);
  }
}
console.log(`\n${errors} errors, ${warnings} warnings`);
process.exit(errors ? 1 : 0);
