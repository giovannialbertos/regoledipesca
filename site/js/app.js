import { inPeriod, periodDates, fmtDate, isoDate } from "./dates.js";
import { canonical, rowCovers, collectSpecies, SPECIES } from "./species.js";
import { setMatchConfig, waterRules, snippetHtml, KIND_LABELS, ZONE_LABELS } from "./waters.js";

const REGION = "lombardia";
const BASE = `data/${REGION}`;

const COLORS = [
  null, "#7fc8a9", "#c58fe0", "#ef9f7c", "#8fb0e6", "#e8d36a", "#5cc46f", "#f2b880",
  "#e7799f", "#7d83d6", "#6fd0d8", "#d9a089", "#cfd88a", "#b49a6c", "#b39ddb",
];
const STATUS = {
  protected: { color: "#b91c1c", label: "Specie protetta: pesca vietata" },
  closed: { color: "#ea580c", label: "In periodo di divieto" },
  partial: { color: "#eab308", label: "Divieto solo in alcune acque" },
  open: { color: "#16a34a", label: "Pescabile (rispetta misure e limiti)" },
  check: { color: "#64748b", label: "Da verificare nel prontuario" },
  nodata: { color: "#cbd5e1", label: "Dati non ancora disponibili" },
};

const state = {
  region: null, geo: null, basins: new Map(), species: null, date: new Date(), selected: null,
  speciesList: [], waters: null, water: null,
};

// ---------- helpers ----------
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const linkify = (s) => s.replace(/(https?:\/\/[^\s)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');

function richText(text) {
  if (!text) return "";
  const out = [];
  let list = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) { if (list) { out.push(`<ul>${list.join("")}</ul>`); list = null; } continue; }
    if (line.startsWith("- ")) { (list ||= []).push(`<li>${linkify(esc(line.slice(2)))}</li>`); continue; }
    if (list) { out.push(`<ul>${list.join("")}</ul>`); list = null; }
    if (line.startsWith("### ")) out.push(`<h4>${esc(line.slice(4))}</h4>`);
    else out.push(`<p>${linkify(esc(line))}</p>`);
  }
  if (list) out.push(`<ul>${list.join("")}</ul>`);
  return out.join("");
}

function pdfUrl(basin, page) {
  const url = `pdf/${REGION}/${encodeURIComponent(basin.pdf)}`;
  return page ? `${url}#page=${page}` : url;
}
const pageLink = (basin, page) =>
  page && basin.pdf ? `<a class="page-link" href="${pdfUrl(basin, page)}" target="_blank" rel="noopener" title="Apri il prontuario a pagina ${page}">p. ${page} ↗</a>` : "";

function section(title, body, { open = false, basin, page, id } = {}) {
  if (!body) return "";
  return `<details class="sec"${open ? " open" : ""}${id ? ` id="sec-${id}"` : ""}>
    <summary><span>${esc(title)}</span>${basin ? pageLink(basin, page) : ""}</summary>
    <div class="sec-body">${body}</div></details>`;
}
const notes = (arr) => (arr?.length ? `<ul class="notes">${arr.map((n) => `<li>${linkify(esc(n))}</li>`).join("")}</ul>` : "");

// ---------- state <-> URL ----------
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const b = parseInt(p.get("b"), 10);
  state.selected = Number.isFinite(b) ? b : null;
  state.species = p.get("s") || null;
  const w = parseInt(p.get("w"), 10);
  state.water = Number.isFinite(w) ? w : null;
  const d = p.get("d");
  state.date = d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + "T12:00:00") : new Date();
}
function writeHash() {
  const p = new URLSearchParams();
  if (state.selected) p.set("b", state.selected);
  if (state.selected && state.water) p.set("w", state.water);
  if (state.species) p.set("s", state.species);
  if (isoDate(state.date) !== isoDate(new Date())) p.set("d", isoDate(state.date));
  const h = p.toString();
  history.replaceState(null, "", h ? `#${h}` : location.pathname + location.search);
}

