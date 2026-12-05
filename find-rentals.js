#!/usr/bin/env node
"use strict";
// ---------------------------------------------------------------------------
// Rīga centre rental finder.
//
//   node find-rentals.js            normal run
//   node find-rentals.js --fast     skip the ss.lv deep read (quicker, shallower)
//   node find-rentals.js --report   rebuild the report from the last run's cache,
//                                   without touching the network
//
// Pipeline: collect → pre-filter → deep-read ss.lv → final filter → collapse
// duplicates → carry user verdicts across the merge → write listings.html + .csv
//
// Everything tunable lives in config.json. The scraping specifics live in
// lib/sources/*.js; the parts most likely to need a tweak when a site changes
// its markup are documented there.
// ---------------------------------------------------------------------------
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
const STATE_DIR = path.join(ROOT, "state");
const SEEN_FILE = path.join(STATE_DIR, "seen.json");
const CACHE_FILE = path.join(STATE_DIR, "last-run.json");

const sslv = require("./lib/sources/sslv");
const city24 = require("./lib/sources/city24");
const pplv = require("./lib/sources/pplv");
const varianti = require("./lib/sources/varianti");
const latio = require("./lib/sources/latio");
const arcoreal = require("./lib/sources/arcoreal");
const reklama = require("./lib/sources/reklama");
const { dedupe } = require("./lib/dedupe");
const { geocodeAll } = require("./lib/geocode");
const { loadUserState, saveUserState, spreadVerdicts, countVerdicts } = require("./lib/state");
const { writeHTML, writeCSV } = require("./lib/report");
const { loadPois, attachNearest } = require("./lib/pois");
const { loadEnergy, attachEnergy } = require("./lib/energy");
const { loadCerts } = require("./lib/certs");
const { loadRsWinter } = require("./lib/rsmonthly");
const { loadBuildings } = require("./lib/buildings");
const { roomRentalHit } = require("./lib/detect");

const ARGS = new Set(process.argv.slice(2));
const FAST = ARGS.has("--fast");
const REPORT_ONLY = ARGS.has("--report");

const log = (s) => console.log(s);
const t0 = Date.now();

// --- filtering --------------------------------------------------------------

const ABS_MAX_PRICE = Math.max(CONFIG.maxPrice, CONFIG.maxPriceWithUtilities || 0);
const priceCap = (l) =>
  l.utilities === "included" ? CONFIG.maxPriceWithUtilities || CONFIG.maxPrice : CONFIG.maxPrice;

function passesBase(l) {
  if (l.rooms != null && !CONFIG.allowedRooms.includes(l.rooms)) return false;
  if (CONFIG.minArea && l.area != null && l.area < CONFIG.minArea) return false;
  if (CONFIG.excludeFirstFloor && l.floorNum === 1) return false;
  if (CONFIG.excludeOld && l.renovation === "old") return false;
  if (CONFIG.requireRenovated && l.renovation !== "renovated") return false;
  return true;
}

// Before the deep read we do not yet know whether utilities are included, so we
// admit anything under the higher cap and tighten up afterwards.
function preFilter(l) {
  if (l.price == null) return false;
  if (l.price < CONFIG.minPrice || l.price > ABS_MAX_PRICE) return false;
  return passesBase(l);
}

function finalFilter(l) {
  if (l.shortTerm) return false;
  if (l.price == null) return false;
  if (l.price < CONFIG.minPrice || l.price > priceCap(l)) return false;
  if (CONFIG.requireUtilitiesIncluded && l.utilities !== "included") return false;
  return passesBase(l);
}

function sortListings(list) {
  const utilRank = { included: 0, unknown: 1, excluded: 2 };
  const renoRank = { renovated: 0, unknown: 1, old: 2 };
  list.sort((a, b) => {
    if (CONFIG.utilitiesPriority) {
      const u = utilRank[a.utilities] - utilRank[b.utilities];
      if (u) return u;
    }
    if (CONFIG.renovatedPriority) {
      const r = renoRank[a.renovation] - renoRank[b.renovation];
      if (r) return r;
    }
    const ap = a.rooms === CONFIG.preferredRooms ? 0 : 1;
    const bp = b.rooms === CONFIG.preferredRooms ? 0 : 1;
    if (ap !== bp) return ap - bp;
    return (b.date ? Date.parse(b.date) : 0) - (a.date ? Date.parse(a.date) : 0);
  });
}

