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
const CACHE_VERSION = 2; // v2: + cadastre number and floor area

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
  "laukums", "lauk", "krastmala", "krastm", "dambis", "d", "aleja", "linija", "l", "soseja", "sos", "sk", "skersiela",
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
  // numbered streets ("Čiekurkalna 4. šķērslīnija", "Dārziņu 4. līnija"): the
  // number alone would match every 4th line in the city, so keep the name with it
  const last = words[words.length - 1];
  const street = /^\d+$/.test(last) && words.length > 1 ? words[words.length - 2] + " " + last : last;
  return { street, no: m[2], k: m[3] || null, full: words.join(" ") };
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
      d.cadastrename || "",                      // building cadastre number: joins the cadastre
      Math.round(parseFloat(d.lietd_platiba) || 0), // useful floor area, m²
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
const RE_OWN_HEAT = /(g[aā]zes\s+(apkur|katl)|autonom[^\s,.;]*\s+(apkur|g[aā]z)|individu[aā]l[^\s,.;]*\s+g[aā]z|elektrisk[^\s,.;]*\s+apkur|kr[aā]sns\s+apkur|malkas\s+apkur|gas\s+heating|own\s+(gas\s+)?boiler|electric\s+heating|газов[^\s,.;]*\s+(отоплен|котел|котёл)|автономн[^\s,.;]*\s+отоплен|электр[^\s,.;]*\s+отоплен)/i;
const RE_CENTRAL = /(centr[aā]l[^\s,.;]*\s+apkur|centralized\s+heating|central\s+heating|центральн[^\s,.;]*\s+отоплен)/i;

const isOwnHeating = (text) => RE_OWN_HEAT.test(text || "") && !RE_CENTRAL.test(text || "");
// "individuāla apkure" is ambiguous: an own boiler, or (in a district-heated
// building) the flat's own heat meter — "individuāla apkures sistēmas
// uzskaite". It only counts where nothing says the building is on city heat.
const RE_OWN_WEAK = /individu[aā]l[^\s,.;]*\s+apkur(?![^\s,.;]*\s+(?:sist[eē]m[^\s,.;]*\s+)?(?:uzskait|skait[iī]t))/i;

// typical household use, scaled to the flat around the national average
function electricityKwhMonth(l) {
  const r = l.rooms || (l.area ? Math.max(1, Math.round(l.area / 25)) : 2);
  return r <= 1 ? 130 : r === 2 ? 165 : r === 3 ? 200 : 230;
}

// --- per flat: every source, best first ---------------------------------------
//
//   city     the building's measured heat use, 3–5 year average (Rīga open data)
//   meter    last winter's metered heat for the building (Rīgas siltums monthly
//            tables) ÷ its floor area (cadastre) — includes hot water
//   cert     the building's energy certificate (BIS register), measured or calculated
//   typical  no data for the building itself: the median of measured buildings of
//            the same age and wall type (learnt from city data × cadastre)
//   gas / electric / stove   the flat or building heats itself (the ad says so,
//            or the cadastre records local heating): typical heat demand at the
//            household gas / electricity price
//
// Every flat also gets "meterW" (last winter's meters) when the building has
// them, so a measured average and an actual winter can be shown side by side.

const ERA = (y) => !y ? null : y < 1918 ? "pre-1918" : y < 1946 ? "1918–45" : y < 1961 ? "1946–60" :
  y < 1976 ? "1961–75" : y < 1991 ? "1976–90" : y < 2006 ? "1991–2005" : "2006+";
const WALL_TXT = { brick: "brick", panel: "panel", block: "block", wood: "wooden", concrete: "concrete" };

function median(a) { a = a.slice().sort((x, y) => x - y); return a.length ? a[a.length >> 1] : null; }

