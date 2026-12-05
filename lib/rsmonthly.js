"use strict";
// ---------------------------------------------------------------------------
// Last winter's metered heat per building, from AS "Rīgas siltums".
//
// Every month Rīgas siltums publishes a PDF table, "Faktiskā siltumenerģijas
// patēriņa salīdzinājums…", with each building it supplies (≈6,700 addresses)
// and its actual heat use that month in MWh — space heating plus heating the
// hot water. The files sit at /sites/default/files/{page_file|akardeons_fails}/
// YYYY.MM.pdf. This takes the latest complete winter (December, January,
// February) and keeps MWh per address in state/rs.json. Divided by the
// building's floor area (city data or cadastre) it becomes what a flat of a
// given size actually paid for heat in a winter month.
//
// The PDFs are turned into text with `pdftotext -layout` (poppler-utils; the
// workflow installs it). Without it this step is skipped.
// ---------------------------------------------------------------------------
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const CACHE_VERSION = 1;
const BASE = "https://www.rs.lv/sites/default/files/";

function run(cmd, args) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", rej);
    p.on("close", (c) => (c === 0 ? res() : rej(new Error(`${cmd} exited ${c} ${err.slice(0, 120)}`))));
  });
}

// "  12   13. janvāra iela 21     38.49    32.54    39.09   -0.60" → [address, MWh this month]
function parseTable(text) {
  const out = new Map();
  for (const line of text.split("\n")) {
    const m = /^\s*\d+\s{2,}(.+?)\s{2,}(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*$/.exec(line);
    if (m) out.set(m[1].trim(), parseFloat(m[2]));
  }
  return out;
}

async function fetchMonth(tmp, ym, log) {
  for (const dir of ["page_file", "akardeons_fails"]) {
    const pdf = path.join(tmp, ym + ".pdf"), txt = path.join(tmp, ym + ".txt");
    try {
      await run("curl", ["-sS", "-L", "--fail", "--max-time", "120", "-o", pdf, BASE + dir + "/" + ym + ".pdf"]);
      await run("pdftotext", ["-layout", pdf, txt]);
      const t = parseTable(fs.readFileSync(txt, "utf8"));
      if (t.size > 1000) return t;
    } catch (e) {
      if (/pdftotext/.test(e.message) || e.code === "ENOENT") throw e;
    }
  }
  return null;
}

async function loadRsWinter(root, cfg = {}, { log = () => {}, network = true } = {}) {
  const file = path.join(root, "state", "rs.json");
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (cache && cache.v !== CACHE_VERSION) cache = null;
  const now = new Date();
  // the newest winter that can be complete: Dec–Feb ending this year once March is out
  const endYear = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  const fresh = cache && cache.winter >= endYear - 0 && Date.now() - Date.parse(cache.fetchedAt || 0) < 30 * 864e5;
  if (cache && (fresh || !network)) {
    log(`  last winter's meters: ${Object.keys(cache.a).length} buildings (winter ${cache.winter - 1}/${String(cache.winter).slice(2)}, cached)`);
    return cache;
  }
  if (!network || cfg.enabled === false) return cache;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rs-"));
  try {
    for (let y = endYear; y >= endYear - 2; y--) {
      const months = [(y - 1) + ".12", y + ".01", y + ".02"];
      const tables = [];
      for (const ym of months) { const t = await fetchMonth(tmp, ym, log); if (!t) break; tables.push(t); }
      if (tables.length < 3) continue;
      const a = {};
      for (const [adr] of tables[0]) {
        const v = tables.map((t) => t.get(adr));
        if (v.every((x) => x > 0)) a[adr] = v.map((x) => Math.round(x * 100) / 100);
      }
      const out = { v: CACHE_VERSION, fetchedAt: new Date().toISOString(), winter: y, months, a };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(out));
      log(`  last winter's meters: ${Object.keys(a).length} buildings (Rīgas siltums, ${months.join(" · ")})`);
      return out;
    }
    throw new Error("no complete winter found");
  } catch (e) {
    log(`  last winter's meters: skipped (${e.code === "ENOENT" ? "pdftotext not installed" : e.message})${cache ? " — keeping the cached set" : ""}`);
    return cache;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { loadRsWinter, parseTable };
