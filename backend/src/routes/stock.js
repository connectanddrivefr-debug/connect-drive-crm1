// Gestion de stock des bornes — suivi par numéro de série.
// Réception au dépôt -> remise à un technicien -> installation chez le client.
// Accès: ADMIN (Julien) et LOGISTIQUE (Fatima) uniquement. Les techniciens
// n'ont pas accès au CRM: ils n'existent que comme fiches (modèle Technician).
const express = require("express");
const prisma = require("../lib/prisma");
const { requireAuth, requireRole } = require("../middleware/auth");
const { normalizeSerial } = require("../lib/serial");
const kraaft = require("../integrations/kraaft");
const { ensureRef } = require("../lib/productRefs");
const { ensureCatalog, eanForRefCode } = require("../lib/v2cCatalog");
const { findChargerBySerial } = require("../lib/chargerLookup");

const router = express.Router();
router.use(requireAuth);
router.use(requireRole("ADMIN", "LOGISTIQUE"));
// Catalogue des références V2C (EAN -> libellé) chargé avant toute opération
router.use(async (req, res, next) => {
  await ensureCatalog(prisma);
  next();
});

// Au-delà de ce délai, une borne détenue par un technicien sans être
// installée remonte en alerte (risque de perte / vol).
const HELD_ALERT_DAYS = Number(process.env.STOCK_HELD_ALERT_DAYS || 30);

const leadSelect = { id: true, firstName: true, lastName: true, city: true, company: true };
const techSelect = { id: true, firstName: true, lastName: true };

function cleanSerials(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const s = normalizeSerial(raw);
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Techniciens (fiches simples, sans compte CRM)
// ---------------------------------------------------------------------------
router.get("/technicians", async (req, res) => {
  const technicians = await prisma.technician.findMany({
    orderBy: [{ active: "desc" }, { firstName: "asc" }],
    include: { _count: { select: { chargers: { where: { status: "CHEZ_TECHNICIEN" } } } } },
  });
  res.json(technicians);
});

router.post("/technicians", async (req, res) => {
  const { firstName, lastName, phone, kraaftUserId } = req.body || {};
  if (!firstName || !String(firstName).trim()) {
    return res.status(400).json({ error: "Le prénom du technicien est requis" });
  }
  const tech = await prisma.technician.create({
    data: {
      firstName: String(firstName).trim(),
      lastName: lastName ? String(lastName).trim() : null,
      phone: phone ? String(phone).trim() : null,
      kraaftUserId: kraaftUserId ? String(kraaftUserId).trim() : null,
    },
  });
  res.status(201).json(tech);
});

router.patch("/technicians/:id", async (req, res) => {
  const data = {};
  for (const k of ["firstName", "lastName", "phone", "kraaftUserId"]) {
    if (k in (req.body || {})) data[k] = req.body[k] ? String(req.body[k]).trim() : null;
  }
  if ("active" in (req.body || {})) data.active = Boolean(req.body.active);
  if (data.firstName === null) return res.status(400).json({ error: "Le prénom ne peut pas être vide" });
  try {
    const tech = await prisma.technician.update({ where: { id: req.params.id }, data });
    res.json(tech);
  } catch {
    res.status(404).json({ error: "Technicien introuvable" });
  }
});

// GET /api/stock/clients?q= — recherche minimale de clients pour rattacher
// une borne installée (nom, entreprise, ville uniquement: le compte
// LOGISTIQUE n'a pas accès aux fiches leads complètes).
router.get("/clients", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.json([]);
  const leads = await prisma.lead.findMany({
    where: {
      OR: [
        { firstName: { contains: q, mode: "insensitive" } },
        { lastName: { contains: q, mode: "insensitive" } },
        { company: { contains: q, mode: "insensitive" } },
        { city: { contains: q, mode: "insensitive" } },
        { postalCode: { contains: q } },
      ],
    },
    select: leadSelect,
    orderBy: { updatedAt: "desc" },
    take: 8,
  });
  res.json(leads);
});

