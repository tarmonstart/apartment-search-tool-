"use strict";
// ---------------------------------------------------------------------------
// What a flat will cost to heat and to light, on top of the rent.
//
// Heating — measured, per building. Rīga's open dataset "Rīgas daudzdzīvokļu
// māju apkures energoefektivitātes rādītāji" (data.gov.lv, CC BY 4.0, from the
// Rīga Energy Agency with AS "Rīgas siltums" metering) lists every
// multi-apartment building on the city's district heating: its address, its
// average heat use for space heating over 3–5 years in kWh per m² a year, the
// last 12 months, how that compares with similar buildings, and an energy
// class A–F. A flat's heating ≈ that kWh/m² × the flat's m² × Rīgas siltums'
// tariff (+12% VAT on heat for households). The tariff is read from rs.lv each
// run, with config as the fallback.
//
// Buildings heated otherwise (own gas boiler, electric) are not in the dataset;
// the ad text usually says so, and then there is no heating estimate.
// Hot water is billed separately and is not included.
//
// Electricity — estimated. There is no per-flat data, so it is the national
// average household use (CSP 2025: 178 kWh a month) scaled to the flat's size,
// at the average all-in household price (Eurostat 2026-S1 for Latvia:
// €0.2415/kWh incl. network fees and VAT).
// ---------------------------------------------------------------------------
const fs = require("fs");
const path = require("path");
const { getText } = require("./http");

const DATASET = "df5908be-3995-4a34-99a7-34e8d454b71b";
const CKAN = "https://data.gov.lv/dati/api/3/action/package_show?id=" + DATASET;
const TARIFF_PAGE = "https://www.rs.lv/saturs/rigas-siltums-siltumenergijas-tarifs";
const CACHE_VERSION = 1;

// Share of a year's space heating that falls in one winter month (average of
// Dec–Feb), from Rīga's heating-degree days: Oct 8 · Nov 13 · Dec 17 · Jan 19 ·
// Feb 17 · Mar 15 · Apr 9 · May 2 (%).
const WINTER_MONTH_SHARE = 0.177;

// --- addresses --------------------------------------------------------------

const fold = (s) => String(s || "").toLowerCase()
  .replace(/[āàá]/g, "a").replace(/č/g, "c").replace(/[ēéè]/g, "e").replace(/ģ/g, "g").replace(/[īí]/g, "i")
  .replace(/ķ/g, "k").replace(/ļ/g, "l").replace(/ņ/g, "n").replace(/[ōó]/g, "o").replace(/ŗ/g, "r")
  .replace(/š/g, "s").replace(/[ūú]/g, "u").replace(/ž/g, "z");

const STREET_TYPES = new Set(["iela", "ielа", "gatve", "g", "prospekts", "pr", "prosp", "bulvaris", "bulv", "b",
  "laukums", "lauk", "krastmala", "krastm", "dambis", "aleja", "linija", "l", "soseja", "sos", "sk", "skersiela",
  "skerslinija", "parks", "ceļš", "cels", "maja"]);

// "Anniņmuižas bulvāris 38 k-1" → { street: "anninmuizas", no: "38", k: "1" }
// "Brīvības 201 k-3" → { street: "brivibas", no: "201", k: "3" }
// "Jūrmalas g. 82", "Pulkv. Brieža 10", "Krasta r-ns Rītupes 23", "Krasta 7/9"
function parseAddress(s) {
  const t = fold(s).replace(/,.*$/, "").replace(/\s+/g, " ").trim();
  const m = /^(.*?)\s(\d+[a-z]?(?:\/\d+[a-z]?)?)(?:\s*(?:k|korp)[-.\s]*(\d+))?\s*$/.exec(t);
  if (!m) return null;
  const words = m[1].replace(/[.,]/g, " ").split(/\s+/).filter((w) => w && !STREET_TYPES.has(w));
  if (!words.length) return null;
  return { street: words[words.length - 1], no: m[2], k: m[3] || null };
}
const keyOf = (a) => a.street + "|" + a.no;

// --- the building dataset ----------------------------------------------------

