// Recherche d'une borne par numéro de série, tolérante aux erreurs de lecture.
// 1. numéro exact ; 2. sinon, comparaison tolérante (O/0, I/1, S/5, B/8…)
// retenue seulement si UNE seule borne correspond (jamais de choix au hasard).
// Renvoie { charger, fuzzy } — fuzzy=true quand le numéro enregistré diffère
// de celui lu (à signaler / corriger).
const { normalizeSerial, fuzzySerialKey } = require("./serial");

async function findChargerBySerial(db, raw, { include } = {}) {
  const serial = normalizeSerial(raw);
  if (!serial) return { serial, charger: null, fuzzy: false };
  const exact = await db.charger.findUnique({ where: { serialNumber: serial }, ...(include ? { include } : {}) });
  if (exact) return { serial, charger: exact, fuzzy: false };

  const key = fuzzySerialKey(serial);
  const all = await db.charger.findMany({
    where: { serialNumber: { not: { contains: ";" } } },
    select: { id: true, serialNumber: true },
  });
  const hits = all.filter((c) => c.serialNumber.length === serial.length && fuzzySerialKey(c.serialNumber) === key);
  if (hits.length !== 1) return { serial, charger: null, fuzzy: false, ambiguous: hits.length > 1 ? hits.map((h) => h.serialNumber) : null };
  const charger = await db.charger.findUnique({ where: { id: hits[0].id }, ...(include ? { include } : {}) });
  return { serial, charger, fuzzy: true };
}

module.exports = { findChargerBySerial };