// --- seen tracking ----------------------------------------------------------

function loadSeen() {
  try {
    return JSON.parse(fs.readFileSync(SEEN_FILE, "utf8"));
  } catch {
    return {};
  }
}
function saveSeen(seen, ids) {
  const now = new Date().toISOString();
  const live = new Set(ids);
  for (const id of ids) if (!seen[id]) seen[id] = now;
  // Forget only ads that are gone. Pruning by age alone made any flat listed
  // for more than 90 days drop out of memory and come back as "new".
  const cutoff = Date.now() - 90 * 24 * 3600 * 1000;
  for (const [id, ts] of Object.entries(seen))
    if (!live.has(id) && Date.parse(ts) < cutoff) delete seen[id];
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(SEEN_FILE, JSON.stringify(seen));
}

// --- collection -------------------------------------------------------------

// One source failing must not take the whole run with it. That matters most
// when this runs unattended in the cloud: a site that blocks datacenter IPs, or
// simply changes its markup, should cost its own listings and nothing else.
async function collectOne(name, mod, cfg, all, tally, failed) {
  log("\n  " + name);
  try {
    const r = await mod.collect(cfg, { log });
    tally.push([name, r.length]);
    all.push(...r);
  } catch (e) {
    failed.push(name);
    tally.push([name, 0]);
    log("    FAILED: " + (e && e.message ? e.message : e) + " — carrying on without it");
  }
}

async function collectAll() {
  const all = [];
  const tally = [];
  const failed = [];

  const sources = [
    ["ss.lv", sslv, CONFIG.sslv],
    ["city24", city24, CONFIG.city24],
    ["pp.lv", pplv, CONFIG.pplv],
    ["varianti.lv", varianti, CONFIG.varianti],
    ["latio.lv", latio, CONFIG.latio],
    ["arcoreal.lv", arcoreal, CONFIG.arcoreal],
    ["reklama.lv", reklama, CONFIG.reklama],
  ];
  for (const [name, mod, cfg] of sources)
    if (cfg && cfg.enabled) await collectOne(name, mod, cfg, all, tally, failed);

  log("\n  collected: " + tally.map(([s, n]) => `${s} ${n}`).join(" · ") + ` = ${all.length}`);
  if (failed.length) log("  sources that failed this run: " + failed.join(", "));
  return { all, tally, failed };
}


// ---------------------------------------------------------------------------