// typical heat use by age × walls, learnt from the measured buildings
function typicalModel(energy, buildings) {
  if (!energy || !buildings) return null;
  const byNr = new Map(buildings.b.map((b) => [b[1], b]));
  const g = {}, era = {}, wall = {}, all = [];
  for (const m of energy.b) {
    const b = byNr.get(m[9]); if (!b) continue;
    all.push(m[3]);
    if (b[7]) (wall[b[7]] = wall[b[7]] || []).push(m[3]);
    const e = ERA(b[2]); if (!e) continue;
    (g[e + "|" + b[7]] = g[e + "|" + b[7]] || []).push(m[3]);
    (era[e] = era[e] || []).push(m[3]);
  }
  const fin = (o) => { const r = {}; for (const k in o) if (o[k].length >= 12) r[k] = [Math.round(median(o[k])), o[k].length]; return r; };
  return { g: fin(g), era: fin(era), wall: fin(wall), all: [Math.round(median(all) || 120), all.length] };
}
function typicalFor(model, year, wall) {
  const e = ERA(year);
  if (model && e && model.g[e + "|" + wall]) return { kwh: model.g[e + "|" + wall][0], n: model.g[e + "|" + wall][1], grp: e + (WALL_TXT[wall] ? " " + WALL_TXT[wall] : "") };
  if (model && e && model.era[e]) return { kwh: model.era[e][0], n: model.era[e][1], grp: e };
  if (model && wall && model.wall[wall] && WALL_TXT[wall]) return { kwh: model.wall[wall][0], n: model.wall[wall][1], grp: WALL_TXT[wall] };
  return { kwh: model ? model.all[0] : 120, n: model ? model.all[1] : 0, grp: null };
}

function indexBy(list, addrOf) {
  const m = new Map();
  for (const x of list || []) {
    const a = parseAddress(addrOf(x)); if (!a) continue;
    for (const k of [keyOf(a), a.no.includes("/") ? a.street + "|" + a.no.split("/")[0] : null]) {
      if (!k) continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(x);
    }
  }
  return m;
}
// "Mazā Nometņu iela" is not "Nometņu iela": a Little / Great / Old / New
// street only matches an ad that names it so
const PREFIX = /^(maza|liela|veca|jauna|mazais|lielais|vecais|jaunais)\s/;
function candidates(m, a, addrOf) {
  let c = m.get(keyOf(a)) || [];
  const mine = (a.full || "").match(PREFIX);
  c = c.filter((x) => {
    const p = ((parseAddress(addrOf(x)) || {}).full || "").match(PREFIX);
    return (p ? p[1] : null) === (mine ? mine[1] : null);
  });
  if (a.k) { const w = c.filter((x) => (parseAddress(addrOf(x)) || {}).k === a.k); if (w.length) c = w; }
  return c;
}

function ownKind(text) {
  if (/elektrisk[^\s,.;]*\s+apkur|electric\s+heating|электр[^\s,.;]*\s+отоплен/i.test(text)) return "electric";
  if (/kr[aā]sn[^\s,.;]*\s+apkur|malkas|печн[^\s,.;]*\s+отоплен|stove|fireplace\s+heating/i.test(text)) return "stove";
  return "gas";
}

