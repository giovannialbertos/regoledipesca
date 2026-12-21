// Species dictionary and matching. Regulation tables label rows in many ways
// ("Persico reale", "Trota (qualsiasi specie) nelle acque lacustri",
// "Trote, salmerini e temoli", "Tutte le specie"): resolve each label to
// canonical species or groups using the longest known prefix.

export const norm = (s) =>
  String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[*’']/g, " ").replace(/[()]/g, " ").replace(/\s+/g, " ").trim();

// canonical id -> display label
export const SPECIES = {
  "agone": "Agone",
  "alborella": "Alborella",
  "anguilla": "Anguilla",
  "barbo": "Barbo comune",
  "barbo canino": "Barbo canino",
  "bottatrice": "Bottatrice",
  "cagnetta": "Cagnetta",
  "carpa": "Carpa",
  "carpione": "Carpione del Garda",
  "cavedano": "Cavedano",
  "cheppia": "Cheppia",
  "cobite comune": "Cobite comune",
  "cobite barbatello": "Cobite barbatello",
  "cobite mascherato": "Cobite mascherato",
  "coregone": "Coregone (lavarello, bondella)",
  "gambero di fiume": "Gambero di fiume",
  "ghiozzo padano": "Ghiozzo padano",
  "gobione": "Gobione",
  "lampreda padana": "Lampreda padana",
  "lasca": "Lasca",
  "luccio": "Luccio",
  "lucioperca": "Lucioperca (sandra)",
  "panzarolo": "Panzarolo",
  "persico trota": "Persico trota (black bass)",
  "pesce persico": "Pesce persico (persico reale)",
  "pigo": "Pigo",
  "rana": "Rana",
  "salmerino": "Salmerino",
  "sanguinerola": "Sanguinerola",
  "savetta": "Savetta",
  "scardola": "Scardola",
  "scazzone": "Scazzone",
  "spinarello": "Spinarello",
  "storione comune": "Storione comune",
  "storione cobice": "Storione cobice",
  "storione ladano": "Storione ladano",
  "temolo": "Temolo",
  "tinca": "Tinca",
  "triotto": "Triotto",
  "trota fario": "Trota fario",
  "trota iridea": "Trota iridea",
  "trota lacustre": "Trota lacustre",
  "trota marmorata": "Trota marmorata",
  "vairone": "Vairone",
};

const ALIASES = {
  "barbo comune": "barbo", "barbi": "barbo",
  "persico reale": "pesce persico", "persico": "pesce persico", "persici": "pesce persico",
  "boccalone": "persico trota", "black bass": "persico trota", "persico trota black bass": "persico trota",
  "lavarello": "coregone", "bondella": "coregone", "coregoni": "coregone", "coregone lavarello": "coregone", "coregone bondella": "coregone",
  "salmerino alpino": "salmerino", "salmerino di fonte": "salmerino", "salmerini": "salmerino",
  "temoli": "temolo", "lucci": "luccio", "tinche": "tinca", "carpe": "carpa", "agoni": "agone",
  "anguilla europea": "anguilla", "sandra": "lucioperca", "luccio italico": "luccio", "luccio cisalpino": "luccio",
  "trota di torrente": "trota fario", "trota fario o di torrente": "trota fario",
  "trota marmorata e suoi ibridi": "trota marmorata",
  "gambero": "gambero di fiume", "gambero di fiume autoctono": "gambero di fiume", "gamberi": "gambero di fiume",
  "carpione del garda": "carpione", "rane": "rana", "rana rossa": "rana", "rana verde": "rana",
  "vaironi": "vairone", "triotti": "triotto", "alborelle": "alborella", "cavedani": "cavedano",
};

const TROTE = ["trota fario", "trota iridea", "trota marmorata", "trota lacustre"];
const GROUPS = {
  "salmonidi": [...TROTE, "salmerino", "temolo", "coregone", "carpione"],
  "trota": TROTE, "trote": TROTE,
  "storione": ["storione comune", "storione cobice", "storione ladano"],
  "storioni": ["storione comune", "storione cobice", "storione ladano"],
  "ciprinidi": ["barbo", "carpa", "cavedano", "tinca", "triotto", "vairone", "pigo", "scardola", "savetta", "lasca", "sanguinerola", "alborella", "gobione"],
};

const ALL_WORDS = /^(tutte le specie|tutta la fauna ittica|ogni specie|tutti i pesci|qualsiasi specie)/;

// every known name, longest first
const NAMES = [...Object.keys(SPECIES), ...Object.keys(ALIASES), ...Object.keys(GROUPS)]
  .sort((a, b) => b.length - a.length);

/** Resolve a label (or part of one) to a canonical species id or group key. */
function resolve(text) {
  const t = norm(text);
  for (const n of NAMES) {
    if (t === n || t.startsWith(n + " ")) return ALIASES[n] || n;
  }
  return null;
}

/** All canonical species a row label refers to (empty if unknown). */
export function speciesOf(label) {
  const t = norm(label);
  if (ALL_WORDS.test(t)) return ["*"];
  const out = new Set();
  const add = (id) => {
    if (!id) return false;
    (GROUPS[id] || [id]).forEach((s) => out.add(s));
    return true;
  };
  const whole = resolve(t);
  // lists: "Trote, salmerini e temoli", "Trota fario e marmorata", "Coregone (lavarello, bondella)"
  const parts = t.split(/,| e | ed |\/| o /).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    const head = parts[0].split(" ")[0];
    let any = false;
    for (const p of parts) {
      const prefixed = resolve(`${head} ${p}`);
      any = add(resolve(p) || (prefixed && !GROUPS[prefixed] ? prefixed : null)) || any;
    }
    if (!any) add(whole);
    // keep the head's own meaning too, e.g. "Coregone (lavarello, bondella)"
    if (whole && !GROUPS[whole]) out.add(whole);
  } else add(whole);
  return [...out].filter((s) => SPECIES[s]);
}

/** Canonical id for a user-entered or displayed species name. */
export function canonical(name) {
  const r = resolve(name);
  if (r && SPECIES[r]) return r;
  const t = norm(name);
  const hit = Object.entries(SPECIES).find(([id, label]) => norm(label) === t || norm(label).startsWith(t) || id.startsWith(t));
  return hit ? hit[0] : t;
}

/** Does a row label cover the wanted species? */
export function rowCovers(label, wanted) {
  const s = speciesOf(label);
  return s[0] === "*" || s.includes(wanted);
}

/** Sorted list of species that appear in the regulations of any basin. */
export function collectSpecies(basins) {
  const seen = new Set();
  const add = (label) => speciesOf(label).forEach((s) => s !== "*" && seen.add(s));
  for (const b of basins) {
    b.closures?.groups?.forEach((g) => g.rows.forEach((r) => add(r.species)));
    b.sizes?.groups?.forEach((g) => g.rows.forEach((r) => add(r.species)));
    b.protected?.species?.forEach(add);
    b.protected?.groups?.forEach((g) => g.species.forEach(add));
  }
  return [...seen].map((id) => ({ id, label: SPECIES[id] })).sort((a, b) => a.label.localeCompare(b.label, "it"));
}
