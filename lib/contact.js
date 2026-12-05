"use strict";
// ---------------------------------------------------------------------------
// Who to write to about a flat, where the site publishes it.
//
//   varianti.lv   the owner / agent from its API: name, email, phones
//   arcoreal.lv   the agent on the ad page (mailto: / tel: links)
//   latio.lv      the agent on the ad page (mailto: / tel: links)
//   ss.lv, pp.lv, reklama.lv hide contacts behind their own message forms,
//   so there the report offers "copy the text, open the ad" instead.
//
// A contact is { n: name, e: email, p: phone } with only what is known.
// ---------------------------------------------------------------------------

// an agency's shared inbox is the fallback, a person's address the choice
const GENERIC = /^(info|office|birojs|riga|rīga|latio|arco|arcoreal|sales|pardosana|pārdošana|noma|rent|kontakti|contact|hello|admin|support|klientu|serviss)@/i;

function normPhone(s) {
  const d = String(s || "").replace(/[^\d+]/g, "").replace(/^00/, "+");
  const local = d.replace(/^\+?371/, "");
  if (!/^\d{8}$/.test(local)) return null;
  return "+371 " + local.slice(0, 2) + " " + local.slice(2, 5) + " " + local.slice(5);
}

// from an ad page: the person's email over the office's, a mobile (2x xxx xxx)
// over a landline (6x xxx xxx)
function contactFromHtml(html) {
  const h = String(html || "");
  const mails = [...new Set([...h.matchAll(/mailto:([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,})/gi)].map((m) => m[1].toLowerCase()))];
  const phones = [...new Set([...h.matchAll(/tel:([+\d\s-]{8,})/gi)].map((m) => normPhone(m[1])).filter(Boolean))];
  const e = mails.find((m) => !GENERIC.test(m)) || mails[0] || null;
  const p = phones.find((x) => /^\+371 2/.test(x)) || phones[0] || null;
  if (!e && !p) return null;
  const c = {};
  if (e) c.e = e;
  if (p) c.p = p;
  return c;
}

function contactFromVarianti(owner) {
  if (!owner) return null;
  const c = {};
  const name = [owner.name, owner.surname].filter((x) => x && !/\d/.test(x)).join(" ").trim();
  if (name) c.n = name.slice(0, 60);
  if (owner.email && /@/.test(owner.email)) c.e = String(owner.email).trim().toLowerCase();
  const p = (owner.phones || []).map(normPhone).filter(Boolean);
  if (p.length) c.p = p.find((x) => /^\+371 2/.test(x)) || p[0];
  return c.e || c.p ? c : null;
}

module.exports = { contactFromHtml, contactFromVarianti, normPhone };
