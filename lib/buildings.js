"use strict";
// ---------------------------------------------------------------------------
// Rīga's residential buildings from the State Land Service cadastre (VZD,
// "Kadastra informācijas sistēmas atvērtie teksta dati", data.gov.lv): for each
// multi-apartment building its address, year in use, floors, floor area, wall
// material, number of flats and — from the recorded engineering improvements —
// how it is heated ("Apkure. Centralizētā" = district heating, "Lokālā" /
// "Autonomā" = its own boiler) and whether hot water is central.
//
// The national files are large (≈240 MB + 40 MB zipped), so only Rīga's part is
// streamed out of them (`unzip -p`, which every Linux runner has) and boiled
// down to a few hundred kB in state/buildings.json, refreshed monthly.
// ---------------------------------------------------------------------------
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { getText } = require("./http");

const PACKAGE = "https://data.gov.lv/dati/api/3/action/package_show?id=kadastra-informacijas-sistemas-atvertie-dati";
const CACHE_VERSION = 1;
// building use kinds: 1121 two-flat house, 1122 three or more flats, 1130 residences for groups
const RESIDENTIAL = new Set(["1121", "1122", "1130"]);

const tag = (s, t) => { const m = new RegExp("<" + t + ">([^<]*)</" + t + ">").exec(s); return m ? m[1] : null; };

// stream one member of a zip (the Rīga part) and hand over complete records
function streamRecords(zipFile, member, endTag, onRecord) {
  return new Promise((resolve, reject) => {
    const p = spawn("unzip", ["-p", zipFile, member]);
    let buf = "", n = 0;
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (chunk) => {
      buf += chunk;
      let at;
      while ((at = buf.indexOf(endTag)) >= 0) {
        onRecord(buf.slice(0, at)); n++;
        buf = buf.slice(at + endTag.length);
      }
    });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 || n ? resolve(n) : reject(new Error("unzip exited " + code))));
  });
}

function wallOf(rec) {
  const m = /<ConstructionDataList>((?:(?!<\/ConstructionDataList>).)*?<BuildingElementName>Sienas[^<]*<\/BuildingElementName>(?:(?!<\/ConstructionDataList>).)*)<\/ConstructionDataList>/s.exec(rec);
  if (!m) return "";
  const mats = [...m[1].matchAll(/<MaterialKindName>([^<]*)<\/MaterialKindName>/g)].map((x) => x[1].toLowerCase());
  const s = mats.join(" ");
  if (/panel|paneļ/.test(s)) return "panel";
  if (/ķieģe|kieģe|mūr|akmen/.test(s)) return "brick";
  if (/bloku|blok|gāzbeton|keramzīt/.test(s)) return "block";
  if (/koks|koka|baļķ|guļbūv/.test(s)) return "wood";
  if (/monolīt|betons|dzelzsbeton/.test(s)) return "concrete";
  return mats.length ? "other" : "";
}
function heatOf(rec) {
  const imp = [...rec.matchAll(/<ImprovementTypeName>([^<]*)<\/ImprovementTypeName>/g)].map((x) => x[1]);
  const h = imp.filter((x) => /^Apkure/i.test(x)).join(" ").toLowerCase();
  const w = imp.filter((x) => /karstā ūden/i.test(x)).join(" ").toLowerCase();
  return {
    heat: /centraliz/.test(h) ? "district" : /lokāl|autonom|individu|gāz|krāsn|elektr/.test(h) ? "own" : "",
    hotw: /centraliz/.test(w) ? "central" : w ? "local" : "",
  };
}