// ---------------------------------------------------------------------------
// Vue d'ensemble
// ---------------------------------------------------------------------------
router.get("/summary", async (req, res) => {
  const [byModelStatus, heldChargers, technicians, recentReceptions] = await Promise.all([
    prisma.charger.groupBy({ by: ["model", "status"], _count: { _all: true } }),
    prisma.charger.findMany({
      where: { status: "CHEZ_TECHNICIEN" },
      include: { technician: { select: techSelect } },
      orderBy: { assignedAt: "asc" },
    }),
    prisma.technician.findMany({ where: { active: true }, select: techSelect, orderBy: { firstName: "asc" } }),
    prisma.stockReception.findMany({
      orderBy: { receivedAt: "desc" },
      take: 10,
      include: {
        receivedBy: { select: { firstName: true, lastName: true } },
        _count: { select: { chargers: true } },
      },
    }),
  ]);

  // Tableau modèle x statut
  const models = {};
  const totals = { EN_STOCK: 0, CHEZ_TECHNICIEN: 0, INSTALLEE: 0, RETOUR_SAV: 0 };
  for (const row of byModelStatus) {
    models[row.model] = models[row.model] || { model: row.model, EN_STOCK: 0, CHEZ_TECHNICIEN: 0, INSTALLEE: 0, RETOUR_SAV: 0 };
    models[row.model][row.status] = row._count._all;
    totals[row.status] += row._count._all;
  }

  // Bornes détenues par technicien
  const now = Date.now();
  const byTech = {};
  for (const t of technicians) byTech[t.id] = { technician: t, chargers: [] };
  for (const c of heldChargers) {
    if (!c.technicianId) continue;
    byTech[c.technicianId] = byTech[c.technicianId] || { technician: c.technician, chargers: [] };
    const days = c.assignedAt ? Math.floor((now - new Date(c.assignedAt).getTime()) / 86400000) : null;
    byTech[c.technicianId].chargers.push({
      id: c.id,
      serialNumber: c.serialNumber,
      model: c.model,
      assignedAt: c.assignedAt,
      days,
      overdue: days !== null && days >= HELD_ALERT_DAYS,
    });
  }

  res.json({
    totals,
    models: Object.values(models).sort((a, b) => a.model.localeCompare(b.model)),
    technicians: Object.values(byTech),
    alertDays: HELD_ALERT_DAYS,
    recentReceptions,
  });
});

// ---------------------------------------------------------------------------
// Bornes
// ---------------------------------------------------------------------------
// GET /api/stock/chargers?status=&technicianId=&q=
router.get("/chargers", async (req, res) => {
  const { status, technicianId, q } = req.query;
  const where = {};
  if (status) where.status = status;
  if (technicianId) where.technicianId = technicianId;
  if (q) {
    const term = String(q).trim();
    where.OR = [
      { serialNumber: { contains: normalizeSerial(term) || term, mode: "insensitive" } },
      { model: { contains: term, mode: "insensitive" } },
      { lead: { lastName: { contains: term, mode: "insensitive" } } },
      { lead: { firstName: { contains: term, mode: "insensitive" } } },
      { lead: { company: { contains: term, mode: "insensitive" } } },
    ];
  }
  const chargers = await prisma.charger.findMany({
    where,
    orderBy: { updatedAt: "desc" },
    take: 300,
    include: {
      technician: { select: techSelect },
      lead: { select: leadSelect },
      reception: { select: { id: true, supplier: true, blNumber: true, receivedAt: true } },
    },
  });
  res.json(chargers);
});

// GET /api/stock/lookup?serial= — vérification instantanée pendant un scan
router.get("/lookup", async (req, res) => {
  const serial = normalizeSerial(req.query.serial);
  if (!serial) return res.status(400).json({ error: "Numéro de série manquant" });
  // Numéro exact, sinon lecture approchée (O/0, I/1…) si une seule borne colle
  const { charger, fuzzy } = await findChargerBySerial(prisma, serial, {
    include: { technician: { select: techSelect }, lead: { select: leadSelect } },
  });
  res.json({ serialNumber: serial, charger, fuzzy });
});

// GET /api/stock/chargers/:id — fiche borne + historique complet
router.get("/chargers/:id", async (req, res) => {
  const charger = await prisma.charger.findUnique({
    where: { id: req.params.id },
    include: {
      technician: { select: techSelect },
      lead: { select: leadSelect },
      reception: { include: { receivedBy: { select: { firstName: true, lastName: true } } } },
      movements: {
        orderBy: { createdAt: "desc" },
        include: {
          technician: { select: techSelect },
          lead: { select: leadSelect },
          user: { select: { firstName: true, lastName: true } },
        },
      },
    },
  });
  if (!charger) return res.status(404).json({ error: "Borne introuvable" });
  res.json(charger);
});