(async () => {
  log("Rīga centre rental finder");

  // Verdicts first: loadUserState() also hoovers up any user-state*.json the
  // report has exported since the last run, so a fresh export in Downloads is
  // picked up automatically rather than quietly ignored.
  log("\n  reading your saved picks…");
  const userState = loadUserState(ROOT, { log });
  const before = countVerdicts(userState.pile);
  log(
    `  ${Object.keys(userState.pile).length} verdicts on file ` +
      `(${before.like} liked · ${before.maybe} maybe · ${before.discard} discarded), ` +
      `${userState.visited.length} visited`
  );

  let list;
  let failedSources = [];
  let sourcesLine = "ss.lv · city24.lv · pp.lv · varianti.lv · latio.lv · arcoreal.lv · reklama.lv";

  if (REPORT_ONLY) {
    log("\n  --report: rebuilding from state/last-run.json, no network");
    list = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  } else {
    const collected = await collectAll();
    list = collected.all;
    failedSources = collected.failed || [];
    sourcesLine = collected.tally.map(([s]) => s).join(" · ");

    const beforePre = list.length;
    list = list.filter(preFilter);
    log(`  ${list.length} pass the basic filters (dropped ${beforePre - list.length})`);

    if (!FAST && CONFIG.deepCheckUtilities) {
      const targets = list.filter((l) => l.source === "ss.lv");
      if (targets.length) {
        log(`\n  reading ${targets.length} ss.lv ads for dates, utilities and full galleries…`);
        await sslv.enrichAll(targets, {
          concurrency: CONFIG.concurrency || 4,
          delayMs: CONFIG.requestDelayMs || 500,
          log,
        });
      }
      const rek = list.filter((l) => l.source === "reklama.lv");
      if (rek.length) {
        log(`\n  reading ${rek.length} reklama.lv ads for districts, text and galleries…`);
        await reklama.enrichAll(rek, { concurrency: 3, delayMs: CONFIG.requestDelayMs || 500, log });
      }
      const arc = list.filter((l) => l.source === "arcoreal.lv");
      if (arc.length) {
        log(`\n  reading ${arc.length} arcoreal.lv ads for their full photo galleries…`);
        await arcoreal.enrichAll(arc, { concurrency: 3, delayMs: CONFIG.requestDelayMs || 500, log });
      }
      const lat = list.filter((l) => l.source === "latio.lv");
      if (lat.length) {
        log(`\n  reading ${lat.length} latio.lv ads for the agent's contact…`);
        await latio.enrichAll(lat, { concurrency: 3, delayMs: CONFIG.requestDelayMs || 500, log });
      }
    } else {
      log("\n  --fast: skipping the deep reads (no dates, shallow galleries)");
    }

    const beforeFinal = list.length;
    list = list.filter(finalFilter);
    log(`  ${list.length} pass the full filters (dropped ${beforeFinal - list.length})`);

    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(list));
  }

  // A room (or a bed) in a shared flat is not a flat. The sources flag what
  // the full ad text gives away; the title and description are checked here
  // too, which also covers the sources without a per-ad read — and a --report
  // rebuild of an older cache.
  if (CONFIG.excludeRoomRentals !== false) {
    const why = (l) => (l.roomRental ? "full ad text" : roomRentalHit((l.title || "") + " " + (l.description || "")));
    const rooms = list.filter(why);
    if (rooms.length) {
      list = list.filter((l) => !why(l));
      log(`  left out ${rooms.length} room-in-a-shared-flat ad${rooms.length === 1 ? "" : "s"} (excludeRoomRentals)`);
      for (const l of rooms.slice(0, 8)) log(`    ${l.id} · ${l.price}€ · "${why(l)}"`);
    }
  }

  // same ad crawled twice in one run
  const byId = new Map();
  for (const l of list) if (!byId.has(l.id)) byId.set(l.id, l);
  list = [...byId.values()];

  // the same physical flat posted on several sites, or re-posted on one
  const beforeDedupe = list.length;
  const dedupeReport = dedupe(list, CONFIG.dedupe || {});
  list = dedupeReport.listings;
  const merged = beforeDedupe - list.length;
  log(
    `\n  collapsed ${merged} duplicate post${merged === 1 ? "" : "s"} ` +
      `into ${dedupeReport.clusters} flat${dedupeReport.clusters === 1 ? "" : "s"}`
  );
  for (const m of dedupeReport.examples.slice(0, 6)) log("    " + m);

  // Coordinates for the map: city24 brings its own; the rest are geocoded via
  // Nominatim behind a persistent cache. --report stays offline (cache only).
  if (!CONFIG.geocode || CONFIG.geocode.enabled !== false) {
    log("");
    await geocodeAll(list, ROOT, CONFIG.geocode || {}, { log, network: !REPORT_ONLY });
  }

  // Big supermarkets (Lidl, Rimi, Maxima), tram and bus stops (OpenStreetMap,
  // refreshed weekly): the map layer, and the nearest of each for every flat.
  let pois = null;
  if (!CONFIG.pois || CONFIG.pois.enabled !== false) {
    pois = await loadPois(ROOT, CONFIG.pois || {}, { log, network: !REPORT_ONLY });
    const withNear = attachNearest(list, pois);
    if (pois) log(`  nearest store & stops worked out for ${withNear} flats`);
  }

  // What heating and electricity will cost on top of the rent: heating from
  // Rīga's open data on every district-heated building (measured kWh/m²) at
  // Rīgas siltums' tariff, electricity as an estimate. See lib/energy.js.
  let energyMeta = null;
  if (!CONFIG.energy || CONFIG.energy.enabled !== false) {
    const ec = CONFIG.energy || {}, net = { log, network: !REPORT_ONLY };
    // best first: the building's measured use (city data), last winter's meters
    // (Rīgas siltums), its energy certificate, then typical for its age and walls
    // (cadastre). See lib/energy.js.
    const energy = await loadEnergy(ROOT, ec, net);
    const certs = ec.certificates === false ? null : await loadCerts(ROOT, ec, net);
    const rs = ec.meters === false ? null : await loadRsWinter(ROOT, ec, net);
    const buildings = ec.cadastre === false ? null : await loadBuildings(ROOT, ec, net);
    const st = attachEnergy(list, { energy, certs, rs, buildings }, ec);
    log(`  heating cost for ${st.matched + st.gas + st.electric} of ${list.length} flats: ${st.city} measured · ${st.meter} last winter's meters · ` +
      `${st.cert} certificate · ${st.typical} typical for the building · ${st.gas + st.electric} own gas/electric · ${st.stove} stove · ${st.none} unknown`);
    if (energy) energyMeta = {
      heatEurMwh: energy.tariff.eurMwh,
      heatVat: (CONFIG.energy && CONFIG.energy.heatVat != null) ? CONFIG.energy.heatVat : 0.12,
      elecEurKwh: (CONFIG.energy && CONFIG.energy.electricityEurKwh) || 0.2415,
      gasEurKwh: (CONFIG.energy && CONFIG.energy.gasEurKwh) || 0.081,
      dataModified: energy.modified ? String(energy.modified).slice(0, 10) : null,
    };
  }

  // Carry each verdict onto every id in its cluster, so collapsing posts can
  // never orphan a decision the user made about one of them.
  const healed = spreadVerdicts(list, userState);
  if (healed) log(`  carried ${healed} verdict${healed === 1 ? "" : "s"} across merged posts`);

  const seen = loadSeen();
  const nowIso = new Date().toISOString();
  for (const l of list) {
    const firsts = (l.ids || [l.id]).map((id) => seen[id]).filter(Boolean).sort();
    l.isNew = !firsts.length;
    // when this flat first turned up on ANY site — the one date every source has
    l.firstSeen = firsts[0] || nowIso;
  }
  const nnew = list.filter((l) => l.isNew).length;

  sortListings(list);

  const photos = list.reduce((s, l) => s + (l.photoRefs || []).length, 0);
  const withPhotos = list.filter((l) => (l.photoRefs || []).length).length;

  const meta = {
    energy: energyMeta,
    // the cloud runner is on UTC; the reader is in Rīga
    generated: new Date().toLocaleString("en-GB", {
      timeZone: "Europe/Riga", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
    }),
    total: list.length,
    nnew,
    merged,
    photos,
    preferredRooms: CONFIG.preferredRooms,
    sources: sourcesLine,
    theme: process.env.RR_THEME || CONFIG.theme || "kvartals",
    // public web-app config (not a secret); only passed on once it is filled in
    firebase: CONFIG.firebase && CONFIG.firebase.apiKey
      ? {
          apiKey: CONFIG.firebase.apiKey,
          authDomain: CONFIG.firebase.authDomain,
          projectId: CONFIG.firebase.projectId,
          appId: CONFIG.firebase.appId,
          // Google sign-in on the page itself (see README, "Sign in on phones")
          googleClientId: CONFIG.firebase.googleClientId || null,
        }
      : null,
  };

  if (!list.length) {
    log("\n  ABORT: the crawl produced no listings at all — refusing to " +
        "overwrite the existing report with an empty one. Nothing was changed.");
    process.exit(2);
  }

  const csvPath = writeCSV(ROOT, list);
  const htmlPath = writeHTML(ROOT, list, meta, userState, pois);
  // --report only re-renders what the last crawl already found, so recording
  // these ids as seen would wipe the "new" markers the real run just produced.
  if (!REPORT_ONLY) saveSeen(seen, list.flatMap((l) => l.ids || [l.id]));
  saveUserState(ROOT, userState);

  const after = countVerdicts(userState.pile);
  log(
    `\n  ${list.length} flats · ${nnew} new · ${photos.toLocaleString("en-GB")} photos ` +
      `(${withPhotos}/${list.length} have any)`
  );
  log(
    `  verdicts kept: ${after.like} liked · ${after.maybe} maybe · ${after.discard} discarded`
  );
  if (failedSources.length)
    log(`\n  WARNING: ${failedSources.join(", ")} returned nothing this run — ` +
        "their listings are missing from this report.");
  log(`\n  report: ${htmlPath}`);
  log(`  csv:    ${csvPath}`);
  log(`  done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
})().catch((e) => {
  console.error("\nERROR:", e && e.stack ? e.stack : e);
  process.exit(1);
});
