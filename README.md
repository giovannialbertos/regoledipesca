# Pesca in Lombardia

An interactive map of the recreational fishing rules in Lombardy's 14 fishing basins (*bacini di pesca*). For each basin it shows licences and permits, closed seasons, minimum sizes, catch limits, protected species, prohibitions and special zones. Pick a species and a date and the map is coloured by whether you can fish for it there.

The rules are a hand-curated summary of the official handbooks (*prontuari*) published by [Regione Lombardia](https://www.regione.lombardia.it/agricoltura/esercizio-della-pesca--normativa-e-regolamentazione#attachment). The summary is not official: every section links to the page of the original PDF it comes from. The interface is in Italian.

## Layout

```
site/                      the static website (deployed as is, no build step)
  index.html, css/, js/    app: vanilla JS modules + Leaflet
  data/lombardia/
    region.json            licence, general rules, source URLs, dataAsOf
    bacini.geojson         basin boundaries (generated, see below)
    acque.geojson          rivers, canals and lakes from OpenStreetMap (generated, see below)
    bacini/<n>.json        rules for basin n (curated by hand)
  pdf/lombardia/           the official PDFs the site links to
tools/
  validate.mjs             checks every basin JSON (dates, species, PDFs, pages)
  sync_sources.py          downloads the official ZIPs and detects changed PDFs
  build_basins.py          rebuilds bacini.geojson from the regional map PDF
  build_waters.py          rebuilds acque.geojson from OpenStreetMap
sources.lock.json          sha256 of every PDF in the official archives
.github/workflows/
  pages.yml                validates and publishes site/ to GitHub Pages
  check-sources.yml        weekly check of the official PDFs, opens an issue on change
```

## Run locally

```sh
cd site && python3 -m http.server 8000
# open http://localhost:8000
```

The URL hash keeps the state, e.g. `#b=5&s=trota%20fario&d=2026-06-16` (basin, species, date). `w=<id>` adds the selected water body.

## Publish on GitHub Pages (free)

1. Create a GitHub repository and push this folder to its `main` branch.
2. In the repository, open **Settings → Pages** and set **Source** to **GitHub Actions**.
3. Each push that touches `site/` runs `pages.yml`: it validates the data, then publishes the site at `https://<user>.github.io/<repo>/`.

All paths are relative, so the site works in a sub-folder.

## When the Region updates the PDFs

Every Monday `check-sources.yml` downloads the two official ZIP archives and compares their PDFs with `sources.lock.json`. If anything changed, it opens (or comments on) an issue labelled `fonti-aggiornate` that lists the new, changed and removed files. The workflow only needs the default `GITHUB_TOKEN`. You can also run it by hand from the Actions tab.

To apply an update:

```sh
python3 tools/sync_sources.py --apply   # update sources.lock.json and site/pdf/
# re-read the changed handbooks and edit site/data/lombardia/bacini/<n>.json
#   (fields "pdf" and "updated", plus the rules that changed)
# set "dataAsOf" in site/data/lombardia/region.json
node tools/validate.mjs                 # must report 0 errors
```

Without `--apply` the script only reports, and exits with code 2 when something changed. It uses only the Python standard library.

## Basin data format

Each `bacini/<n>.json` has English keys and Italian content. Dates are Italian expressions that the app turns into real dates: `"1 maggio"`, `"prima domenica di ottobre"`, `"ultima domenica di febbraio"`.

- `closures.groups[]`: one group per type of water (`scope`). Rows are `{species, from, to, note?}`, `{species, always: true}` or `{species, text}` (for rules that are not a date range).
  - A row can exclude species: `{"species": "Tutte le specie", "except": ["Trota iridea"], ...}`.
  - Weekly closures: `openDays` (0 = Sunday), `openDates` (`"MM-DD"`, holidays), and `extraDays` (`[{days: [5], from, to}]`, e.g. Fridays from 12 June).
- `protected`: `species` (protected everywhere in the basin), plus optional `groups` (protected only in one scope).
- `sizes.groups[].rows[]` `{species, cm | text, note?}`, `limits.groups[].rows[]` `{species, limit}`.
- `license`, `classification`, `boat`, `rules[]`, `prohibitions`, `zones[]` (`kind`: `protection`, `nokill`, `restriction`, `special`, `winter`, `competition`) are descriptive.
- Every section has the `page` of the PDF it comes from. `warning` shows a banner, used for old handbooks.

A species status is worked out per scope. *Protected* or *closed* means that applies in every scope. *Partial* means fishing is closed in some waters but not in others. Species names resolve through the dictionary in `site/js/species.js` (aliases such as *persico reale* → *pesce persico*, and groups such as *salmonidi* or *trote*). If the validator warns about an unknown species, add it there.

## Basin boundaries

There is no official open dataset of the fishing basins. `build_basins.py` rebuilds them from the regional map PDF (`Bacini pesca (cartina).pdf`):

1. It georeferences the map against the official province boundaries (median error about 15 m).
2. It segments the coloured raster areas.
3. It snaps the result to the regional border.

The boundaries are therefore **approximate**, to within a few hundred metres. The legal boundaries are the ones described in each handbook.

```sh
uv run tools/build_basins.py            # about 3 minutes; --debug DIR writes diagnostic images
```

It also fills holes under 1 km² (raster noise, e.g. map labels). Run `build_waters.py` after it, because waters are assigned to basins by these shapes.

## Water bodies

The map draws rivers, canals and lakes. Hovering one shows the rules of its basin that mention it; clicking it opens them all in the panel. For example, hovering the Lambro in basin 4 shows the stretches where a FIPSAS card is needed. Waters the handbook mentions are dark blue; the others are light blue. Small streams and canals that no rule mentions appear only from zoom 10.

`build_waters.py` downloads the named waters of Lombardy from the Overpass API and caches them in `tools/cache/`. It then:

1. merges spellings of the same name ("Fiume Lambro" and "Lambro") and cuts each river where it crosses a basin border;
2. gives each piece name *keys*. The full name always matches. A short name matches only when a type word comes just before it: for lakes "lago"/"laghi"; for canals and streams words such as "roggia", "cavo", "torrente", "T.". This keeps "una sola canna" from matching Cavo Sola. Rivers match on the short name alone ("Lambro");
3. keeps every river, the large lakes, canals and streams, and any smaller water that a rule mentions.

`site/js/waters.js` does the matching in the browser on the same keys. It reads the word lists that the script writes into `acque.geojson`, so both sides match names the same way. Rerun the script after editing a basin JSON: it decides which small waters to keep and which are drawn as "mentioned".

```sh
uv run tools/build_waters.py            # ~15 s with the cache; --refresh downloads OSM again (a few minutes)
```

Tuning lists at the top of the script: `STOP` and `GENERIC` (words too common to identify a water), `ALIASES` (Verbano, Lario, Sebino…), `FORCE` (basin to use for a water body, e.g. Po → 2, Lago di Mezzola → 5). The data is © OpenStreetMap contributors (ODbL), credited on the map. OSM names and courses can differ from the handbooks.

## Adding another region

The app loads `data/<region>/region.json`, `bacini.geojson`, `bacini/<n>.json` and, if present, `acque.geojson`. The region is the `REGION` constant in `site/js/app.js`. A new region needs:

- the same three kinds of file under `site/data/<region>/`;
- its PDFs under `site/pdf/<region>/`;
- its source URLs in `region.json`.

The rules logic does not depend on the region.

## Disclaimer

This is an unofficial summary for information only. The official handbooks are themselves informational: the law in force (L.R. 31/2008, R.R. 2/2018 and the regional decrees) is what counts. Always check the original PDF and the local signs.
