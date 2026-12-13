// Weekly pub list update from OpenStreetMap.
// Run: node scripts/update.mjs            (updates pubs.json and CHANGELOG.md)
//      node scripts/update.mjs --dry-run  (just prints what would change)
//
// Rules:
// - New pubs on the map are added, and given an area (see data/area-rules.json).
// - A pub that disappears from the map is only marked closed after it has been
//   missing for 2 runs in a row (so a one-off map editing mistake doesn't close it).
// - A pub tagged "disused" on the map is closed straight away.
// - A pub that is re-mapped (same name, same spot, new map id) keeps its id, so
//   visits saved in the app stay linked to it.
// - Closed pubs are never deleted, so visits to them are kept.
// - If lots of pubs vanish at once, nothing is saved: the map data is probably broken.
// - overrides.json always wins.

import { readFile, writeFile } from "node:fs/promises";

const DRY = process.argv.includes("--dry-run");
const MISSING_RUNS_TO_CLOSE = 2;
const MAX_VANISH_SHARE = 0.05; // abort if more than 5% of open pubs vanish in one run
const SAME_PUB_METRES = 150;

// South Glos parishes next to Bristol that count as part of the list
const FRINGE_PARISHES = ["Kingswood", "Staple Hill and Mangotsfield", "Emersons Green", "Downend and Bromley Heath", "Hanham",
  "Hanham Abbots", "Oldland", "Siston", "Filton", "Bradley Stoke", "Stoke Gifford", "Patchway", "Winterbourne"];

const ENDPOINTS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter"];
const QUERY = `[out:json][timeout:180];
area["boundary"="administrative"]["name"="City of Bristol"]["admin_level"="6"]->.bri;
area["boundary"="administrative"]["name"="South Gloucestershire"]["admin_level"="6"]->.sg;
nwr["amenity"="pub"](area.bri);
out center tags;
nwr["disused:amenity"="pub"](area.bri);
out center tags;
rel(area.sg)["boundary"="administrative"]["admin_level"="10"]["name"~"^(${FRINGE_PARISHES.join("|")})$"];
foreach -> .p {
  .p out tags;
  .p map_to_area -> .pa;
  nwr["amenity"="pub"](area.pa);
  out center tags;
  nwr["disused:amenity"="pub"](area.pa);
  out center tags;
}`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const today = new Date().toISOString().slice(0, 10);
const readJson = async f => JSON.parse(await readFile(new URL("../" + f, import.meta.url), "utf8"));
const writeText = (f, s) => writeFile(new URL("../" + f, import.meta.url), s, "utf8");

async function fetchOverpass() {
  let lastErr;
  for (let attempt = 0; attempt < 6; attempt++) {
    const url = ENDPOINTS[attempt % ENDPOINTS.length];
    try {
      const res = await fetch(url, { method: "POST", body: new URLSearchParams({ data: QUERY }),
        headers: { "User-Agent": "pubcount-data-updater/1.0" } });
      if (res.ok) return await res.json();
      lastErr = new Error(`${url} answered ${res.status}`);
    } catch (e) { lastErr = e; }
    console.log(`Overpass busy (${lastErr.message}), retrying…`);
    await sleep(30000 * (attempt + 1));
  }
  throw lastErr;
}

const norm = s => String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/^the\s+/, "").replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
const metres = (a, b) => Math.hypot((a.lat - b.lat) * 111200, (a.lon - b.lon) * 111200 * Math.cos(a.lat * Math.PI / 180));
const round6 = x => Math.round(x * 1e6) / 1e6;

function fromElement(e) {
  const t = e.tags || {};
  return {
    name: t.name || null,
    address: [t["addr:housenumber"], t["addr:street"]].filter(Boolean).join(" "),
    postcode: t["addr:postcode"] || null,
    lat: round6(e.lat ?? e.center.lat),
    lon: round6(e.lon ?? e.center.lon),
    website: t.website || t["contact:website"] || null,
    brewery: t.brewery || null,
  };
}

