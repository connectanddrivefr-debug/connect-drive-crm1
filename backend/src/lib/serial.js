// Normalisation des numéros de série scannés (code-barres / QR code des
// cartons de bornes). Le contenu d'un QR code varie selon le fabricant:
// numéro seul, "SN:XXXX", URL avec ?sn=XXXX, ou plusieurs champs séparés.
// On extrait le numéro de série et on le met en forme (sans espaces,
// majuscules) pour que le même carton donne toujours la même valeur.
// La même fonction est dupliquée côté frontend (src/lib/serial.js).
function normalizeSerial(raw) {
  if (raw === null || raw === undefined) return "";
  let s = String(raw).trim();
  if (!s) return "";

  // URL: paramètre sn / serial / s, sinon dernier segment du chemin
  if (/^https?:\/\//i.test(s)) {
    try {
      const url = new URL(s);
      const param = ["sn", "serial", "serialnumber", "s"]
        .map((k) => url.searchParams.get(k))
        .find(Boolean);
      if (param) s = param;
      else {
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts.length) s = parts[parts.length - 1];
      }
    } catch {
      /* garde la valeur brute */
    }
  }

  // QR code V2C: "NUMÉRO_DE_SÉRIE;RÉFÉRENCE" (ex. "RA9563;TRY32-1-SO-F")
  if (s.includes(";")) s = s.split(";")[0].trim();

  // "SN: XXXX" / "S/N XXXX" / "Serial=XXXX" au milieu d'un texte. Le préfixe
  // doit être un mot à part, suivi d'un séparateur (":", "=", "#" ou espace):
  // sans cela un vrai numéro qui commence par SN (ex. SNOWPN) était tronqué
  // en "OWPN".
  const m = s.match(/(?:^|[^A-Z0-9])(?:S\/N|SN|SERIAL(?:\s*NUMBER)?|N°\s*SÉRIE|NO\.?\s*SERIE)(?:\s*[:=#]\s*|\s+)([A-Z0-9][A-Z0-9\-_.]{3,})/i);
  if (m) s = m[1];

  return s.replace(/\s+/g, "").toUpperCase();
}

// Référence fabricant contenue dans un QR code "S/N;RÉFÉRENCE" (V2C), sinon null.
function refCodeFromLabel(raw) {
  const parts = String(raw || "").split(";").map((p) => p.trim()).filter(Boolean);
  return parts.length >= 2 ? parts[1].replace(/\s+/g, "").toUpperCase() : null;
}


// Vrai numéro de série de borne ? Écarte ce que les photos de chantier
// renvoient aussi: codes-barres produit (EAN, que des chiffres), codes GS1
// "(01)…" du matériel électrique, URL, textes trop courts ou trop longs.
function isLikelySerial(code) {
  const c = String(code || "");
  if (!/^[A-Z0-9][A-Z0-9\-_.]{4,19}$/.test(c)) return false;
  if (/^\d+$/.test(c) && c.length >= 8) return false; // EAN / GTIN
  return true;
}

// Clé de comparaison tolérante aux confusions de lecture (photo, BL scanné):
// O/0, I/L/1, S/5, B/8, Z/2, G/6. Sert uniquement à retrouver une borne
// quand le numéro exact n'existe pas, et seulement si une seule correspond.
function fuzzySerialKey(code) {
  return String(code || "")
    .toUpperCase()
    .replace(/[O]/g, "0")
    .replace(/[IL|]/g, "1")
    .replace(/S/g, "5")
    .replace(/B/g, "8")
    .replace(/Z/g, "2")
    .replace(/G/g, "6");
}

module.exports = { normalizeSerial, refCodeFromLabel, isLikelySerial, fuzzySerialKey };