// PATCH /api/stock/chargers/:id — correction (modèle, numéro, notes) ou retour SAV
router.patch("/chargers/:id", async (req, res) => {
  const existing = await prisma.charger.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: "Borne introuvable" });

  const data = {};
  const changes = [];
  if (req.body.model && req.body.model !== existing.model) {
    data.model = String(req.body.model).trim();
    changes.push(`modèle: ${existing.model} → ${data.model}`);
  }
  if (req.body.serialNumber) {
    const s = normalizeSerial(req.body.serialNumber);
    if (s && s !== existing.serialNumber) {
      const dup = await prisma.charger.findUnique({ where: { serialNumber: s } });
      if (dup) return res.status(409).json({ error: "Ce numéro de série existe déjà" });
      data.serialNumber = s;
      changes.push(`n° série: ${existing.serialNumber} → ${s}`);
    }
  }
  if ("notes" in req.body) data.notes = req.body.notes || null;
  // Référence produit (code V2C ex. TRYPRO32-1-OL5-F, ou code-barres EAN):
  // reprise du catalogue pour garder libellé / EAN / code cohérents.
  if (req.body.reference || req.body.ean) {
    const code = req.body.reference ? String(req.body.reference).trim().toUpperCase().replace(/\s+/g, "") : null;
    const ean = req.body.ean ? String(req.body.ean).replace(/\D/g, "") : code ? eanForRefCode(code) : null;
    const ref =
      (ean && (await prisma.productRef.findUnique({ where: { ean } }))) ||
      (code && (await prisma.productRef.findUnique({ where: { reference: code } }))) ||
      null;
    const next = { reference: code || (ref && ref.reference) || existing.reference, ean: (ref && ref.ean) || ean || existing.ean };
    if (ref && ref.label) next.model = ref.label;
    if (next.reference !== existing.reference || next.ean !== existing.ean || (next.model && next.model !== existing.model)) {
      Object.assign(data, next);
      changes.push(`référence: ${existing.reference || "—"} → ${next.reference || "—"}`);
    }
  }

  let movementType = changes.length ? "CORRECTION" : null;
  if (req.body.status === "RETOUR_SAV" && existing.status !== "RETOUR_SAV") {
    data.status = "RETOUR_SAV";
    data.technicianId = null;
    data.assignedAt = null;
    movementType = "RETOUR_SAV";
  }

  const charger = await prisma.$transaction(async (tx) => {
    const updated = await tx.charger.update({ where: { id: existing.id }, data });
    if (movementType) {
      await tx.stockMovement.create({
        data: {
          chargerId: existing.id,
          type: movementType,
          userId: req.user.id,
          source: "CRM",
          notes: [changes.join(", "), req.body.movementNote].filter(Boolean).join(" — ") || null,
        },
      });
    }
    return updated;
  });
  res.json(charger);
});

// POST /api/stock/chargers/:id/install { leadId, technicianId? }
// Rattachement manuel à un client (en attendant l'intégration Kraaft).
// Body: { leadId } pour un client existant, ou { newClient: {...}, partnerTechnicianId? }
// pour créer une fiche client sans passer par le pipeline: AUCUN email n'est
// envoyé (création directe en base, noAutoEmails=true).
router.post("/chargers/:id/install", async (req, res) => {
  const { leadId, notes, newClient, partnerTechnicianId } = req.body || {};
  const charger = await prisma.charger.findUnique({ where: { id: req.params.id } });
  if (!charger) return res.status(404).json({ error: "Borne introuvable" });

  let partner = null;
  if (partnerTechnicianId) {
    partner = await prisma.technician.findUnique({ where: { id: partnerTechnicianId } });
    if (!partner) return res.status(400).json({ error: "Technicien partenaire introuvable" });
  }

  let lead = null;
  if (newClient) {
    const t = (v) => (v && String(v).trim()) || null;
    if (!t(newClient.lastName) && !t(newClient.firstName) && !t(newClient.company)) {
      return res.status(400).json({ error: "Nom du client (ou entreprise) requis" });
    }
    const partnerName = partner ? `${partner.firstName}${partner.lastName ? " " + partner.lastName : ""}` : null;
    lead = await prisma.lead.create({
      data: {
        firstName: t(newClient.firstName),
        lastName: t(newClient.lastName),
        company: t(newClient.company),
        isProfessional: Boolean(t(newClient.company)),
        email: t(newClient.email) || "",
        phone: t(newClient.phone),
        address: t(newClient.address),
        postalCode: t(newClient.postalCode),
        city: t(newClient.city),
        source: "MANUEL",
        sourceDetail: partner ? `Client de ${partnerName} (vente partenaire)` : "Ajout depuis le stock",
        status: "SIGNE",
        signedAt: new Date(),
        noAutoEmails: true,
        partnerTechnicianId: partner ? partner.id : null,
        notesText: t(newClient.notes),
        statusHistory: { create: { toStatus: "SIGNE", changedBy: req.user.email || req.user.id } },
      },
    });
  } else {
    lead = leadId ? await prisma.lead.findUnique({ where: { id: leadId } }) : null;
    if (!lead) return res.status(400).json({ error: "Client introuvable" });
  }
  const technicianId = (partner && partner.id) || req.body.technicianId || charger.technicianId || null;

  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.charger.update({
      where: { id: charger.id },
      data: { status: "INSTALLEE", leadId: lead.id, technicianId, installedAt: new Date() },
    });
    await tx.stockMovement.create({
      data: {
        chargerId: charger.id,
        type: "INSTALLATION",
        leadId: lead.id,
        technicianId,
        userId: req.user.id,
        source: "CRM",
        notes: notes || (partner ? "Borne vendue au technicien partenaire, posée chez son client" : null),
      },
    });
    return u;
  });
  res.json({ ...updated, lead: { id: lead.id } });
});