function parseKml(kml) {
  const out = [];
  const placemarks = kml.split("<Placemark").slice(1);
  for (const p of placemarks) {
    const d = {};
    for (const m of p.matchAll(/<SimpleData name="([^"]+)">([^<]*)<\/SimpleData>/g)) d[m[1]] = m[2].trim();
    const coords = /<coordinates>([^<]+)<\/coordinates>/.exec(p);
    if (!d.adrese || !coords) continue;
    let sx = 0, sy = 0, n = 0;
    for (const pair of coords[1].trim().split(/\s+/)) {
      const [x, y] = pair.split(",").map(Number);
      if (Number.isFinite(x) && Number.isFinite(y)) { sx += x; sy += y; n++; }
    }
    const kwh = parseFloat(d.vid_ip_apkurei);
    if (!n || !(kwh > 0)) continue;
    const r1 = (v) => Math.round(v * 10) / 10;
    out.push([
      d.adrese,
      Math.round((sy / n) * 1e5) / 1e5, Math.round((sx / n) * 1e5) / 1e5,
      r1(kwh),                                   // average kWh/m² a year, 3–5 years
      r1(parseFloat(d.ip_paterins_apkurei) || 0), // last 12 months
      d.enef_klase || "",
      d.ipatn_siltumenergija !== undefined && d.ipatn_siltumenergija !== "" ? parseInt(d.ipatn_siltumenergija, 10) : null, // % vs similar buildings
      parseInt(d.ekspl_gads, 10) || null,
      d.renovacija || "",
    ]);
  }
  return out;
}

// "No 2026. gada 1. oktobra … tarifs ir 80,96 EUR/MWh bez PVN" plus the table of
// an announced change: "Spēkā esošais tarifs no 01.10.2026. Noteiktais tarifs
// EUR/MWh (bez PVN) no 01.12.2026. … Siltumenerģijas gala tarifs 80,96 96,33"
function parseTariff(html, now = new Date()) {
  const t = String(html).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  const num = (s) => parseFloat(String(s).replace(",", "."));
  let cur = null, next = null, from = null;
  const a = /tarifs ir (\d+[.,]\d+) EUR\/MWh bez PVN/i.exec(t);
  if (a) cur = num(a[1]);
  const b = /no (\d{2})\.(\d{2})\.(\d{4})\.?[^]{0,900}?gala tarifs (\d+[.,]\d+) (\d+[.,]\d+)/i.exec(
    t.slice(Math.max(0, t.search(/Noteiktais tarifs/i) - 10)));
  if (b) { from = new Date(`${b[3]}-${b[2]}-${b[1]}T00:00:00Z`); cur = cur || num(b[4]); next = num(b[5]); }
  if (!cur) return null;
  const inForce = next && from && now >= from ? next : cur;
  // a heating estimate is about the coming winter: use an announced tariff
  // as soon as it is known
  const use = next || cur;
  return { eurMwh: use, inForce, announced: next || null, from: from ? from.toISOString().slice(0, 10) : null };
}

async function loadEnergy(root, cfg = {}, { log = () => {}, network = true } = {}) {
  const file = path.join(root, "state", "energy.json");
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (cache && cache.v !== CACHE_VERSION) cache = null;
  const maxAge = (cfg.maxAgeDays != null ? cfg.maxAgeDays : 14) * 864e5;
  const fresh = cache && Date.now() - Date.parse(cache.fetchedAt || 0) < maxAge;
  const say = (c, how) => log(`  heating data: ${c.b.length} buildings (${how}) · heat €${c.tariff.eurMwh}/MWh + VAT`);
  if (fresh || !network) { if (cache) say(cache, "cached " + String(cache.fetchedAt).slice(0, 10)); return cache; }

  try {
    const pkg = JSON.parse(await getText(CKAN, { timeout: 40000 }));
    const res = ((pkg.result || {}).resources || []).find((r) => /kml/i.test(r.format || "") || /\.kml$/i.test(r.url || ""));
    if (!res) throw new Error("no KML resource in the dataset");
    const kml = await getText(res.url, { timeout: 180000 });
    const b = parseKml(kml);
    if (b.length < 1000) throw new Error(`only ${b.length} buildings parsed`);
    let tariff = null;
    try { tariff = parseTariff(await getText(TARIFF_PAGE, { timeout: 30000 })); } catch (e) { log(`  heating data: tariff page failed (${e.message})`); }
    if (!tariff) tariff = (cache && cache.tariff) || { eurMwh: cfg.heatTariffEurMwh || 96.33, inForce: null, announced: null, from: null, fallback: true };
    const out = { v: CACHE_VERSION, fetchedAt: new Date().toISOString(), modified: (pkg.result || {}).metadata_modified || null, tariff, b };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(out));
    say(out, "fetched from data.gov.lv");
    return out;
  } catch (e) {
    log(`  heating data: fetch failed (${e.message}) — ${cache ? "keeping the cached set" : "no heating estimates this run"}`);
    return cache;
  }
}

// --- per flat ----------------------------------------------------------------

