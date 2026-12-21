// Italian date expressions used in the regulations, e.g. "1 maggio",
// "prima domenica di ottobre", "ultima domenica di febbraio".

const MONTHS = {
  gennaio: 0, febbraio: 1, marzo: 2, aprile: 3, maggio: 4, giugno: 5,
  luglio: 6, agosto: 7, settembre: 8, ottobre: 9, novembre: 10, dicembre: 11,
};
const WEEKDAYS = { domenica: 0, lunedi: 1, martedi: 2, mercoledi: 3, giovedi: 4, venerdi: 5, sabato: 6 };
const ORDINALS = { prim: 1, second: 2, terz: 3, quart: 4, quint: 5, ultim: -1 };

const strip = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

/** Parse an expression into a function year -> Date, or null if not understood. */
export function parseDateExpr(expr) {
  if (!expr) return null;
  const s = strip(expr).replace(/°/g, "").replace(/\s+/g, " ");
  let m = s.match(/^(\d{1,2}) (\w+)$/);
  if (m && m[2] in MONTHS) {
    const day = +m[1], month = MONTHS[m[2]];
    return (y) => new Date(y, month, day);
  }
  m = s.match(/^(prim|second|terz|quart|quint|ultim)[oa] (\w+) d[ie]l?l?'? ?(\w+)$/);
  if (m && m[2] in WEEKDAYS && m[3] in MONTHS) {
    const nth = ORDINALS[m[1]], wd = WEEKDAYS[m[2]], month = MONTHS[m[3]];
    return (y) => nthWeekday(y, month, wd, nth);
  }
  return null;
}

function nthWeekday(year, month, weekday, nth) {
  if (nth > 0) {
    const first = new Date(year, month, 1);
    const offset = (weekday - first.getDay() + 7) % 7;
    return new Date(year, month, 1 + offset + (nth - 1) * 7);
  }
  const last = new Date(year, month + 1, 0);
  const offset = (last.getDay() - weekday + 7) % 7;
  return new Date(year, month, last.getDate() - offset);
}

const dayOnly = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/**
 * Is `date` inside the period from..to (inclusive)? Periods may wrap the year
 * (e.g. October -> February). Returns null when the period can't be parsed.
 */
export function inPeriod(fromExpr, toExpr, date) {
  const f = parseDateExpr(fromExpr), t = parseDateExpr(toExpr);
  if (!f || !t) return null;
  const d = dayOnly(date), y = d.getFullYear();
  const start = f(y), end = t(y);
  if (start <= end) return d >= start && d <= end;
  return d >= start || d <= end; // wraps over new year
}

/** Concrete dates of the period that contains or follows `date`, for display. */
export function periodDates(fromExpr, toExpr, date) {
  const f = parseDateExpr(fromExpr), t = parseDateExpr(toExpr);
  if (!f || !t) return null;
  const y = date.getFullYear();
  let start = f(y), end = t(y);
  if (start > end) {
    if (dayOnly(date) <= end) start = f(y - 1);
    else end = t(y + 1);
  }
  return { start, end };
}

export const fmtDate = (d) =>
  d.toLocaleDateString("it-IT", { day: "numeric", month: "short", year: "numeric" });

export function isoDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