// ---------------------------------------------------------------------------
// Réception au dépôt
// ---------------------------------------------------------------------------
// POST /api/stock/receptions { supplier, blNumber?, notes?, items: [{ serialNumber, model }] }
router.post("/receptions", async (req, res) => {
  const { supplier, blNumber, notes, items } = req.body || {};
  if (!supplier || !String(supplier).trim()) return res.status(400).json({ error: "Fournisseur requis" });
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "Aucune borne scannée" });

  const seen = new Set();
  const clean = [];
  for (const it of items) {
    const serialNumber = normalizeSerial(it && it.serialNumber);
    const model = it && it.model ? String(it.model).trim() : "";
    if (!serialNumber || seen.has(serialNumber)) continue;
    if (!model && !it.ean && !it.reference) return res.status(400).json({ error: `Modèle manquant pour ${serialNumber}` });
    seen.add(serialNumber);
    clean.push({ serialNumber, model, ean: it.ean || null, reference: it.reference || null });
  }

  const existing = await prisma.charger.findMany({
    where: { serialNumber: { in: clean.map((c) => c.serialNumber) } },
    select: { serialNumber: true, status: true },
  });
  if (existing.length) {
    return res.status(409).json({
      error: `${existing.length} borne(s) déjà enregistrée(s) dans le stock`,
      duplicates: existing.map((e) => e.serialNumber),
    });
  }

  const reception = await prisma.$transaction(async (tx) => {
    const r = await tx.stockReception.create({
      data: {
        supplier: String(supplier).trim(),
        blNumber: blNumber ? String(blNumber).trim() : null,
        notes: notes || null,
        receivedById: req.user.id,
      },
    });
    for (const c of clean) {
      const ref = await ensureRef(tx, { ean: c.ean, reference: c.reference, label: c.model, supplier: String(supplier).trim() });
      const charger = await tx.charger.create({
        data: {
          serialNumber: c.serialNumber,
          model: ref ? ref.label : c.model,
          ean: ref ? ref.ean : null,
          reference: ref ? ref.reference : null,
          status: "EN_STOCK",
          receptionId: r.id,
        },
      });
      await tx.stockMovement.create({
        data: {
          chargerId: charger.id,
          type: "RECEPTION",
          userId: req.user.id,
          source: "CRM",
          notes: blNumber ? `BL ${String(blNumber).trim()}` : null,
        },
      });
    }
    return r;
  }, { timeout: 30000 });

  res.status(201).json({ reception, count: clean.length });
});

// PATCH /api/stock/receptions/:id { blNumber?, notes? } — n° de BL oublié à la réception
router.patch("/receptions/:id", async (req, res) => {
  const data = {};
  if ("blNumber" in (req.body || {})) data.blNumber = req.body.blNumber ? String(req.body.blNumber).trim() : null;
  if ("notes" in (req.body || {})) data.notes = req.body.notes || null;
  const r = await prisma.stockReception.update({ where: { id: req.params.id }, data }).catch(() => null);
  if (!r) return res.status(404).json({ error: "Réception introuvable" });
  res.json(r);
});

router.get("/receptions/:id", async (req, res) => {
  const reception = await prisma.stockReception.findUnique({
    where: { id: req.params.id },
    include: {
      receivedBy: { select: { firstName: true, lastName: true } },
      chargers: { include: { technician: { select: techSelect }, lead: { select: leadSelect } }, orderBy: { serialNumber: "asc" } },
    },
  });
  if (!reception) return res.status(404).json({ error: "Réception introuvable" });
  res.json(reception);
});