async function parseRiga(buildingZip, addressZip, log) {
  const list = (z) => new Promise((res, rej) => {
    const p = spawn("unzip", ["-Z1", z]); let out = "";
    p.stdout.on("data", (d) => (out += d)); p.on("error", rej);
    p.on("close", () => res(out.split("\n").filter((x) => /^[A-Za-z]+\/0001000_[^/]+\/.+\.xml$/.test(x))));
  });
  const [bMember] = await list(buildingZip);
  const [aMember] = await list(addressZip);
  if (!bMember || !aMember) throw new Error("no Rīga part (0001000) in the cadastre files");

  const byNr = new Map();
  await streamRecords(buildingZip, bMember, "</BuildingItemData>", (rec) => {
    // residential, or any building with flats in it (shops below, flats above)
    const use = tag(rec, "BuildingUseKindId");
    if (!RESIDENTIAL.has(use) && !(parseFloat(tag(rec, "FlatTotalArea") || "0") > 0)) return;
    const nr = tag(rec, "BuildingCadastreNr");
    if (!nr) return;
    const total = parseFloat(tag(rec, "TotalArea") || tag(rec, "BuildingArea") || "0");
    const flatArea = parseFloat(tag(rec, "FlatTotalArea") || "0");
    const h = heatOf(rec);
    byNr.set(nr, {
      y: parseInt(tag(rec, "BuildingExploitYear"), 10) || null,
      f: parseInt(tag(rec, "BuildingGroundFloors"), 10) || null,
      a: Math.round(total || 0),
      fa: Math.round(flatArea || 0),
      n: parseInt(tag(rec, "BuildingPregCount"), 10) || null,
      w: wallOf(rec),
      h: h.heat,
      hw: h.hotw,
    });
  });
  log(`  buildings: ${byNr.size} residential buildings in Rīga's cadastre`);

  const out = [];
  await streamRecords(addressZip, aMember, "</AddressItemData>", (rec) => {
    if (tag(rec, "ObjectType") !== "BUILDING") return;
    const nr = tag(rec, "ObjectCadastreNr");
    const b = nr && byNr.get(nr);
    if (!b) return;
    const street = tag(rec, "Street"), house = tag(rec, "House");
    if (!street || !house) return;
    out.push([street + " " + house, nr, b.y, b.f, b.a, b.fa, b.n, b.w, b.h, b.hw]);
  });
  return out;
}

async function download(url, file, timeout = 900000) {
  // getText is for text; the zips go to disk with curl (present on every runner)
  await new Promise((res, rej) => {
    const p = spawn("curl", ["-sS", "-L", "--fail", "--max-time", String(Math.round(timeout / 1000)), "-o", file, url], { stdio: "inherit" });
    p.on("error", rej); p.on("close", (c) => (c === 0 ? res() : rej(new Error("curl exited " + c))));
  });
}

async function loadBuildings(root, cfg = {}, { log = () => {}, network = true } = {}) {
  const file = path.join(root, "state", "buildings.json");
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (cache && cache.v !== CACHE_VERSION) cache = null;
  const maxAge = (cfg.maxAgeDays != null ? cfg.maxAgeDays : 30) * 864e5;
  if (cache && (Date.now() - Date.parse(cache.fetchedAt || 0) < maxAge || !network)) {
    log(`  buildings: ${cache.b.length} Rīga residential building addresses (cached ${String(cache.fetchedAt).slice(0, 10)})`);
    return cache;
  }
  if (!network) return cache;
  const tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "kadastrs-"));
  try {
    const pkg = JSON.parse(await getText(PACKAGE, { timeout: 40000 }));
    const res = (pkg.result || {}).resources || [];
    const find = (re) => (res.find((r) => re.test(r.url || "")) || {}).url;
    const bUrl = find(/\/building\.zip$/), aUrl = find(/\/address\.zip$/);
    if (!bUrl || !aUrl) throw new Error("building / address files not found in the dataset");
    log("  buildings: downloading the cadastre (≈280 MB, monthly)…");
    await download(bUrl, path.join(tmp, "building.zip"));
    await download(aUrl, path.join(tmp, "address.zip"));
    const b = await parseRiga(path.join(tmp, "building.zip"), path.join(tmp, "address.zip"), log);
    if (b.length < 3000) throw new Error(`only ${b.length} building addresses parsed`);
    const out = { v: CACHE_VERSION, fetchedAt: new Date().toISOString(), modified: (pkg.result || {}).metadata_modified || null, b };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(out));
    log(`  buildings: ${b.length} Rīga residential building addresses from the cadastre`);
    return out;
  } catch (e) {
    log(`  buildings: cadastre refresh failed (${e.message}) — ${cache ? "keeping the cached set" : "no building facts this run"}`);
    return cache;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { loadBuildings, parseRiga, wallOf, heatOf };
