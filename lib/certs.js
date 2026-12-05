"use strict";
// ---------------------------------------------------------------------------
// Building energy certificates (BIS "Ēku energosertifikāti", data.gov.lv, CC0,
// refreshed daily): every certificate issued in Latvia, with the building's
// address, energy class and heating energy in kWh per m² a year. Covers what
// the district-heating data cannot: new builds, buildings with their own
// boiler, renovated ones. Some certificates are measured (from metered use),
// most are calculated; a design-stage one is the weakest. Per address the
// best one is kept, in state/certs.json.
// ---------------------------------------------------------------------------
const fs = require("fs");
const path = require("path");
const { getText } = require("./http");

const PACKAGE = "https://data.gov.lv/dati/api/3/action/package_show?id=bis_ygdi8jmgg-bneuijz7wiwq";
const CACHE_VERSION = 1;

function parseCSV(text) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; }
    else if (c !== "\r") f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}

// how much a certificate can be trusted for what a flat costs to heat
function kindOf(type, use) {
  const t = (type || "").toLowerCase(), u = (use || "").toLowerCase();
  if (/izmērīt/.test(t)) return ["m", 6];                       // from metered consumption
  if (/projektēšan/.test(u)) return ["p", 1];                   // design stage
  if (/jaunbūves nodošana/.test(u)) return ["n", 4];            // new build, as completed
  if (/atjaunot|pārbūvēt/.test(u)) return ["r", 4];             // after renovation
  if (/pagaidu/.test(t)) return ["t", 2];                       // temporary (new building, first years)
  return ["e", 3];                                              // existing building, calculated
}

function parseCerts(csv) {
  const rows = parseCSV(csv.replace(/^﻿/, ""));
  const H = rows[0] || [], ix = (n) => H.indexOf(n);
  const I = {
    adr: ix("Objekta_adrese"), kwh: ix("Energija_apkurei_kwh_m_2_gada"), cls: ix("Ekas_energoefektivitates_klase"),
    type: ix("Dokumenta_veids"), use: ix("Energoefektivitates_novertesanas_veids"), stat: ix("Statuss"),
    date: ix("Izdosanas_datums"), built: ix("Buves_gads"), kind: ix("Ekas_veids"),
  };
  if (I.adr < 0 || I.kwh < 0) throw new Error("unexpected certificate columns");
  const best = new Map();
  for (const r of rows.slice(1)) {
    const adr = r[I.adr] || "";
    if (!/R[iī]ga/.test(adr)) continue;
    if (!/daudzdzīvokļu|divdzīvokļu|dzīvojam/i.test(r[I.kind] || "")) continue;
    const kwh = parseFloat(r[I.kwh]);
    if (!(kwh > 5 && kwh < 400)) continue;
    const [code, rank] = kindOf(r[I.type], r[I.use]);
    const valid = /spēkā/i.test(r[I.stat] || "") && !/zaudējis/i.test(r[I.stat] || "");
    const score = rank * 10 + (valid ? 5 : 0);
    const date = (r[I.date] || "").slice(0, 10);
    for (const one of adr.split(";")) {
      const clean = one.replace(/^LV-\d{4},\s*/, "").replace(/^R[iī]ga,\s*/, "").replace(/\s+dz\.\s*\S+$/, "").trim();
      if (!/\d/.test(clean)) continue;
      const prev = best.get(clean);
      if (!prev || score > prev.score || (score === prev.score && date > prev.date))
        best.set(clean, { score, date, row: [clean, Math.round(kwh * 10) / 10, r[I.cls] || "", date.slice(0, 4), code, parseInt(r[I.built], 10) || null] });
    }
  }
  return [...best.values()].map((x) => x.row);
}

async function loadCerts(root, cfg = {}, { log = () => {}, network = true } = {}) {
  const file = path.join(root, "state", "certs.json");
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (cache && cache.v !== CACHE_VERSION) cache = null;
  const maxAge = (cfg.maxAgeDays != null ? cfg.maxAgeDays : 14) * 864e5;
  if (cache && (Date.now() - Date.parse(cache.fetchedAt || 0) < maxAge || !network)) {
    log(`  certificates: ${cache.c.length} Rīga residential addresses (cached ${String(cache.fetchedAt).slice(0, 10)})`);
    return cache;
  }
  if (!network) return cache;
  try {
    const pkg = JSON.parse(await getText(PACKAGE, { timeout: 40000 }));
    const res = ((pkg.result || {}).resources || []).find((r) => /csv/i.test(r.format || "") || /\.csv$/i.test(r.url || ""));
    if (!res) throw new Error("no CSV in the dataset");
    const c = parseCerts(await getText(res.url, { timeout: 240000 }));
    if (c.length < 1000) throw new Error(`only ${c.length} addresses parsed`);
    const out = { v: CACHE_VERSION, fetchedAt: new Date().toISOString(), c };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(out));
    log(`  certificates: ${c.length} Rīga residential addresses from the BIS register`);
    return out;
  } catch (e) {
    log(`  certificates: fetch failed (${e.message}) — ${cache ? "keeping the cached set" : "none this run"}`);
    return cache;
  }
}

module.exports = { loadCerts, parseCerts, parseCSV };