// ---------------------------------------------------------------------------
// Remise à un technicien / retour au dépôt
// ---------------------------------------------------------------------------
// POST /api/stock/dotations { technicianId, serials: [] }
// Accepte les bornes au dépôt, ou déjà chez un autre technicien (transfert).
router.post("/dotations", async (req, res) => {
  const { technicianId } = req.body || {};
  const serials = cleanSerials(req.body && req.body.serials);
  const tech = technicianId ? await prisma.technician.findUnique({ where: { id: technicianId } }) : null;
  if (!tech) return res.status(400).json({ error: "Technicien introuvable" });
  if (!serials.length) return res.status(400).json({ error: "Aucune borne scannée" });

  const chargers = await prisma.charger.findMany({ where: { serialNumber: { in: serials } } });
  const bySerial = Object.fromEntries(chargers.map((c) => [c.serialNumber, c]));
  const errors = [];
  for (const s of serials) {
    const c = bySerial[s];
    if (!c) errors.push({ serialNumber: s, error: "Inconnue du stock (réception non scannée)" });
    else if (c.status === "INSTALLEE") errors.push({ serialNumber: s, error: "Déjà installée chez un client" });
    else if (c.status === "RETOUR_SAV") errors.push({ serialNumber: s, error: "Marquée en retour SAV" });
  }
  if (errors.length) return res.status(409).json({ error: "Certaines bornes ne peuvent pas être remises", errors });

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    for (const s of serials) {
      const c = bySerial[s];
      await tx.charger.update({
        where: { id: c.id },
        data: { status: "CHEZ_TECHNICIEN", technicianId: tech.id, assignedAt: now },
      });
      await tx.stockMovement.create({
        data: {
          chargerId: c.id,
          type: "DOTATION",
          technicianId: tech.id,
          userId: req.user.id,
          source: "CRM",
          notes: c.status === "CHEZ_TECHNICIEN" && c.technicianId && c.technicianId !== tech.id ? "Transfert depuis un autre technicien" : null,
        },
      });
    }
  }, { timeout: 30000 });

  res.status(201).json({ count: serials.length, technician: tech });
});

// POST /api/stock/returns { serials: [] } — retour au dépôt
router.post("/returns", async (req, res) => {
  const serials = cleanSerials(req.body && req.body.serials);
  if (!serials.length) return res.status(400).json({ error: "Aucune borne scannée" });
  const chargers = await prisma.charger.findMany({ where: { serialNumber: { in: serials } } });
  const bySerial = Object.fromEntries(chargers.map((c) => [c.serialNumber, c]));
  const errors = serials
    .filter((s) => !bySerial[s] || bySerial[s].status !== "CHEZ_TECHNICIEN")
    .map((s) => ({ serialNumber: s, error: bySerial[s] ? "Pas chez un technicien" : "Inconnue du stock" }));
  if (errors.length) return res.status(409).json({ error: "Certaines bornes ne peuvent pas revenir au dépôt", errors });

  await prisma.$transaction(async (tx) => {
    for (const s of serials) {
      const c = bySerial[s];
      await tx.charger.update({ where: { id: c.id }, data: { status: "EN_STOCK", technicianId: null, assignedAt: null } });
      await tx.stockMovement.create({
        data: { chargerId: c.id, type: "RETOUR_DEPOT", technicianId: c.technicianId, userId: req.user.id, source: "CRM" },
      });
    }
  }, { timeout: 30000 });
  res.json({ count: serials.length });
});

// ---------------------------------------------------------------------------
// Références produit (EAN / code fabricant -> libellé)
// ---------------------------------------------------------------------------
router.get("/refs", async (req, res) => {
  const refs = await prisma.productRef.findMany({ orderBy: { label: "asc" } });
  const counts = await prisma.charger.groupBy({ by: ["ean", "reference"], _count: { _all: true } });
  res.json(
    refs.map((r) => ({
      ...r,
      chargers: counts
        .filter((c) => (r.ean && c.ean === r.ean) || (r.reference && c.reference === r.reference))
        .reduce((n, c) => n + c._count._all, 0),
    }))
  );
});

router.post("/refs", async (req, res) => {
  const { ean, reference, label, supplier } = req.body || {};
  const ref = await ensureRef(prisma, { ean, reference, label, supplier });
  if (!ref) return res.status(400).json({ error: "EAN ou référence fabricant requis" });
  res.status(201).json(ref);
});