function metres(a, b) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (b[0] - a[0]) * toR, dLon = (b[1] - a[1]) * toR;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// own gas boiler, electric heating, a fireplace… — the flat is not on district heating
const RE_OWN_HEAT = /(g[aā]zes\s+(apkur|katl)|autonom\w*\s+(apkur|g[aā]z)|individu[aā]l\w*\s+(apkur|g[aā]z)|elektrisk\w*\s+apkur|kr[aā]sns\s+apkur|malkas\s+apkur|gas\s+heating|own\s+(gas\s+)?boiler|electric\s+heating|газов\w*\s+(отоплен|котел|котёл)|автономн\w*\s+отоплен|электр\w*\s+отоплен)/i;
const RE_CENTRAL = /(centr[aā]l\w*\s+apkur|centralized\s+heating|central\s+heating|центральн\w*\s+отоплен)/i;

const isOwnHeating = (text) => RE_OWN_HEAT.test(text || "") && !RE_CENTRAL.test(text || "");

// typical household use, scaled to the flat around the national average
function electricityKwhMonth(l) {
  const r = l.rooms || (l.area ? Math.max(1, Math.round(l.area / 25)) : 2);
  return r <= 1 ? 130 : r === 2 ? 165 : r === 3 ? 200 : 230;
}

function attachEnergy(listings, data, cfg = {}) {
  const vat = cfg.heatVat != null ? cfg.heatVat : 0.12;
  const elPrice = cfg.electricityEurKwh || 0.2415;
  const byKey = new Map();
  const pts = [];
  if (data) {
    for (const b of data.b) {
      const a = parseAddress(b[0]);
      pts.push(b);
      if (!a) continue;
      for (const k of [keyOf(a), a.no.includes("/") ? a.street + "|" + a.no.split("/")[0] : null]) {
        if (!k) continue;
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(b);
      }
    }
  }
  const eurPerKwh = data ? (data.tariff.eurMwh / 1000) * (1 + vat) : null;
  const stats = { matched: 0, address: 0, nearby: 0, own: 0, none: 0 };

  for (const l of listings) {
    const text = `${l.title || ""} ${l.description || ""}`;
    const at = l.latitude != null && l.longitude != null ? [l.latitude, l.longitude] : null;
    const e = { elec: Math.round(electricityKwhMonth(l) * elPrice) };
    let b = null, how = null;

    const own = l.ownHeat || isOwnHeating(text);
    if (own) { e.own = true; stats.own++; }
    else if (data) {
      // 1) the address: street + house number (corpus if given), nearest if several
      const a = parseAddress(l.houseNo && !/\d/.test(l.street || "") ? `${l.street} ${l.houseNo}` : l.street);
      if (a) {
        let cands = byKey.get(keyOf(a)) || [];
        if (a.k) {
          const withK = cands.filter((c) => (parseAddress(c[0]) || {}).k === a.k);
          if (withK.length) cands = withK;
        }
        if (cands.length && at) {
          // a same-named street elsewhere in the city is not this building; a
          // street-level position can be kilometres off along a long street
          const far = l.geoPrec === "house" ? 1500 : 8000;
          cands = cands.map((c) => [c, metres(at, [c[1], c[2]])]).filter(([, d]) => d < far).sort((x, y) => x[1] - y[1]).map(([c]) => c);
        }
        // several = corpuses of one address (k-1, k-2): alike, take the nearest or the first
        if (cands.length) { b = cands[0]; how = "address"; }
      }
      // 2) no house number in the ad, but a house-precise map position right on
      //    a building. (With a number that is not in the dataset, the nearest
      //    building would be the neighbour, so then there is no estimate.)
      if (!b && !a && at && l.geoPrec === "house") {
        let best = null, bd = 25;
        for (const c of pts) {
          if (Math.abs(c[1] - at[0]) > 0.001 || Math.abs(c[2] - at[1]) > 0.002) continue;
          const d = metres(at, [c[1], c[2]]);
          if (d < bd) { bd = d; best = c; }
        }
        if (best) { b = best; how = "nearby"; }
      }
    }

    if (b) {
      e.cls = b[5];
      e.kwh = Math.round(b[3]);
      if (b[6] != null) e.cmp = b[6];
      if (b[7]) e.built = b[7];
      if (b[8]) e.reno = b[8];
      e.bld = b[0];
      e.how = how;
      if (l.area) {
        const yearEur = b[3] * l.area * eurPerKwh;
        e.heatYear = Math.round(yearEur / 10) * 10;
        e.heatWinter = Math.round(yearEur * WINTER_MONTH_SHARE);
      }
      stats.matched++; stats[how]++;
    } else if (!own) stats.none++;
    l.energy = e;
  }
  return stats;
}

module.exports = { loadEnergy, attachEnergy, isOwnHeating, parseAddress, parseKml, parseTariff, WINTER_MONTH_SHARE };