async function main() {
  const [doc, overrides, rules, places] = await Promise.all(
    ["pubs.json", "overrides.json", "data/area-rules.json", "data/places.json"].map(readJson));
  // Places that are on the map as pubs but aren't really pubs (e.g. bars): removed, and never added back,
  // even if they're re-mapped under a new id (matched by name).
  const excludedIds = new Set(Object.entries(overrides).filter(([, o]) => o.exclude).map(([id]) => id));
  const excludedNames = new Set(Object.values(overrides).filter(o => o.exclude && o.name).map(o => norm(o.name)));
  const isExcluded = (id, name) => excludedIds.has(id) || excludedNames.has(norm(name));
  const removed = doc.pubs.filter(p => isExcluded(p.id, p.name) || isExcluded(p.osm, p.name));
  const pubs = doc.pubs.filter(p => !removed.includes(p));
  const before = JSON.stringify(doc.pubs); // snapshot now: later steps edit these pub objects in place

  // 1. Read the map: live pubs and "disused" pubs, with council and parish
  const osm = await fetchOverpass();
  const live = new Map(), disused = new Set();
  let council = "Bristol", parish = null;
  for (const e of osm.elements) {
    if (e.type === "relation" && e.tags?.admin_level === "10") { council = "South Gloucestershire"; parish = e.tags.name; continue; }
    const key = `osm-${e.type}-${e.id}`;
    if (e.tags?.amenity === "pub") { if (!live.has(key)) live.set(key, { key, council, parish, ...fromElement(e) }); }
    else if (e.tags?.["disused:amenity"] === "pub") disused.add(key);
  }
  const openNow = pubs.filter(p => p.status === "open" && !p.manual).length;
  if (live.size < openNow * 0.9) throw new Error(`Only ${live.size} pubs on the map against ${openNow} open in the list. Stopping: the map data looks incomplete.`);

  const changes = { added: [], closed: [], reopened: [], relinked: [], renamed: [], removed: removed.map(p => `${p.name} (not a pub)`) };
  const used = new Set([...live.values()].filter(e => isExcluded(e.key, e.name)).map(e => e.key));

  // 2. Existing pubs
  for (const p of pubs) {
    const e = live.get(p.osm);
    if (e) {
      used.add(p.osm);
      if (e.name && e.name !== p.name && !overrides[p.id]?.name) { changes.renamed.push(`${p.name} → ${e.name}`); p.name = e.name; }
      for (const f of ["address", "postcode", "website", "brewery", "lat", "lon"]) if (e[f]) p[f] = e[f];
      delete p.missingRuns;
      if (p.status === "closed" && overrides[p.id]?.status !== "closed") { p.status = "open"; delete p.closedOn; changes.reopened.push(p.name); }
    }
  }
  // Pubs re-mapped under a new id: same name, close by
  const unmatchedLive = [...live.values()].filter(e => !used.has(e.key) && e.name);
  for (const p of pubs) {
    if (used.has(p.osm) || disused.has(p.osm)) continue;
    const twin = unmatchedLive.find(e => !used.has(e.key) && norm(e.name) === norm(p.name) && metres(e, p) < SAME_PUB_METRES);
    if (twin) {
      used.add(twin.key);
      changes.relinked.push(`${p.name} (${p.osm} → ${twin.key})`);
      p.osm = twin.key;
      delete p.missingRuns;
      if (p.status === "closed" && overrides[p.id]?.status !== "closed") { p.status = "open"; delete p.closedOn; changes.reopened.push(p.name); }
    }
  }
  // Missing or disused pubs (pubs added by hand aren't on the map as pubs, so they're never closed automatically)
  for (const p of pubs) {
    if (used.has(p.osm) || p.status !== "open" || p.manual) continue;
    if (disused.has(p.osm)) { p.status = "closed"; p.closedOn = today; changes.closed.push(`${p.name} (marked disused on the map)`); continue; }
    p.missingRuns = (p.missingRuns || 0) + 1;
    if (p.missingRuns >= MISSING_RUNS_TO_CLOSE) { p.status = "closed"; p.closedOn = today; delete p.missingRuns; changes.closed.push(`${p.name} (gone from the map)`); }
  }
  const vanishing = pubs.filter(p => p.status === "open" && p.missingRuns).length + changes.closed.length;
  if (vanishing > openNow * MAX_VANISH_SHARE)
    throw new Error(`${vanishing} pubs have vanished from the map at once. Stopping without saving: this looks like a map problem, not real closures.`);

  // 3. New pubs
  for (const e of unmatchedLive) {
    if (used.has(e.key)) continue;
    const nearest = places.reduce((best, pl) => (metres(e, pl) < metres(e, best) ? pl : best));
    let hood = nearest.name;
    if (rules.lesserKnown.includes(hood) && rules.byParish[e.parish]) hood = rules.byParish[e.parish];
    const area = rules.merge[hood] || hood;
    pubs.push({ id: e.key, osm: e.key, name: e.name, address: e.address, postcode: e.postcode, area, neighbourhood: hood,
      council: e.council, parish: e.parish, lat: e.lat, lon: e.lon, website: e.website, brewery: e.brewery, status: "open", addedOn: today });
    changes.added.push(`${e.name} (${area})`);
  }

  // 4. Manual overrides always win
  // Pubs added by hand ("add" in overrides.json): places the map doesn't tag as a pub, but you count as one.
  for (const [id, o] of Object.entries(overrides)) {
    if (!o.add) continue;
    const a = o.add;
    const existing = pubs.find(p => p.id === id);
    if (existing) {
      // Already in the list: keep its location and address in step with overrides.json
      for (const [f, v] of [["address", a.address || ""], ["postcode", a.postcode || null], ["lat", a.lat], ["lon", a.lon]]) existing[f] = v;
      continue;
    }
    pubs.push({ id, osm: a.osm || id, manual: true, name: a.name, address: a.address || "", postcode: a.postcode || null, area: a.area,
      neighbourhood: a.neighbourhood || a.area, council: a.council || "Bristol", parish: a.parish || null, lat: a.lat, lon: a.lon,
      website: a.website || null, brewery: null, status: "open", addedOn: today });
    changes.added.push(`${a.name} (${a.area}, added by hand)`);
  }
  for (const p of pubs) {
    const o = overrides[p.id];
    if (!o) continue;
    if (o.status === "closed" && p.status !== "closed") { p.closedOn = today; changes.closed.push(`${p.name} (closed by hand)`); }
    for (const f of ["name", "area", "status"]) if (o[f]) p[f] = o[f];
    if (p.status === "open") delete p.closedOn;
  }

  // 5. Save
  const counts = Object.entries(changes).filter(([, v]) => v.length);
  pubs.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
  const pendingMissing = pubs.filter(p => p.missingRuns).map(p => p.name);
  console.log(`Map: ${live.size} pubs. List: ${pubs.filter(p => p.status === "open").length} open, ${pubs.filter(p => p.status === "closed").length} closed.`);
  for (const [k, v] of counts) console.log(`${k}: ${v.join("; ")}`);
  if (pendingMissing.length) console.log(`Missing from the map this week (closed if still missing next run): ${pendingMissing.join("; ")}`);
  if (!counts.length && !pendingMissing.length) console.log("No changes.");
  if (DRY) return;

  if (counts.length || pendingMissing.length || JSON.stringify(pubs) !== before) {
    doc.updated = today;
    doc.pubs = pubs;
    await writeText("pubs.json", JSON.stringify(doc, null, 2) + "\n");
  }
  if (counts.length) {
    let log = "";
    try { log = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8"); } catch {}
    const label = { added: "New", closed: "Closed", reopened: "Reopened", relinked: "Re-mapped (kept the same id)", renamed: "Renamed", removed: "Removed" };
    const entry = `## ${today}\n` + counts.map(([k, v]) => v.map(x => `- ${label[k]}: ${x}`).join("\n")).join("\n") + "\n\n";
    await writeText("CHANGELOG.md", log.replace(/^(# .*\n\n)?/, m => (m || "# Pub list changes\n\n") + entry));
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