// Renommer une référence: met aussi à jour le modèle affiché des bornes concernées.
router.patch("/refs/:id", async (req, res) => {
  const label = req.body && req.body.label ? String(req.body.label).trim() : "";
  if (!label) return res.status(400).json({ error: "Libellé requis" });
  const ref = await prisma.productRef.update({ where: { id: req.params.id }, data: { label } }).catch(() => null);
  if (!ref) return res.status(404).json({ error: "Référence introuvable" });
  const or = [ref.ean && { ean: ref.ean }, ref.reference && { reference: ref.reference }].filter(Boolean);
  if (or.length) await prisma.charger.updateMany({ where: { OR: or }, data: { model: label } });
  res.json(ref);
});

// GET /api/stock/serials — tous les numéros connus (classement par BL)
router.get("/serials", async (req, res) => {
  const chargers = await prisma.charger.findMany({
    select: { id: true, serialNumber: true, model: true, ean: true, reference: true, status: true },
  });
  res.json(chargers);
});

// POST /api/stock/chargers/assign-refs { items: [{ serialNumber, ean?, reference?, label? }] }
// Classement de bornes déjà enregistrées par référence (depuis un BL ou une
// photo d'étiquette). Trace un mouvement CORRECTION par borne modifiée.
router.post("/chargers/assign-refs", async (req, res) => {
  const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: "Aucune borne à classer" });
  let updated = 0;
  const notFound = [];
  for (const it of items) {
    const serialNumber = normalizeSerial(it.serialNumber);
    const charger = serialNumber ? await prisma.charger.findUnique({ where: { serialNumber } }) : null;
    if (!charger) {
      notFound.push(it.serialNumber);
      continue;
    }
    const ref = await ensureRef(prisma, { ean: it.ean, reference: it.reference, label: it.label });
    if (!ref) continue;
    if (charger.ean === ref.ean && charger.reference === ref.reference && charger.model === ref.label) continue;
    await prisma.$transaction([
      prisma.charger.update({
        where: { id: charger.id },
        data: { ean: ref.ean || charger.ean, reference: ref.reference || charger.reference, model: ref.label },
      }),
      prisma.stockMovement.create({
        data: {
          chargerId: charger.id,
          type: "CORRECTION",
          userId: req.user.id,
          source: it.source === "BL" ? "BL" : "CRM",
          notes: `Référence: ${charger.model} → ${ref.label}${ref.reference ? ` (${ref.reference})` : ""}`,
        },
      }),
    ]);
    updated++;
  }
  res.json({ updated, notFound });
});

// ---------------------------------------------------------------------------
// Kraaft: état de la synchro, synchro manuelle, numéros à vérifier
// ---------------------------------------------------------------------------
router.get("/kraaft", async (req, res) => {
  const configured = kraaft.isConfigured();
  const [lastSyncAt, scans] = await Promise.all([
    configured ? kraaft.getState("lastSyncAt") : null,
    prisma.kraaftScan.findMany({
      where: { status: { in: ["INCONNUE", "A_VERIFIER"] } },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { lead: { select: leadSelect }, charger: { select: { id: true, serialNumber: true, model: true } } },
    }),
  ]);
  const connection = configured ? await kraaft.checkConnection() : null;
  const techsSeen = configured
    ? await prisma.technician.count({ where: { active: true, kraaftUserId: { not: null } } })
    : 0;
  res.json({ configured, connection, lastSyncAt, scans, techsWithKraaftId: techsSeen });
});

router.post("/kraaft/sync", async (req, res) => {
  if (!kraaft.isConfigured()) return res.status(400).json({ error: "Clé API Kraaft non configurée (KRAAFT_API_KEY)" });
  try {
    res.json(await kraaft.syncMessages({ budgetMs: 8000 }));
  } catch (err) {
    console.error("[Kraaft] synchro:", err.message);
    res.status(502).json({ error: "La synchronisation Kraaft a échoué, réessayez plus tard" });
  }
});

// ---------------------------------------------------------------------------
// Rattrapage Kraaft: analyse de toutes les conversations, puis rapport à
// valider (bornes vues installées dans Kraaft vs état du stock).
// ---------------------------------------------------------------------------
router.post("/kraaft/backfill/run", async (req, res) => {
  if (!kraaft.isConfigured()) return res.status(400).json({ error: "Clé API Kraaft non configurée (KRAAFT_API_KEY)" });
  try {
    if (req.body && req.body.restart) await kraaft.resetBackfill();
    res.json(await kraaft.backfillScan({ budgetMs: 8000 }));
  } catch (err) {
    console.error("[Kraaft] rattrapage:", err.message);
    res.status(502).json({ error: "Lecture Kraaft interrompue (" + (err.status || "réseau") + "), relancez pour reprendre" });
  }
});