function attachEnergy(listings, src, cfg = {}) {
  // older callers pass the city data alone
  if (src && src.b && src.tariff) src = { energy: src };
  src = src || {};
  const energy = src.energy || null, certs = src.certs || null, rs = src.rs || null, buildings = src.buildings || null;
  const vat = cfg.heatVat != null ? cfg.heatVat : 0.12;
  const elPrice = cfg.electricityEurKwh || 0.2415;
  const gasPrice = cfg.gasEurKwh || 0.081;
  const boiler = cfg.gasBoilerEfficiency || 0.9;
  const heatPrice = ((energy && energy.tariff ? energy.tariff.eurMwh : cfg.heatTariffEurMwh || 96.33) / 1000) * (1 + vat);

  const meas = indexBy(energy && energy.b, (b) => b[0]);
  const bld = indexBy(buildings && buildings.b, (b) => b[0]);
  const crt = indexBy(certs && certs.c, (c) => c[0]);
  const rsList = rs ? Object.keys(rs.a).map((k) => [k, rs.a[k]]) : [];
  const met = indexBy(rsList, (r) => r[0]);
  const model = typicalModel(energy, buildings);
  const stats = { city: 0, meter: 0, cert: 0, typical: 0, gas: 0, electric: 0, stove: 0, none: 0, meterToo: 0 };

  for (const l of listings) {
    const text = `${l.title || ""} ${l.description || ""}`;
    const at = l.latitude != null && l.longitude != null ? [l.latitude, l.longitude] : null;
    const e = { elec: Math.round(electricityKwhMonth(l) * elPrice) };
    const a = parseAddress(l.houseNo && !/\d/.test(l.street || "") ? `${l.street} ${l.houseNo}` : l.street);

    let m = null, b = null, c = null, r = null;
    if (a) {
      let cm = candidates(meas, a, (x) => x[0]);
      if (cm.length && at) {
        // a same-named street elsewhere is not this building; a street-level
        // position can be kilometres off along a long street
        const far = l.geoPrec === "house" ? 1500 : 8000;
        cm = cm.map((x) => [x, metres(at, [x[1], x[2]])]).filter(([, d]) => d < far).sort((x, y) => x[1] - y[1]).map(([x]) => x);
      }
      m = cm[0] || null;
      // with the measured building known, take the cadastre record with its number
      const cb = candidates(bld, a, (x) => x[0]);
      b = (m && cb.find((x) => x[1] === m[9])) || cb[0] || null;
      c = candidates(crt, a, (x) => x[0])[0] || null;
      r = candidates(met, a, (x) => x[0])[0] || null;
    }

    // building facts for the details, from whichever source has them
    if (b) { if (b[2]) e.built = b[2]; if (b[3]) e.floors = b[3]; if (b[7]) e.wall = b[7]; if (b[8]) e.heatType = b[8]; }
    if (m) { e.bld = m[0]; if (m[7]) e.built = m[7]; if (m[8]) e.reno = m[8]; }
    else if (b) e.bld = b[0];
    else if (c) e.bld = c[0];

    // last winter's meters: MWh a month ÷ the building's floor area
    const area = (m && m[10]) || (b && (b[5] || b[4])) || 0;
    if (r && area > 50 && l.area) {
      const kwhM2 = (r[1].reduce((s, x) => s + x, 0) / r[1].length) * 1000 / area;
      // a winter month of an F-class building with hot water is ≈ 40 kWh/m²; far
      // above that the meter also feeds shops or a neighbour, so it is not used
      if (kwhM2 > 4 && kwhM2 < 45) e.meterW = Math.round(kwhM2 * l.area * heatPrice);
    }

    const districtKnown = !!(m || r || (b && b[8] === "district"));
    const adOwn = l.ownHeat || isOwnHeating(text) || (!districtKnown && RE_OWN_WEAK.test(text));
    const own = adOwn || (!m && !r && b && b[8] === "own");
    const setYear = (kwh, price) => {
      if (!l.area) return;
      const y = kwh * l.area * price;
      e.heatYear = Math.round(y / 10) * 10;
      e.heatWinter = Math.round(y * WINTER_MONTH_SHARE);
    };

    if (own) {
      e.own = true;
      e.ownBy = adOwn ? "ad" : "cadastre";
      const kind = adOwn ? ownKind(text) : "gas";
      e.src = kind;
      const t = c ? { kwh: c[1], n: 0, grp: null } : typicalFor(model, b && b[2], b && b[7]);
      e.kwh = Math.round(t.kwh);
      if (t.grp) { e.grp = t.grp; e.n = t.n; }
      if (c) { e.cls = c[2]; e.certY = c[3]; e.certK = c[4]; }
      if (kind === "gas") setYear(t.kwh, gasPrice / boiler);
      else if (kind === "electric") setYear(t.kwh, elPrice);
    } else if (m) {
      e.src = "city"; e.cls = m[5]; e.kwh = Math.round(m[3]);
      if (m[6] != null) e.cmp = m[6];
      setYear(m[3], heatPrice);
    } else if (e.meterW != null) {
      e.src = "meter";
      e.heatWinter = e.meterW;
      if (c) { e.cls = c[2]; e.certY = c[3]; e.certK = c[4]; }
    } else if (c && c[4] !== "p") {
      e.src = "cert"; e.cls = c[2]; e.kwh = Math.round(c[1]); e.certY = c[3]; e.certK = c[4];
      setYear(c[1], heatPrice);
    } else if (b) {
      const t = typicalFor(model, b[2], b[7]);
      e.src = "typical"; e.kwh = t.kwh; e.n = t.n; e.grp = t.grp;
      setYear(t.kwh, heatPrice);
    } else if (c) {
      e.src = "cert"; e.cls = c[2]; e.kwh = Math.round(c[1]); e.certY = c[3]; e.certK = c[4];
      setYear(c[1], heatPrice);
    }
    if (e.src && e.src !== "meter" && e.meterW != null) stats.meterToo++;
    stats[e.src || "none"]++;
    l.energy = e;
  }
  stats.matched = stats.city + stats.meter + stats.cert + stats.typical;
  stats.own = stats.gas + stats.electric + stats.stove;
  return stats;
}

module.exports = { loadEnergy, attachEnergy, isOwnHeating, parseAddress, parseKml, parseTariff, typicalModel, typicalFor, WINTER_MONTH_SHARE };