// ---------- regulation logic ----------
const scopeKey = (s) => s || "";
function dayAllowed(group, date) {
  if (!group.openDays) return true;
  const md = `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  if (group.openDays.includes(date.getDay()) || (group.openDates || []).includes(md)) return true;
  // extra weekdays open only within a period, e.g. Fridays from 12 June
  return (group.extraDays || []).some((x) => x.days.includes(date.getDay()) && inPeriod(x.from, x.to, date));
}
/** Closure entries that apply to a species: {scope, row, closed: true|false|null, kind}. */
const rowApplies = (r, sp) => rowCovers(r.species, sp) && !(r.except || []).some((e) => rowCovers(e, sp));
function closuresFor(basin, sp, date) {
  const res = [];
  for (const g of basin.closures?.groups || []) {
    if (!dayAllowed(g, date)) {
      res.push({ scope: g.scope, row: { species: "Tutte le specie", text: "giorno di chiusura settimanale" }, closed: true, kind: "day" });
    }
    for (const r of g.rows) {
      if (!rowApplies(r, sp)) continue;
      if (r.always) res.push({ scope: g.scope, row: r, closed: true, kind: "always" });
      else res.push({ scope: g.scope, row: r, closed: r.from ? inPeriod(r.from, r.to, date) : null, kind: "period" });
    }
  }
  for (const g of basin.protected?.groups || []) {
    if (g.species.some((s) => rowCovers(s, sp))) res.push({ scope: g.scope, row: { species: labelForSpecies(sp) }, closed: true, kind: "always" });
  }
  return res;
}
function scopesOf(basin) {
  const s = new Set((basin.closures?.groups || []).map((g) => scopeKey(g.scope)));
  (basin.protected?.groups || []).forEach((g) => s.add(scopeKey(g.scope)));
  if (!s.size) s.add("");
  return s;
}
function sizesFor(basin, sp) {
  const res = [];
  for (const g of basin.sizes?.groups || []) for (const r of g.rows) if (rowCovers(r.species, sp)) res.push({ scope: g.scope, row: r });
  return res;
}
function limitsFor(basin, sp) {
  const res = [];
  for (const g of basin.limits?.groups || []) for (const r of g.rows) if (rowCovers(r.species, sp)) res.push({ scope: g.scope, row: r });
  return res;
}
const isProtected = (basin, sp) => (basin.protected?.species || []).some((s) => rowCovers(s, sp));

function speciesStatus(basin, sp, date) {
  if (!basin) return "nodata";
  if (isProtected(basin, sp)) return "protected";
  const entries = closuresFor(basin, sp, date);
  if (!entries.length) return "open";
  const states = [];
  for (const scope of scopesOf(basin)) {
    const e = entries.filter((x) => scopeKey(x.scope) === scope);
    if (!e.length) { states.push("open"); continue; }
    // rows within one scope add up: any active restriction closes the scope
    if (e.some((x) => x.kind === "always")) states.push("protected");
    else if (e.some((x) => x.closed === true)) states.push("closed");
    else if (e.some((x) => x.closed === null)) states.push("check");
    else states.push("open");
  }
  if (states.every((s) => s === "protected")) return "protected";
  if (states.every((s) => s === "protected" || s === "closed")) return "closed";
  if (states.every((s) => s === "open")) return "open";
  if (states.some((s) => s === "check") && !states.some((s) => s !== "check" && s !== "open")) return "check";
  return "partial";
}

// ---------- map ----------
let map, geoLayer, labelLayer, waterGroup, waterMain, waterMinor;

function basinStyle(feature) {
  const id = feature.properties.id;
  const sel = state.selected === id;
  let fill = COLORS[id];
  if (state.species) fill = STATUS[speciesStatus(state.basins.get(id), state.species, state.date)].color;
  return {
    color: sel ? "#0f172a" : "#334155", weight: sel ? 3 : 1, opacity: sel ? 1 : 0.7,
    fillColor: fill, fillOpacity: state.species ? 0.55 : sel ? 0.5 : 0.35,
  };
}

function initMap() {
  // one canvas for basins and waters: waters are drawn on top, and thin lines are easy to hover
  map = L.map("map", { zoomControl: true, minZoom: 7, maxZoom: 18, renderer: L.canvas({ tolerance: 5 }) })
    .setView(state.region.center, state.region.zoom);
  const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>', maxZoom: 19,
  }).addTo(map);
  const topo = L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>, SRTM | &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)', maxZoom: 17,
  });
  const sat = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    attribution: "Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community", maxZoom: 19,
  });
  const layers = L.control.layers({ "Mappa (OSM)": osm, "Topografica": topo, "Satellite": sat }, null, { position: "topright" }).addTo(map);
  L.control.scale({ imperial: false }).addTo(map);

  geoLayer = L.geoJSON(state.geo, {
    style: basinStyle,
    onEachFeature: (f, layer) => {
      layer.on({
        click: (e) => { L.DomEvent.stopPropagation(e); select(f.properties.id); },
        mouseover: () => layer.setStyle({ weight: 3, fillOpacity: 0.6 }),
        mouseout: () => geoLayer.resetStyle(layer),
      });
      layer.bindTooltip(() => tooltipFor(f.properties.id), { sticky: true, direction: "top", className: "basin-tip" });
    },
  }).addTo(map);

  labelLayer = L.layerGroup().addTo(map);
  for (const f of state.geo.features) {
    const { id, label } = f.properties;
    if (!label) continue;
    L.marker(label, {
      interactive: false, keyboard: false,
      icon: L.divIcon({ className: "basin-num", html: `<span>${id}</span>`, iconSize: [26, 26] }),
    }).addTo(labelLayer);
  }
  if (state.waters) initWaters(layers);
  map.on("click", () => select(null));
  map.on("moveend", () => { autoFit = false; });
  map.on("dragstart", () => { userMoved = true; });
  map.on("zoomstart", () => { if (!autoFit) userMoved = true; });
  addLegend();
}

// ---------- water bodies ----------
const rulesCache = new Map();
function rulesOf(p) {
  if (!rulesCache.has(p.id)) rulesCache.set(p.id, waterRules(state.basins.get(p.basin), p));
  return rulesCache.get(p.id);
}
// streams and canals the rules don't mention appear only when zoomed in
const isMinor = (p) => p.plain && p.kind !== "river" && p.kind !== "lake";
const MINOR_ZOOM = 10;

function waterStyle(f) {
  const p = f.properties, sel = state.water === p.id, ruled = !p.plain;
  const z = map.getZoom(), k = z < 9 ? 0.7 : z < 12 ? 1 : 1.5;
  const color = sel ? "#ea580c" : ruled ? "#1d4ed8" : "#4f8fe6";
  if (p.kind === "lake") {
    return { color, weight: sel ? 3 : 1, opacity: 1, fillColor: ruled ? "#2563eb" : "#60a5fa", fillOpacity: ruled ? 0.55 : 0.4 };
  }
  const base = (p.kind === "river" ? 2.2 : p.kind === "canal" ? 1.6 : 1.3) * k;
  return { color, weight: sel ? base + 3 : ruled ? base + 1 : base, opacity: ruled || sel ? 0.95 : 0.65, lineCap: "round", lineJoin: "round" };
}

function initWaters(layers) {
  const make = (features) => L.geoJSON({ type: "FeatureCollection", features }, {
    style: waterStyle,
    onEachFeature: (f, layer) => {
      layer.on({
        click: (e) => { L.DomEvent.stopPropagation(e); selectWater(f.properties.id); },
        mouseover: (e) => {
          layer.setStyle({ color: "#ea580c", weight: waterStyle(f).weight + 2 });
          if (f.properties.kind !== "lake") layer.bringToFront();
          // tall tooltip: open it below the cursor in the top half of the map
          const below = e.containerPoint && e.containerPoint.y < map.getSize().y / 2;
          Object.assign(layer.getTooltip().options, { direction: below ? "bottom" : "top", offset: [0, below ? 14 : -8] });
        },
        mouseout: () => layer.setStyle(waterStyle(f)),
      });
      layer.bindTooltip(() => waterTip(f.properties), { sticky: true, direction: "top", className: "water-tip", offset: [0, -8] });
    },
  });
  const feats = state.waters.features;
  // lakes first so that rivers flowing through them stay on top
  const order = (f) => (f.properties.kind === "lake" ? 0 : f.properties.plain ? 1 : 2);
  waterMain = make(feats.filter((f) => !isMinor(f.properties)).sort((a, b) => order(a) - order(b)));
  waterMinor = make(feats.filter((f) => isMinor(f.properties)));
  waterGroup = L.layerGroup([waterMain]).addTo(map);
  layers.addOverlay(waterGroup, "💧 Corsi d'acqua e laghi");
  const onZoom = () => {
    const show = map.getZoom() >= MINOR_ZOOM;
    if (show !== waterGroup.hasLayer(waterMinor)) show ? waterGroup.addLayer(waterMinor) : waterGroup.removeLayer(waterMinor);
    waterMain.setStyle(waterStyle); waterMinor.setStyle(waterStyle);
  };
  map.on("zoomend", onZoom);
  map.on("overlayadd overlayremove", () => updateLegend());
  onZoom();
  map.attributionControl.addAttribution('acque <a href="https://www.openstreetmap.org/copyright">&copy; OSM</a>');
}

const shorten = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
function waterTip(p) {
  const rules = rulesOf(p);
  let html = `<strong>💧 ${esc(p.name)}</strong><div class="muted">${esc(KIND_LABELS[p.kind])} · bacino ${p.basin}</div>`;
  if (!rules.length) {
    html += `<p class="wt-none">Il prontuario non cita questo corpo idrico: valgono le regole generali del bacino ${p.basin}.</p>`;
  } else {
    const groups = [];
    for (const r of rules.slice(0, 3)) {
      if (groups.at(-1)?.section !== r.section) groups.push({ section: r.section, items: [] });
      groups.at(-1).items.push(snippetHtml(r.text, p, 150));
    }
    html += groups.map((g) => `<div class="wt-sec">${esc(shorten(g.section, 80))}</div>` +
      `<ul class="wt">${g.items.map((i) => `<li>${i}</li>`).join("")}</ul>`).join("");
    html += `<div class="muted">${rules.length > 3 ? `+${rules.length - 3} altre regole · ` : ""}clic per i dettagli</div>`;
  }
  return html;
}

function waterCard(b) {
  const f = state.waters?.features.find((x) => x.properties.id === state.water);
  if (!f || f.properties.basin !== b.id) return "";
  const p = f.properties, rules = rulesOf(p);
  const groups = new Map();
  for (const r of rules) {
    if (!groups.has(r.section)) groups.set(r.section, []);
    groups.get(r.section).push(r);
  }
  const body = rules.length
    ? `<p class="muted">Regole del prontuario che citano questo corpo idrico. Spesso valgono solo per un tratto (es. «dal ponte… al ponte…»): controlla la descrizione. Altrove valgono le regole generali del bacino, qui sotto.</p>
      ${[...groups].map(([sec, rs]) => `<h4>${esc(sec)} ${pageLink(b, rs[0].page)}</h4><ul>${rs.map((r) => `<li>${snippetHtml(r.text, p)}</li>`).join("")}</ul>`).join("")}`
    : `<p>Il prontuario del bacino non cita «${esc(p.name)}»: valgono le regole generali del bacino, riportate qui sotto.</p>`;
  return `<div class="card water">
    <button class="close" data-water-close title="Chiudi">×</button>
    <h3>💧 ${esc(p.name)}</h3>
    <p class="meta">${esc(KIND_LABELS[p.kind])} · bacino ${b.id}</p>
    ${body}
    <p class="muted">Tracciato e nome da OpenStreetMap: possono differire da quelli del prontuario.</p>
  </div>`;
}

function selectWater(id) {
  const f = state.waters.features.find((x) => x.properties.id === id);
  if (!f) return;
  state.water = id;
  state.selected = f.properties.basin;
  setSheet("full");
  writeHash(); render(); refreshMap();
}

function tooltipFor(id) {
  const b = state.basins.get(id);
  const name = b?.name || state.geo.features.find((f) => f.properties.id === id).properties.nome;
  let html = `<strong>${id} · ${esc(name)}</strong>`;
  if (state.species) {
    const st = speciesStatus(b, state.species, state.date);
    html += `<br><span class="dot" style="background:${STATUS[st].color}"></span>${esc(STATUS[st].label)}`;
    const sz = b ? sizesFor(b, state.species) : [];
    if (sz.length) html += `<br>Misura minima: ${sz.map((s) => `${s.row.cm ?? s.row.text} cm${s.scope ? ` (${esc(s.scope)})` : ""}`).join(", ")}`;
  }
  return html;
}

let legend;
function addLegend() {
  legend = L.control({ position: "bottomleft" });
  legend.onAdd = () => L.DomUtil.create("div", "legend");
  legend.addTo(map);
  updateLegend();
}
function updateLegend() {
  const el = legend.getContainer();
  const waters = waterGroup && map.hasLayer(waterGroup)
    ? `<div class="legend-water"><div><span class="swatch" style="background:#1d4ed8;height:4px"></span>Acque citate nel prontuario</div>
       <div><span class="swatch" style="background:#4f8fe6;opacity:.65"></span>Altre acque</div></div>` : "";
  const species = state.species ? `<strong>${esc(labelForSpecies(state.species))}</strong> · ${fmtDate(state.date)}` +
    ["protected", "closed", "partial", "open", "check"].map((k) =>
      `<div><span class="dot" style="background:${STATUS[k].color}"></span>${STATUS[k].label}</div>`).join("") : "";
  el.hidden = !species && !waters;
  el.innerHTML = species + waters;
}

function refreshMap() {
  geoLayer.setStyle(basinStyle);
  if (waterMain) { waterMain.setStyle(waterStyle); waterMinor.setStyle(waterStyle); }
  updateLegend();
}

// ---------- bottom sheet (phones) ----------
// Three heights: "min" (just the handle and title), "half" and "full". Drag the handle, or
// the content when it is scrolled to the top, to move between them; tap the handle to toggle.
const SHEET_MIN_PX = 76;
const SHEET_FRACTION = { half: 0.38, full: 0.78 };
const isSheet = () => getComputedStyle($("#panel")).position === "absolute";
function sheetState() {
  const c = document.body.classList;
  return c.contains("panel-open") ? "full" : c.contains("panel-min") ? "min" : "half";
}
function setSheet(s) {
  document.body.classList.toggle("panel-open", s === "full");
  document.body.classList.toggle("panel-min", s === "min");
}
/** How much of the map the bottom sheet hides (0 on desktop). */
function sheetHeight() {
  if (!isSheet()) return 0;
  const s = sheetState();
  return s === "min" ? SHEET_MIN_PX : map.getSize().y * SHEET_FRACTION[s];
}
function initSheet() {
  const panel = $("#panel"), body = $("#panel-body");
  let start = null; // {y, h, fromBody, dragging, samples}
  const heights = () => {
    const H = panel.parentElement.clientHeight;
    return { min: SHEET_MIN_PX, half: H * SHEET_FRACTION.half, full: H * SHEET_FRACTION.full, max: H * 0.92 };
  };
  panel.addEventListener("touchstart", (e) => {
    if (!isSheet() || e.touches.length !== 1) return;
    const fromBody = body.contains(e.target);
    start = { y: e.touches[0].clientY, h: panel.getBoundingClientRect().height, fromBody, dragging: false, samples: [] };
  }, { passive: true });
  panel.addEventListener("touchmove", (e) => {
    if (!start) return;
    const y = e.touches[0].clientY, dy = y - start.y;
    if (!start.dragging) {
      if (Math.abs(dy) < 8) return;
      // in the content: pull down only from the top, push up only until the sheet is full;
      // otherwise let the content scroll
      if (start.fromBody && (dy > 0 ? body.scrollTop > 0 : sheetState() === "full")) { start = null; return; }
      start.dragging = true;
      panel.style.transition = "none";
    }
    e.preventDefault();
    const hs = heights();
    panel.style.height = `${Math.max(hs.min, Math.min(hs.max, start.h - dy))}px`;
    start.samples.push([e.timeStamp, y]);
    if (start.samples.length > 5) start.samples.shift();
  }, { passive: false });
  const end = () => {
    if (!start?.dragging) { start = null; return; }
    const hs = heights(), h = panel.getBoundingClientRect().height;
    const [t0, y0] = start.samples[0] || [0, 0], [t1, y1] = start.samples.at(-1) || [1, 0];
    const v = (y1 - y0) / Math.max(1, t1 - t0); // px/ms, > 0 = moving down
    const order = ["min", "half", "full"];
    let target;
    if (Math.abs(v) > 0.5) {
      // a flick: the next height in that direction from where the finger is now
      target = v > 0 ? [...order].reverse().find((k) => hs[k] < h - 10) || "min" : order.find((k) => hs[k] > h + 10) || "full";
    } else {
      target = order.reduce((a, k) => (Math.abs(hs[k] - h) < Math.abs(hs[a] - h) ? k : a), "min");
    }
    start = null;
    panel.style.transition = "";
    panel.style.height = "";
    const oldH = sheetHeight();
    setSheet(target);
    if (sheetHeight() !== oldH) refitAfterSheet(oldH);
  };
  panel.addEventListener("touchend", end);
  panel.addEventListener("touchcancel", end);
  $("#panel-toggle").addEventListener("click", () => {
    const oldH = sheetHeight();
    setSheet(sheetState() === "full" ? "half" : "full");
    refitAfterSheet(oldH);
  });
}
// the app frames the map itself until the user pans or zooms
let autoFit = false, userMoved = false;
function fit(bounds, opts, animate) {
  autoFit = true; userMoved = false;
  animate ? map.flyToBounds(bounds, { ...opts, duration: 0.6 }) : map.fitBounds(bounds, opts);
}
function showRegion(animate = true) {
  fit(geoLayer.getBounds(), { paddingTopLeft: [10, 10], paddingBottomRight: [10, 10 + sheetHeight()] }, animate);
}
function zoomTo(id) {
  geoLayer.eachLayer((l) => {
    if (l.feature.properties.id !== id) return;
    fit(l.getBounds(), { paddingTopLeft: [30, 30], paddingBottomRight: [30, 30 + sheetHeight()], maxZoom: 11 }, true);
  });
}
/** After the sheet changes height: frame the basin again, or keep the same spot centred. */
function refitAfterSheet(oldH) {
  if (!userMoved) return state.selected ? zoomTo(state.selected) : showRegion();
  map.panBy([0, (sheetHeight() - oldH) / 2]);
}

// point in polygon for geolocation
function pointInRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function basinAt(lat, lng) {
  const pt = [lng, lat];
  for (const f of state.geo.features) {
    const g = f.geometry;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    for (const poly of polys) {
      if (pointInRing(pt, poly[0]) && !poly.slice(1).some((h) => pointInRing(pt, h))) return f.properties.id;
    }
  }
  return null;
}

let meMarker;
function locate() {
  if (!navigator.geolocation) return alert("Geolocalizzazione non disponibile in questo browser.");
  const btn = $("#locate");
  btn.disabled = true; btn.textContent = "📍 Cerco…";
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      btn.disabled = false; btn.textContent = "📍 Dove sono?";
      const { latitude: lat, longitude: lng, accuracy } = pos.coords;
      meMarker?.remove();
      meMarker = L.circleMarker([lat, lng], { radius: 8, color: "#fff", weight: 3, fillColor: "#2563eb", fillOpacity: 1 })
        .addTo(map).bindTooltip(`Sei qui (±${Math.round(accuracy)} m)`);
      const id = basinAt(lat, lng);
      if (id) { select(id, { zoom: false }); map.flyTo([lat, lng], 12); }
      else { map.flyTo([lat, lng], 10); alert("Sembra che tu sia fuori dalla Lombardia (o al confine): nessun bacino trovato."); }
    },
    (err) => { btn.disabled = false; btn.textContent = "📍 Dove sono?"; alert("Impossibile ottenere la posizione: " + err.message); },
    { enableHighAccuracy: true, timeout: 15000 },
  );
}

// ---------- panel ----------
function labelForSpecies(id) {
  return state.speciesList.find((s) => s.id === id)?.label || id;
}

function render() {
  const body = $("#panel-body");
  body.innerHTML = state.selected ? renderBasin(state.selected) : renderOverview();
  body.scrollTop = 0;
  body.querySelectorAll("[data-basin]").forEach((el) =>
    el.addEventListener("click", (e) => { e.preventDefault(); select(+el.dataset.basin); }));
  body.querySelector("[data-water-close]")?.addEventListener("click", () => {
    state.water = null; writeHash(); render(); refreshMap();
  });
  body.querySelectorAll("[data-species]").forEach((el) =>
    el.addEventListener("click", (e) => { e.preventDefault(); setSpecies(el.dataset.species); }));
}

function licenseCard(extra) {
  const l = state.region.license;
  return `<div class="card license">
    <h3>🪪 ${esc(l.title)}</h3>
    <p>${esc(l.summary)}</p>
    <ul>${l.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>
    ${extra || ""}
    <p class="muted">${esc(l.note)}</p>
    <a class="btn small" href="${l.payUrl}" target="_blank" rel="noopener">Paga la licenza (pagoPA) ↗</a>
  </div>`;
}

function renderOverview() {
  const r = state.region;
  const items = state.geo.features.map((f) => f.properties).sort((a, b) => a.id - b.id).map((p) => {
    const b = state.basins.get(p.id);
    let badge = b ? `<span class="muted">${esc(b.updated || "")}</span>` : `<span class="badge nodata">in preparazione</span>`;
    if (state.species) {
      const st = speciesStatus(b, state.species, state.date);
      badge = `<span class="dot" style="background:${STATUS[st].color}" title="${esc(STATUS[st].label)}"></span>`;
    }
    return `<li><a href="#b=${p.id}" data-basin="${p.id}"><span class="num" style="background:${COLORS[p.id]}">${p.id}</span>${esc(b?.name || p.nome)}${badge}</a></li>`;
  }).join("");
  const spNote = state.species
    ? `<div class="card hint">Stai guardando <strong>${esc(labelForSpecies(state.species))}</strong> al ${fmtDate(state.date)}: la mappa è colorata in base allo stato della specie in ogni bacino. Tocca un bacino per i dettagli.</div>`
    : `<div class="card hint">Tocca un bacino sulla mappa (o usa <strong>📍 Dove sono?</strong>) per vedere licenze, periodi di divieto, misure minime, limiti e divieti. Scegli una <strong>specie</strong> per vedere dove e quando puoi pescarla.</div>`;
  return `
    <h2>Regole di pesca dilettantistica in ${esc(r.name)}</h2>
    ${spNote}
    <h3 class="list-title">Bacini di pesca</h3>
    <ul class="basin-list">${items}</ul>
    ${licenseCard()}
    ${section("Regole generali", notes(r.general), { open: false })}
    ${disclaimer()}`;
}

function disclaimer(basin) {
  const r = state.region;
  return `<div class="card disclaimer">
    <p><strong>Attenzione:</strong> questo sito è un riassunto non ufficiale, a scopo divulgativo, dei prontuari pubblicati da Regione Lombardia (anch'essi divulgativi e non legali). In caso di dubbio fa fede la normativa vigente: verifica sempre il prontuario originale${basin?.pdf ? ` (<a href="${pdfUrl(basin)}" target="_blank" rel="noopener">PDF del bacino ${basin.id}</a>)` : ""}.</p>
    <p>I confini dei bacini sulla mappa sono ricavati dalla <a href="pdf/${REGION}/${encodeURIComponent("Bacini pesca (cartina).pdf")}" target="_blank" rel="noopener">cartina regionale</a> e sono <strong>indicativi</strong> (precisione di qualche centinaio di metri): i confini legali sono descritti nei prontuari.</p>
    <p>Fonte: <a href="${r.sourcePage}" target="_blank" rel="noopener">Regione Lombardia – Esercizio della pesca: normativa e regolamentazione</a>${r.dataAsOf ? ` · dati verificati il ${fmtDate(new Date(r.dataAsOf + "T12:00:00"))}` : ""}.</p>
  </div>`;
}

function closureTable(basin) {
  const c = basin.closures;
  if (!c?.groups?.length && !c?.notes?.length) return "";
  const groups = (c.groups || []).map((g) => {
    const rows = g.rows.map((r) => {
      const active = r.always ? true : r.from ? inPeriod(r.from, r.to, state.date) : null;
      const hl = state.species && rowApplies(r, state.species) ? " hl" : "";
      const per = r.always ? "<strong>sempre vietata (protetta)</strong>" : r.from ? `${esc(r.from)} → ${esc(r.to)}` : esc(r.text || "");
      let when = "";
      if (r.from) {
        const pd = periodDates(r.from, r.to, state.date);
        if (pd) when = `<small class="muted">${fmtDate(pd.start)} – ${fmtDate(pd.end)}</small>`;
      }
      const badge = active === true ? `<span class="badge closed">vietata</span>` : active === false ? `<span class="badge open">aperta</span>` : "";
      return `<tr class="${active ? "active" : ""}${hl}"><td>${esc(r.species)}${r.note ? `<small class="muted">${esc(r.note)}</small>` : ""}</td><td>${per}${when}</td><td>${badge}</td></tr>`;
    }).join("");
    const dayBanner = g.openDays && !dayAllowed(g, state.date)
      ? `<p class="badge closed">Il ${fmtDate(state.date)} in queste acque non si pesca (giorno di chiusura settimanale)</p>` : "";
    return `${g.scope ? `<h4>${esc(g.scope)}</h4>` : ""}${g.note ? `<p class="muted">${esc(g.note)}</p>` : ""}${dayBanner}
      <table class="tbl"><thead><tr><th>Specie</th><th>Divieto</th><th>${fmtDate(state.date)}</th></tr></thead><tbody>${rows}</tbody></table>`;
  }).join("");
  return groups + notes(c.notes);
}

function simpleTable(groups, cols, cell) {
  return (groups || []).map((g) => {
    const rows = g.rows.map((r) => {
      const hl = state.species && rowCovers(r.species, state.species) ? ' class="hl"' : "";
      return `<tr${hl}><td>${esc(r.species)}${r.note ? `<small class="muted">${esc(r.note)}</small>` : ""}</td><td>${cell(r)}</td></tr>`;
    }).join("");
    return `${g.scope ? `<h4>${esc(g.scope)}</h4>` : ""}${g.note ? `<p class="muted">${esc(g.note)}</p>` : ""}
      <table class="tbl"><thead><tr>${cols.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
  }).join("");
}

const chips = (list, cls = "") => `<div class="chips">${list.map((s) => {
  const id = canonical(s);
  return SPECIES[id] ? `<a href="#" class="chip ${cls}" data-species="${esc(id)}">${esc(s)}</a>` : `<span class="chip ${cls}">${esc(s)}</span>`;
}).join("")}</div>`;
function protectedBody(p) {
  if (!p) return "";
  return (p.species?.length ? chips(p.species, "protected") : "") +
    (p.groups || []).map((g) => `<h4>${esc(g.scope)}</h4>${chips(g.species, "protected")}`).join("") + notes(p.notes);
}

function todayCard(basin) {
  const d = fmtDate(state.date);
  if (state.species) {
    const sp = state.species;
    const st = speciesStatus(basin, sp, state.date);
    const cl = closuresFor(basin, sp, state.date);
    const sz = sizesFor(basin, sp);
    const lim = limitsFor(basin, sp);
    const lines = [];
    const describe = (c) => {
      const pd = c.row.from ? periodDates(c.row.from, c.row.to, state.date) : null;
      const what = c.kind === "always" ? "sempre protetta"
        : c.kind === "day" ? "oggi è giorno di chiusura settimanale"
        : c.row.from ? `divieto ${esc(c.row.from)} → ${esc(c.row.to)}${pd ? ` (${fmtDate(pd.start)} – ${fmtDate(pd.end)})` : ""}` : esc(c.row.text || "");
      const tag = c.kind === "period" && c.row.species !== labelForSpecies(sp) ? ` <span class="muted">[${esc(c.row.species)}${c.row.note ? ` – ${esc(c.row.note)}` : ""}]</span>` : c.row.note ? ` <span class="muted">[${esc(c.row.note)}]</span>` : "";
      return what + tag;
    };
    // one line per scope: if something forbids fishing, show only that
    const byScope = new Map();
    for (const c of cl) {
      const k = scopeKey(c.scope);
      if (!byScope.has(k)) byScope.set(k, []);
      byScope.get(k).push(c);
    }
    for (const [k, es] of byScope) {
      const label = k ? `<strong>${esc(k)}</strong>: ` : "";
      const closed = es.filter((c) => c.closed === true), unknown = es.filter((c) => c.closed === null);
      if (closed.length) lines.push(`<li>${label}🚫 ${closed.map(describe).join("; ")}</li>`);
      else if (unknown.length) lines.push(`<li>${label}❔ ${unknown.map(describe).join("; ")}</li>`);
      else lines.push(`<li>${label}✅ aperta — ${es.map(describe).join("; ")}</li>`);
    }
    // scopes where nothing applies to this species: say so explicitly
    const seen = new Set(cl.map((c) => scopeKey(c.scope)));
    const scoped = [...(basin.closures?.groups || []), ...(basin.protected?.groups || [])].filter((g) => g.scope);
    if (cl.length && scoped.length > 1) {
      for (const g of scoped) {
        const k = scopeKey(g.scope);
        if (seen.has(k)) continue;
        seen.add(k);
        lines.push(`<li><strong>${esc(g.scope)}</strong>: ✅ nessun divieto in corso per questa specie</li>`);
      }
    }
    for (const s of sz) lines.push(`<li>📏 Misura minima${s.scope ? ` (${esc(s.scope)})` : ""}: <strong>${s.row.cm != null ? `${s.row.cm} cm` : esc(s.row.text)}</strong>${s.row.note ? ` <span class="muted">${esc(s.row.note)}</span>` : ""}</li>`);
    for (const l of lim) lines.push(`<li>🧺 Limite${l.scope ? ` (${esc(l.scope)})` : ""}: <strong>${esc(l.row.limit)}</strong> <span class="muted">[${esc(l.row.species)}]</span></li>`);
    if (!cl.length && st === "open") lines.unshift(`<li>Nessun periodo di divieto specifico per questa specie nel bacino.</li>`);
    return `<div class="card today" style="border-left-color:${STATUS[st].color}">
      <h3><span class="dot" style="background:${STATUS[st].color}"></span>${esc(labelForSpecies(sp))} · ${d}</h3>
      <p><strong>${STATUS[st].label}</strong></p><ul>${lines.join("")}</ul>
      <p class="muted">Controlla anche le zone speciali (no kill, divieto assoluto…) e le regole del tratto in cui peschi.</p></div>`;
  }
  const active = [];
  for (const g of basin.closures?.groups || []) {
    if (!dayAllowed(g, state.date)) { active.push(`<li>${g.scope ? `<strong>${esc(g.scope)}</strong>: ` : ""}giorno di chiusura settimanale, pesca non consentita</li>`); continue; }
    const sp = g.rows.filter((r) => r.from && inPeriod(r.from, r.to, state.date)).map((r) => r.species);
    if (sp.length) active.push(`<li>${g.scope ? `<strong>${esc(g.scope)}</strong>: ` : ""}${sp.map(esc).join(", ")}</li>`);
  }
  return `<div class="card today ${active.length ? "has-closures" : ""}">
    <h3>📅 Divieti stagionali in corso · ${d}</h3>
    ${active.length ? `<ul>${active.join("")}</ul>` : "<p>Nessun divieto stagionale in corso per le specie in tabella.</p>"}
    <p class="muted">Le specie protette sono sempre vietate. Scegli una specie in alto per i dettagli.</p></div>`;
}

function renderBasin(id) {
  const b = state.basins.get(id);
  const f = state.geo.features.find((x) => x.properties.id === id);
  if (!b) {
    return `<button class="back" data-basin="0">← Tutti i bacini</button>
      <h2><span class="num big" style="background:${COLORS[id]}">${id}</span>${esc(f.properties.nome)}</h2>
      <div class="card hint">I dati strutturati di questo bacino non sono ancora disponibili. Consulta il prontuario ufficiale sul sito di Regione Lombardia.</div>
      ${licenseCard()}${disclaimer()}`;
  }
  const zones = (b.zones || []).map((z) =>
    section(`${z.title}`, `${z.kind ? `<span class="badge zone-${z.kind}">${esc(ZONE_LABELS[z.kind] || z.kind)}</span>` : ""}${richText(z.text)}${z.items?.length ? `<ul>${z.items.map((i) => `<li>${linkify(esc(i))}</li>`).join("")}</ul>` : ""}`, { basin: b, page: z.page })
  ).join("");
  const cls = b.classification;
  const classBody = cls ? `${richText(cls.text)}${(cls.groups || []).map((g) => `<h4>${esc(g.label || "Acque di tipo " + g.type)}</h4>${richText(g.text)}${g.items?.length ? `<ul>${g.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : ""}`).join("")}${notes(cls.notes)}` : "";
  const licExtra = b.license ? `<h4>Nel bacino ${b.id}</h4>${richText(b.license.text)}${notes(b.license.notes)}` : "";
  return `
    <button class="back" data-basin="0">← Tutti i bacini</button>
    <h2><span class="num big" style="background:${COLORS[id]}">${id}</span>${esc(b.name)}</h2>
    <p class="meta">Prontuario ${esc(b.updated || "")}${b.pdf ? ` · <a href="${pdfUrl(b)}" target="_blank" rel="noopener">PDF originale ↗</a>` : ""}${b.authority ? ` · ${esc(b.authority.name)}` : ""}</p>
    ${waterCard(b)}
    ${b.warning ? `<div class="card warning">⚠️ ${esc(b.warning)}</div>` : ""}
    ${todayCard(b)}
    ${section("Periodi di divieto", closureTable(b), { open: true, basin: b, page: b.closures?.page, id: "closures" })}
    ${section("Misure minime", b.sizes ? simpleTable(b.sizes.groups, ["Specie", "Minimo"], (r) => r.cm != null ? `<strong>${r.cm} cm</strong>` : esc(r.text)) + notes(b.sizes.notes) : "", { open: true, basin: b, page: b.sizes?.page })}
    ${section("Limiti di cattura giornalieri", b.limits ? simpleTable(b.limits.groups, ["Specie", "Limite"], (r) => `<strong>${esc(r.limit)}</strong>`) + notes(b.limits.notes) : "", { basin: b, page: b.limits?.page })}
    ${section("Specie protette (pesca sempre vietata)", protectedBody(b.protected), { basin: b, page: b.protected?.page })}
    ${section("Specie alloctone dannose", b.invasive ? chips(b.invasive.species, "invasive") + notes(b.invasive.notes) : "", { basin: b, page: b.invasive?.page })}
    ${section("Licenza e permessi", licenseCard(licExtra), { basin: b, page: b.license?.page })}
    ${section("Classificazione delle acque", classBody, { basin: b, page: cls?.page })}
    ${section("Pesca da natante", b.boat ? richText(b.boat.text) : "", { basin: b, page: b.boat?.page })}
    ${(b.rules || []).map((r) => section(r.title, richText(r.text), { basin: b, page: r.page })).join("")}
    ${section("Divieti", b.prohibitions ? `<ul>${b.prohibitions.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>${notes(b.prohibitions.notes)}` : "", { basin: b, page: b.prohibitions?.page })}
    ${zones ? `<h3 class="list-title">Zone speciali</h3>${zones}` : ""}
    ${section("Territorio del bacino", b.territory ? richText(b.territory.text) : "", { basin: b, page: b.territory?.page })}
    ${section("Contatti", b.authority ? `<p>${esc(b.authority.name)}</p>${b.authority.email ? `<p>✉️ <a href="mailto:${esc(b.authority.email)}">${esc(b.authority.email)}</a></p>` : ""}${b.authority.phone ? `<p>☎️ ${esc(b.authority.phone)}</p>` : ""}${b.authority.address ? `<p>${esc(b.authority.address)}</p>` : ""}` : "", {})}
    ${disclaimer(b)}`;
}

// ---------- actions ----------
function select(id, { zoom = true } = {}) {
  if ((id || null) !== state.selected) state.water = null;
  state.selected = id || null;
  writeHash(); render(); refreshMap();
  if (state.selected) setSheet("full");
  if (state.selected && zoom) zoomTo(state.selected);
}
function setSpecies(id) {
  state.species = id ? canonical(id) : null;
  $("#species").value = state.species ? labelForSpecies(state.species) : "";
  $("#species-clear").hidden = !state.species;
  writeHash(); render(); refreshMap();
}

function bindControls() {
  const dateInput = $("#date");
  dateInput.value = isoDate(state.date);
  dateInput.addEventListener("change", () => {
    state.date = dateInput.value ? new Date(dateInput.value + "T12:00:00") : new Date();
    writeHash(); render(); refreshMap();
  });
  const sp = $("#species");
  $("#species-list").innerHTML = state.speciesList.map((s) => `<option value="${esc(s.label)}">`).join("");
  const apply = () => {
    const v = sp.value.trim();
    if (!v) return setSpecies(null);
    const c = canonical(v);
    const hit = state.speciesList.find((s) => s.id === c) || state.speciesList.find((s) => s.id.startsWith(c));
    if (hit) setSpecies(hit.id);
  };
  sp.addEventListener("change", apply);
  sp.addEventListener("keydown", (e) => { if (e.key === "Enter") apply(); });
  $("#species-clear").addEventListener("click", () => setSpecies(null));
  $("#locate").addEventListener("click", locate);
  $("#home-link").addEventListener("click", (e) => { e.preventDefault(); select(null); showRegion(); });
  initSheet();
  window.addEventListener("hashchange", () => { readHash(); syncInputs(); render(); refreshMap(); });
}
function syncInputs() {
  $("#date").value = isoDate(state.date);
  $("#species").value = state.species ? labelForSpecies(state.species) : "";
  $("#species-clear").hidden = !state.species;
}

// ---------- boot ----------
async function boot() {
  readHash();
  const get = (u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const watersP = get(`${BASE}/acque.geojson`);
  [state.region, state.geo] = await Promise.all([get(`${BASE}/region.json`), get(`${BASE}/bacini.geojson`)]);
  const ids = state.geo.features.map((f) => f.properties.id);
  const docs = await Promise.all(ids.map((id) => get(`${BASE}/bacini/${id}.json`)));
  ids.forEach((id, i) => docs[i] && state.basins.set(id, docs[i]));
  state.speciesList = collectSpecies([...state.basins.values()]);
  if (state.species) state.species = canonical(state.species);
  state.waters = await watersP;
  setMatchConfig(state.waters?.match);
  initMap();
  bindControls();
  syncInputs();
  render();
  if (state.selected) { setSheet("full"); zoomTo(state.selected); }
  else if (sheetHeight()) showRegion(false);
}
boot();