function norm(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

router.get("/kraaft/backfill", async (req, res) => {
  const findings = await prisma.kraaftFinding.findMany({ orderBy: { sentAt: "asc" } });
  const codes = [...new Set(findings.map((f) => f.code))];
  const [chargers, roomLeads, techs, refs, leads, doneAt, cursor] = await Promise.all([
    prisma.charger.findMany({
      where: { serialNumber: { in: codes } },
      include: { lead: { select: leadSelect }, technician: { select: techSelect } },
    }),
    prisma.lead.findMany({ where: { kraaftRoomId: { in: [...new Set(findings.map((f) => f.roomId))] } }, select: { ...leadSelect, kraaftRoomId: true } }),
    prisma.technician.findMany({ where: { kraaftUserId: { not: null } }, select: { ...techSelect, kraaftUserId: true } }),
    prisma.productRef.findMany(),
    prisma.lead.findMany({ where: { lastName: { not: null } }, select: leadSelect }),
    kraaft.getState("backfillDoneAt"),
    kraaft.getState("backfillCursor"),
  ]);
  const chargerBySn = new Map(chargers.map((c) => [c.serialNumber, c]));
  const leadByRoom = new Map(roomLeads.map((l) => [l.kraaftRoomId, l]));
  const techByKraaft = new Map(techs.map((t) => [t.kraaftUserId, t]));

  // Client proposé pour une conversation sans fiche CRM: nom de famille
  // (3 lettres min.) présent dans le nom de la conversation, s'il est unique.
  const suggestCache = new Map();
  function suggest(roomName) {
    if (!roomName) return null;
    if (suggestCache.has(roomName)) return suggestCache.get(roomName);
    const words = new Set(norm(roomName).split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
    const hits = leads.filter((l) => {
      const ln = norm(l.lastName).trim();
      return ln.length >= 3 && (words.has(ln) || ln.split(/[\s-]+/).every((p) => p.length >= 3 && words.has(p)));
    });
    const r = hits.length === 1 ? hits[0] : null;
    suggestCache.set(roomName, r);
    return r;
  }

  const byCode = new Map();
  for (const f of findings) {
    if (!byCode.has(f.code)) byCode.set(f.code, []);
    byCode.get(f.code).push(f);
  }
  const rows = [];
  let ignored = 0;
  for (const [code, list] of byCode) {
    const last = list[list.length - 1];
    const charger = chargerBySn.get(code) || null;
    const refCodes = list.map((f) => f.refCode).filter(Boolean);
    const knownEans = list.map((f) => f.ean).filter((e) => e && refs.some((r) => r.ean === e));
    // Seules les vraies bornes sont gardées: numéro connu du stock, ou lu avec
    // une référence de borne (QR code V2C / code-barres du catalogue). Les
    // autres codes (disjoncteurs, câbles, compteurs…) sont ignorés.
    if (!charger && !refCodes.length && !knownEans.length) {
      ignored++;
      continue;
    }
    const codeEan = refCodes.map(eanForRefCode).find(Boolean);
    const ref =
      refs.find((r) => refCodes.includes(r.reference)) ||
      (codeEan && refs.find((r) => r.ean === codeEan)) ||
      refs.find((r) => knownEans.includes(r.ean)) ||
      null;
    const roomLead = leadByRoom.get(last.roomId) || null;
    const rooms = [...new Map(list.map((f) => [f.roomId, { roomId: f.roomId, roomName: f.roomName, sentAt: f.sentAt }])).values()];
    rows.push({
      code,
      refLabel: ref ? ref.label : null,
      refCode: refCodes[refCodes.length - 1] || null,
      ean: ref ? ref.ean : knownEans[knownEans.length - 1] || null,
      rooms,
      sentAt: last.sentAt,
      roomId: last.roomId,
      roomName: last.roomName,
      technician: last.senderId ? techByKraaft.get(last.senderId) || null : null,
      roomLead,
      suggestedLead: roomLead ? null : suggest(last.roomName),
      applied: list.every((f) => f.applied),
      charger: charger
        ? { id: charger.id, status: charger.status, model: charger.model, lead: charger.lead, technician: charger.technician }
        : null,
    });
  }
  rows.sort((a, b) => new Date(b.sentAt || 0) - new Date(a.sentAt || 0));

  // Bornes du stock jamais vues dans une conversation Kraaft
  const notSeen = await prisma.charger.findMany({
    where: { status: { in: ["EN_STOCK", "CHEZ_TECHNICIEN"] }, serialNumber: { notIn: codes } },
    select: { id: true, serialNumber: true, model: true, status: true, technician: { select: techSelect } },
    orderBy: { serialNumber: "asc" },
  });
  res.json({ rows, ignored, notSeen, doneAt, started: Boolean(cursor) });
});

// POST /api/stock/kraaft/backfill/apply { items: [{ code, leadId? }] }
// Passe les bornes en INSTALLEE (date et technicien de la photo Kraaft),
// crée celles absentes du stock, corrige leur référence si la photo la donne.
router.post("/kraaft/backfill/apply", async (req, res) => {
  const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: "Aucune borne sélectionnée" });
  const techs = await prisma.technician.findMany({ where: { kraaftUserId: { not: null } } });
  const techByKraaft = new Map(techs.map((t) => [t.kraaftUserId, t]));
  let installed = 0;
  let created = 0;
  let skipped = 0;
  for (const it of items) {
    const code = normalizeSerial(it.code);
    const list = await prisma.kraaftFinding.findMany({ where: { code }, orderBy: { sentAt: "asc" } });
    if (!list.length) continue;
    const last = list[list.length - 1];
    const lead = it.leadId ? await prisma.lead.findUnique({ where: { id: it.leadId } }) : null;
    const refCode = list.map((f) => f.refCode).filter(Boolean).pop() || null;
    const codeEan = eanForRefCode(refCode);
    const eanList = list.map((f) => f.ean).filter(Boolean);
    let ref =
      (refCode && (await prisma.productRef.findUnique({ where: { reference: refCode } }))) ||
      (codeEan && (await prisma.productRef.findUnique({ where: { ean: codeEan } }))) ||
      null;
    for (const e of eanList) if (!ref) ref = await prisma.productRef.findUnique({ where: { ean: e } });
    const exists = await prisma.charger.findUnique({ where: { serialNumber: code }, select: { id: true } });
    if (!exists && !ref && !refCode) {
      skipped++;
      continue; // code qui n'est pas une borne
    }
    const technicianId = (last.senderId && techByKraaft.get(last.senderId)?.id) || null;
    const installedAt = last.sentAt || new Date();
    const note = `Rattrapage Kraaft — photo du ${installedAt.toLocaleDateString("fr-FR")} dans « ${last.roomName || "conversation sans nom"} »`;

    await prisma.$transaction(async (tx) => {
      let charger = await tx.charger.findUnique({ where: { serialNumber: code } });
      if (charger && charger.status === "INSTALLEE" && (!lead || charger.leadId === lead.id)) {
        skipped++;
      } else {
        if (!charger) {
          charger = await tx.charger.create({
            data: {
              serialNumber: code,
              model: ref ? ref.label : `V2C ${refCode}`,
              ean: ref ? ref.ean : null,
              reference: (ref && ref.reference) || refCode,
              status: "INSTALLEE",
              notes: "Créée depuis Kraaft (borne absente du stock)",
            },
          });
          created++;
        }
        await tx.charger.update({
          where: { id: charger.id },
          data: {
            status: "INSTALLEE",
            leadId: lead ? lead.id : charger.leadId,
            technicianId: technicianId || charger.technicianId,
            installedAt,
            ...(ref && charger.ean !== ref.ean ? { ean: ref.ean, reference: ref.reference || charger.reference, model: ref.label } : {}),
          },
        });
        await tx.stockMovement.create({
          data: {
            chargerId: charger.id,
            type: "INSTALLATION",
            leadId: lead ? lead.id : null,
            technicianId: technicianId || charger.technicianId,
            userId: req.user.id,
            source: "KRAAFT",
            notes: note,
          },
        });
        installed++;
      }
      await tx.kraaftFinding.updateMany({ where: { code }, data: { applied: true } });
    });
    // Conversation créée à la main: on la relie au client pour les photos à venir
    if (lead && !lead.kraaftRoomId) {
      const used = await prisma.lead.findFirst({ where: { kraaftRoomId: last.roomId } });
      if (!used) await prisma.lead.update({ where: { id: lead.id }, data: { kraaftRoomId: last.roomId } }).catch(() => {});
    }
  }
  res.json({ installed, created, skipped });
});

router.patch("/kraaft/scans/:id", async (req, res) => {
  const scan = await prisma.kraaftScan.update({ where: { id: req.params.id }, data: { status: "TRAITEE" } }).catch(() => null);
  if (!scan) return res.status(404).json({ error: "Introuvable" });
  res.json(scan);
});

module.exports = router;
