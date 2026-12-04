const express = require("express");
const prisma = require("../lib/prisma");
const { requireAuth, requireRole } = require("../middleware/auth");
const {
  sendLeadConfirmation,
  sendInternalNewLeadNotif,
  sendPaymentLinkEmail,
} = require("../integrations/brevo");
const { sendMetaConversionEvent } = require("../integrations/metaConversions");
const { createPaymentOrder } = require("../integrations/revolut");
const { isGmailSendConfigured } = require("../integrations/gmailSend");
const { ensureRoomForLead } = require("../integrations/kraaft");
const { findChargerBySerial } = require("../lib/chargerLookup");

const router = express.Router();
router.use(requireAuth);

const VALID_STATUSES = ["NOUVEAU", "CONTACTE", "DEVIS_ENVOYE", "EN_ATTENTE", "SIGNE", "PERDU"];

// GET /api/leads?status=&source=&q=
router.get("/", async (req, res) => {
  const { status, source, q, unassignedOnly } = req.query;
  const filters = [];
  if (status) filters.push({ status });
  if (source) filters.push({ source });
  // Phase 2: un commercial ne voit que ses propres leads assignés.
  // L'admin (Julien) voit tout, y compris les leads d'Angélique/Ilham.
  if (req.user.role === "COMMERCIAL") {
    filters.push({ assignedToId: req.user.id });
  }
  if (unassignedOnly === "true") {
    filters.push({ assignedToId: null });
  }
  if (q) {
    filters.push({
      OR: [
        { firstName: { contains: q, mode: "insensitive" } },
        { lastName: { contains: q, mode: "insensitive" } },
        { email: { contains: q, mode: "insensitive" } },
        { postalCode: { contains: q } },
      ],
    });
  }
  // Numéro de téléphone non vérifié (Twilio, simulateur connectndrive.fr
  // uniquement — voir schema.prisma): ces leads sont retirés du pipeline
  // normal et n'apparaissent que dans GET /api/leads/unverified, pour ne
  // pas mélanger les suspicions de spam avec les leads Webflow/Meta/manuels
  // qui restent, eux, toujours considérés comme vérifiés.
  filters.push({ NOT: { AND: [{ source: "SIMULATEUR" }, { phoneVerified: false }] } });

  const leads = await prisma.lead.findMany({
    where: { AND: filters },
    orderBy: { updatedAt: "desc" },
    include: { quotes: true, assignedTo: true },
  });
  res.json(leads);
});

// GET /api/leads/unverified — leads simulateur avec numéro de téléphone non
// vérifié par SMS (suspicion de spam), réservé à l'admin. Ces leads sont
// exclus du pipeline normal (voir GET /) mais restent consultables ici pour
// vérification manuelle (voir PATCH /:id avec { phoneVerified: true }).
// Un lead déclaré spam (statut PERDU, voir PATCH /:id/status) sort de cette
// liste — il reste tracé en base mais n'a plus besoin d'être traité.
router.get("/unverified", requireRole("ADMIN"), async (req, res) => {
  const leads = await prisma.lead.findMany({
    where: { source: "SIMULATEUR", phoneVerified: false, status: { not: "PERDU" } },
    orderBy: { createdAt: "desc" },
    include: { quotes: true, assignedTo: true },
  });
  res.json(leads);
});

// GET /api/leads/export/csv — export complet (admin uniquement)
router.get("/export/csv", requireRole("ADMIN"), async (req, res) => {
  const leads = await prisma.lead.findMany({
    orderBy: { createdAt: "desc" },
    include: { quotes: true, assignedTo: true },
  });

  const escape = (v) => {
    if (v === null || v === undefined) return "";
    const s = String(v).replace(/"/g, '""');
    return /[",\n]/.test(s) ? `"${s}"` : s;
  };

  const header = [
    "Prénom", "Nom", "Email", "Téléphone", "Téléphone vérifié", "Adresse", "Code postal", "Ville",
    "Source", "Provenance (détail)", "Client pro", "Statut", "Commercial assigné", "Montant devis", "Notes", "Créé le",
  ];
  const rows = leads.map((l) => [
    l.firstName, l.lastName, l.email, l.phone, l.phoneVerified ? "Oui" : "Non (suspicion de spam)",
    l.address, l.postalCode, l.city,
    l.source, l.sourceDetail || "", l.isProfessional ? "Oui" : "Non", l.status,
    l.assignedTo ? `${l.assignedTo.firstName} ${l.assignedTo.lastName}` : "",
    l.quotes[0] ? Number(l.quotes[0].amount) : "",
    l.notesText, l.createdAt.toISOString(),
  ]);

  const csv = [header, ...rows].map((r) => r.map(escape).join(",")).join("\n");

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="leads-connect-drive-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send("﻿" + csv); // BOM pour un affichage correct des accents dans Excel
});

// GET /api/leads/backfill-signed-at — à usage unique (admin uniquement):
// renseigne signedAt pour les leads déjà signés avant l'ajout du suivi par
// mois, à partir de la date du dernier passage en statut SIGNE dans
// l'historique. Sans effet sur les leads qui ont déjà une valeur.
router.get("/backfill-signed-at", requireRole("ADMIN"), async (req, res) => {
  const leads = await prisma.lead.findMany({
    where: { status: "SIGNE", signedAt: null },
    include: {
      statusHistory: { where: { toStatus: "SIGNE" }, orderBy: { changedAt: "desc" }, take: 1 },
    },
  });

  let updated = 0;
  for (const lead of leads) {
    const signedAt = lead.statusHistory[0]?.changedAt || lead.updatedAt;
    await prisma.lead.update({ where: { id: lead.id }, data: { signedAt } });
    updated += 1;
  }

  res.json({ ok: true, updated });
});

// Réduit un numéro saisi à la partie significative pour la comparaison,
// quel que soit le format enregistré en base ou tapé au téléphone:
// "06 58 48 47 70", "+33 6 58 48 47 70", "0033658484770", "+212 6..." etc.
// Les numéros FR et MA ont 9 chiffres significatifs après l'indicatif / le 0:
// on garde donc les 9 derniers chiffres. Pour une saisie partielle (< 9
// chiffres), on retire seulement le 0 initial pour matcher aussi les
// numéros enregistrés au format international.
function phoneSearchKey(input) {
  const digits = String(input || "").replace(/\D/g, "");
  if (digits.length >= 9) return digits.slice(-9);
  return digits.replace(/^0+/, "");
}

// GET /api/leads/search?q= — recherche rapide (barre de recherche du haut),
// typiquement quand un client appelle: par numéro de téléphone (tous
// formats), nom, prénom, email, société ou code postal. Contrairement au
// pipeline, inclut tous les statuts (Perdu compris) et les numéros non
// vérifiés, pour toujours retrouver un lead existant et éviter les doublons.
// Un commercial ne voit que ses propres leads (même règle que GET /).
router.get("/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.json([]);

  const or = [];
  const phoneKey = phoneSearchKey(q);
  const looksLikePhone = /^[\d\s+().\-/]+$/.test(q);

  if (looksLikePhone && phoneKey.length >= 4) {
    // Comparaison sur les chiffres seuls du numéro enregistré (espaces,
    // points, "+33" ignorés) — impossible avec un simple "contains" Prisma.
    const rows = await prisma.$queryRaw`
      SELECT id FROM "Lead"
      WHERE regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ${"%" + phoneKey + "%"}
      LIMIT 50`;
    if (rows.length) or.push({ id: { in: rows.map((r) => r.id) } });
  }

  if (!looksLikePhone) {
    // Recherche texte: chaque mot doit apparaître dans au moins un champ,
    // pour que "jean dupont" trouve prénom + nom.
    const words = q.split(/\s+/).filter(Boolean);
    or.push({
      AND: words.map((w) => ({
        OR: [
          { firstName: { contains: w, mode: "insensitive" } },
          { lastName: { contains: w, mode: "insensitive" } },
          { email: { contains: w, mode: "insensitive" } },
          { company: { contains: w, mode: "insensitive" } },
          { city: { contains: w, mode: "insensitive" } },
        ],
      })),
    });
  } else if (/^\d{5}$/.test(q)) {
    or.push({ postalCode: q });
  }

  if (!or.length) return res.json([]);

  const filters = [{ OR: or }];
  if (req.user.role === "COMMERCIAL") filters.push({ assignedToId: req.user.id });

  const leads = await prisma.lead.findMany({
    where: { AND: filters },
    orderBy: { updatedAt: "desc" },
    take: 15,
    select: {
      id: true, firstName: true, lastName: true, email: true, phone: true,
      company: true, city: true, postalCode: true, status: true, source: true,
      phoneVerified: true, updatedAt: true,
      assignedTo: { select: { firstName: true, lastName: true } },
    },
  });
  res.json(leads);
});

// GET /api/leads/:id (fiche contact complète)
router.get("/:id", async (req, res) => {
  const lead = await prisma.lead.findUnique({
    where: { id: req.params.id },
    include: {
      statusHistory: { orderBy: { changedAt: "asc" } },
      quotes: { orderBy: { sentAt: "desc" } },
      emailLogs: { orderBy: { sentAt: "desc" } },
      notes: { orderBy: { createdAt: "desc" } },
      calls: { orderBy: { callAt: "desc" } },
      assignedTo: true,
      installTechnician: { select: { id: true, firstName: true, lastName: true } },
      chargers: { select: { id: true, serialNumber: true, model: true, reference: true, installedAt: true } },
      depositSentBy: { select: { id: true, firstName: true } },
      balanceSentBy: { select: { id: true, firstName: true } },
      extraSentBy: { select: { id: true, firstName: true } },
    },
  });
  if (!lead) return res.status(404).json({ error: "Lead introuvable" });
  res.json(lead);
});

// POST /api/leads  (création manuelle, ou appelée par les intégrations Webflow/Meta)
router.post("/", async (req, res) => {
  const {
    firstName, lastName, email, phone,
    address, postalCode, city,
    source = "MANUEL", sourceDetail, isProfessional, company, notesText, assignedToId,
    // Import de leads déjà reçus ailleurs: date d'origine, et pas d'email
    // automatique au client (il a déjà été contacté).
    createdAt, skipNotifications,
  } = req.body;

  if (!email) return res.status(400).json({ error: "Email requis" });

  const lead = await prisma.lead.create({
    data: {
      firstName, lastName, email, phone,
      address, postalCode, city,
      source, sourceDetail: sourceDetail || null, isProfessional: Boolean(isProfessional),
      company: company || null,
      ...(createdAt ? { createdAt: new Date(createdAt) } : {}),
      notesText, assignedToId,
      status: "NOUVEAU",
      statusHistory: {
        create: { toStatus: "NOUVEAU", changedBy: req.user?.email || "system" },
      },
    },
    include: { assignedTo: true },
  });

  // Automatisations Brevo déclenchées à la création (§5 cahier des charges)
  // Si un commercial est assigné, l'email de confirmation est personnalisé
  // à son nom (voir integrations/brevo.js).
  if (!skipNotifications) {
    try {
      await sendLeadConfirmation(lead, lead.assignedTo);
      await sendInternalNewLeadNotif(lead, lead.assignedTo);
    } catch (err) {
      console.error("[Brevo] échec envoi email création lead:", err.message);
    }

    try {
      await sendMetaConversionEvent("Lead", lead);
    } catch (err) {
      console.error("[MetaCAPI] échec envoi événement création lead:", err.message);
    }
  }

  res.status(201).json(lead);
});

// PATCH /api/leads/:id  (édition des infos)
router.patch("/:id", async (req, res) => {
  const {
    firstName, lastName, email, phone, address, postalCode, city,
    sourceDetail, isProfessional, company, notesText, assignedToId,
    technicalVisitStatus, technicalVisitDate, technicalVisitSlots,
    callbackRequested, callbackDate, photosStatus,
    installationStatus, installationDate,
    phoneVerified, installTechnicianId,
  } = req.body;

  const before = await prisma.lead.findUnique({ where: { id: req.params.id } });
  if (!before) return res.status(404).json({ error: "Lead introuvable" });

  // Une fois le lead signé, l'assignation est verrouillée (on ne change plus
  // le commercial qui a conclu la vente).
  if (before.status === "SIGNE" && assignedToId !== undefined && assignedToId !== before.assignedToId) {
    return res.status(400).json({ error: "Impossible de réassigner un lead déjà signé" });
  }

  const isNewAssignment = assignedToId !== undefined && assignedToId !== before?.assignedToId && assignedToId;

  // --- Section "Rappels": horodatage automatique sur les transitions ---
  const rappelData = {};
  if (technicalVisitStatus !== undefined) {
    rappelData.technicalVisitStatus = technicalVisitStatus;
  }
  if (technicalVisitDate !== undefined) {
    rappelData.technicalVisitDate = technicalVisitDate ? new Date(technicalVisitDate) : null;
    // Nouvelle date (ou date effacée) -> on autorise à nouveau le rappel J-2.
    if (technicalVisitDate !== before.technicalVisitDate?.toISOString()) {
      rappelData.technicalVisitReminderSentAt = null;
    }
  }
  if (technicalVisitSlots !== undefined) {
    rappelData.technicalVisitSlots = technicalVisitSlots || null;
  }
  if (callbackRequested !== undefined) {
    rappelData.callbackRequested = Boolean(callbackRequested);
    if (callbackRequested && !before.callbackRequested) {
      rappelData.callbackRequestedAt = new Date();
    }
    if (!callbackRequested) {
      rappelData.callbackRequestedAt = null;
      rappelData.callbackDate = null; // plus de rappel -> plus de date prévue
    }
  }
  if (callbackDate !== undefined && callbackRequested !== false) {
    rappelData.callbackDate = callbackDate ? new Date(callbackDate) : null;
  }
  if (photosStatus !== undefined) {
    rappelData.photosStatus = photosStatus;
    if (photosStatus === "EN_ATTENTE" && before.photosStatus !== "EN_ATTENTE") {
      rappelData.photosRequestedAt = new Date();
      rappelData.photosReminderSentAt = null; // nouveau cycle de relance
    }
    if (photosStatus === "RECUES" || photosStatus === "NON_DEMANDEES") {
      rappelData.photosRequestedAt = photosStatus === "NON_DEMANDEES" ? null : before.photosRequestedAt;
      rappelData.photosReminderSentAt = null;
    }
  }
  if (installationStatus !== undefined) {
    rappelData.installationStatus = installationStatus;
  }
  if (installTechnicianId !== undefined) {
    rappelData.installTechnicianId = installTechnicianId || null;
  }
  if (installationDate !== undefined) {
    rappelData.installationDate = installationDate ? new Date(installationDate) : null;
    // Nouvelle date (ou date effacée) -> on autorise à nouveau le rappel J-2.
    if (installationDate !== before.installationDate?.toISOString()) {
      rappelData.installationReminderSentAt = null;
    }
  }
  // Vérification manuelle d'un numéro par l'admin depuis la section "Numéros
  // non vérifiés": fait ressortir le lead du côté du pipeline normal.
  if (phoneVerified !== undefined) {
    rappelData.phoneVerified = Boolean(phoneVerified);
    if (phoneVerified && !before.phoneVerifiedAt) {
      rappelData.phoneVerifiedAt = new Date();
    }
  }

  const lead = await prisma.lead.update({
    where: { id: req.params.id },
    data: {
      firstName, lastName, email, phone, address, postalCode, city,
      ...(sourceDetail !== undefined ? { sourceDetail: sourceDetail || null } : {}),
      ...(isProfessional !== undefined ? { isProfessional: Boolean(isProfessional) } : {}),
      ...(company !== undefined ? { company: company || null } : {}),
      notesText, assignedToId,
      ...rappelData,
    },
    include: { assignedTo: true },
  });

  // Installation programmée + technicien choisi -> conversation Kraaft du
  // chantier créée automatiquement, technicien ajouté (voir integrations/kraaft.js).
  if (
    (installationStatus !== undefined || installTechnicianId !== undefined) &&
    lead.installationStatus === "PROGRAMMEE" &&
    lead.installTechnicianId
  ) {
    await ensureRoomForLead(lead.id);
  }

  // Quand un lead est assigné (ou réassigné) à un commercial, il reçoit un
  // email de prise en charge personnalisé, envoyé depuis l'adresse du commercial.
  if (isNewAssignment && lead.email) {
    try {
      await sendLeadConfirmation(lead, lead.assignedTo);
    } catch (err) {
      console.error("[Brevo] échec envoi email assignation:", err.message);
    }
  }

  res.json(lead);
});

// ---------------------------------------------------------------------------
// Client installé: rattache la borne posée (par son numéro de série) à la
// fiche. Complète / remplace la photo Kraaft quand elle n'a pas pu être lue.
// ---------------------------------------------------------------------------
// POST /api/leads/:id/installed { serialNumber, installedAt?, confirmFuzzy? }
router.post("/:id/installed", async (req, res) => {
  const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
  if (!lead) return res.status(404).json({ error: "Lead introuvable" });
  const { serialNumber, installedAt, confirmFuzzy } = req.body || {};
  if (!serialNumber || !String(serialNumber).trim()) return res.status(400).json({ error: "Numéro de série requis" });

  const { serial, charger, fuzzy, ambiguous } = await findChargerBySerial(prisma, serialNumber);
  if (!charger) {
    return res.status(404).json({
      error: ambiguous
        ? `Plusieurs bornes ressemblent à ${serial} (${ambiguous.join(", ")}) : tapez le numéro exact`
        : `Aucune borne ${serial} dans le stock — vérifiez le numéro ou faites d'abord la réception`,
    });
  }
  // Numéro proche mais pas identique: on demande confirmation avant de rattacher
  if (fuzzy && !confirmFuzzy) {
    return res.status(409).json({
      error: `Le stock contient ${charger.serialNumber} (vous avez tapé ${serial}). Confirmer qu'il s'agit de cette borne ?`,
      suggestion: charger.serialNumber,
    });
  }
  if (charger.status === "INSTALLEE" && charger.leadId && charger.leadId !== lead.id) {
    const other = await prisma.lead.findUnique({ where: { id: charger.leadId }, select: { firstName: true, lastName: true, company: true } });
    const name = other ? [other.company, `${other.firstName || ""} ${other.lastName || ""}`.trim()].filter(Boolean).join(" – ") : "un autre client";
    return res.status(409).json({ error: `La borne ${charger.serialNumber} est déjà enregistrée comme installée chez ${name}` });
  }

  const when = installedAt ? new Date(installedAt) : new Date();
  const technicianId = lead.installTechnicianId || charger.technicianId || null;
  await prisma.$transaction([
    prisma.charger.update({
      where: { id: charger.id },
      data: { status: "INSTALLEE", leadId: lead.id, technicianId, installedAt: when },
    }),
    prisma.stockMovement.create({
      data: {
        chargerId: charger.id,
        type: "INSTALLATION",
        leadId: lead.id,
        technicianId,
        userId: req.user.id,
        source: "CRM",
        notes: "Client marqué installé depuis la fiche client",
      },
    }),
    prisma.lead.update({ where: { id: lead.id }, data: { installationStatus: "INSTALLEE" } }),
  ]);
  res.json({ ok: true, serialNumber: charger.serialNumber, model: charger.model });
});

// DELETE /api/leads/:id/chargers/:chargerId — erreur de saisie: la borne
// repart là où elle était (chez le technicien si connu, sinon en stock).
router.delete("/:id/chargers/:chargerId", async (req, res) => {
  const charger = await prisma.charger.findUnique({ where: { id: req.params.chargerId } });
  if (!charger || charger.leadId !== req.params.id) return res.status(404).json({ error: "Borne introuvable sur cette fiche" });
  const back = charger.technicianId ? "CHEZ_TECHNICIEN" : "EN_STOCK";
  await prisma.$transaction(async (tx) => {
    await tx.charger.update({ where: { id: charger.id }, data: { status: back, leadId: null, installedAt: null } });
    await tx.stockMovement.create({
      data: {
        chargerId: charger.id,
        type: "CORRECTION",
        leadId: req.params.id,
        userId: req.user.id,
        source: "CRM",
        notes: "Borne retirée de la fiche client (erreur de saisie)",
      },
    });
    const left = await tx.charger.count({ where: { leadId: req.params.id, status: "INSTALLEE" } });
    if (!left) await tx.lead.update({ where: { id: req.params.id }, data: { installationStatus: "PROGRAMMEE" } });
  });
  res.json({ ok: true });
});

// DELETE /api/leads/:id  (suppression définitive — réservée à l'admin)
router.delete("/:id", requireRole("ADMIN"), async (req, res) => {
  const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
  if (!lead) return res.status(404).json({ error: "Lead introuvable" });

  await prisma.lead.delete({ where: { id: req.params.id } });
  res.status(204).send();
});

// PATCH /api/leads/:id/status  (déplacement dans le pipeline kanban)
router.patch("/:id/status", async (req, res) => {
  const { status, onHoldReason, onHoldUntil } = req.body;
  if (!VALID_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Statut invalide. Valeurs possibles: ${VALID_STATUSES.join(", ")}` });
  }

  const current = await prisma.lead.findUnique({ where: { id: req.params.id } });
  if (!current) return res.status(404).json({ error: "Lead introuvable" });

  const lead = await prisma.lead.update({
    where: { id: req.params.id },
    data: {
      status,
      // Horodatage du mois de signature (objectifs commerciaux, voir
      // section "Signé" du pipeline): posé à l'entrée dans SIGNE, effacé
      // si le lead en ressort (ex: erreur, réouverture du dossier).
      ...(status === "SIGNE" && current.status !== "SIGNE" ? { signedAt: new Date() } : {}),
      ...(status !== "SIGNE" && current.status === "SIGNE" ? { signedAt: null } : {}),
      // Projet en attente : on mémorise le motif et la date de reprise. Si une
      // date est donnée, le lead remonte dans "Clients à rappeler" (Rappels)
      // à cette date. Les relances devis s'arrêtent d'elles-mêmes (le job ne
      // traite que DEVIS_ENVOYE). Repasser en DEVIS_ENVOYE relance une
      // séquence complète.
      ...(status === "EN_ATTENTE"
        ? {
            onHoldReason: onHoldReason !== undefined ? (onHoldReason || null) : current.onHoldReason,
            onHoldUntil: onHoldUntil !== undefined ? (onHoldUntil ? new Date(onHoldUntil) : null) : current.onHoldUntil,
            onHoldAt: current.status === "EN_ATTENTE" ? current.onHoldAt : new Date(),
            ...(onHoldUntil
              ? {
                  callbackRequested: true,
                  callbackRequestedAt: current.callbackRequestedAt || new Date(),
                  callbackDate: new Date(onHoldUntil),
                }
              : {}),
          }
        : {}),
      ...(status !== "EN_ATTENTE" && current.status === "EN_ATTENTE"
        ? { onHoldReason: null, onHoldUntil: null, onHoldAt: null }
        : {}),
      // (Re)démarre la séquence de relance devis à l'entrée en DEVIS_ENVOYE.
      ...(status === "DEVIS_ENVOYE" && current.status !== "DEVIS_ENVOYE"
        ? { quoteFollowupStartedAt: new Date(), quoteFollowupStep: 0, quoteFollowupLastAt: null }
        : {}),
      statusHistory: {
        create: {
          fromStatus: current.status,
          toStatus: status,
          changedBy: req.user?.email || "system",
        },
      },
    },
    include: { assignedTo: true, quotes: { orderBy: { sentAt: "desc" } } },
  });

  // Automatisation "Bienvenue chez Connect & Drive — prochaines étapes"
  // désactivée sur demande: plus d'email envoyé automatiquement au passage
  // en statut SIGNE.

  // Signal le plus précieux pour Meta: un lead qui devient un vrai client.
  // On envoie la valeur réelle (devis accepté, sinon prix estimé du
  // simulateur) pour que l'algorithme optimise vers ce type de profil.
  if (status === "SIGNE" && current.status !== "SIGNE") {
    const acceptedQuote = lead.quotes.find((q) => q.status === "ACCEPTE") || lead.quotes[0];
    const value = acceptedQuote ? Number(acceptedQuote.amount) : (lead.estimatedPrice ? Number(lead.estimatedPrice) : undefined);
    try {
      await sendMetaConversionEvent("Purchase", lead, value ? { value, currency: "EUR" } : {});
    } catch (err) {
      console.error("[MetaCAPI] échec envoi événement signature:", err.message);
    }
  }

  // Signal intermédiaire pour Meta: le devis a été envoyé. Plus fréquent que
  // la signature (donc assez de volume pour que Meta optimise dessus) tout en
  // restant bien plus qualifié qu'un simple remplissage du simulateur.
  // Envoyé à l'entrée dans DEVIS_ENVOYE seulement; l'event_id est stable par
  // lead (voir metaConversions.js), donc un retour en arrière puis un nouveau
  // passage ne sera pas compté deux fois par Meta.
  if (status === "DEVIS_ENVOYE" && current.status !== "DEVIS_ENVOYE") {
    const latestQuote = lead.quotes[0];
    const value = latestQuote ? Number(latestQuote.amount) : (lead.estimatedPrice ? Number(lead.estimatedPrice) : undefined);
    try {
      await sendMetaConversionEvent("QuoteSent", lead, value ? { value, currency: "EUR" } : {});
    } catch (err) {
      console.error("[MetaCAPI] échec envoi événement devis envoyé:", err.message);
    }
  }

  res.json(lead);
});

// POST /api/leads/:id/notes
router.post("/:id/notes", async (req, res) => {
  const note = await prisma.note.create({
    data: {
      leadId: req.params.id,
      content: req.body.content,
      authorId: req.user?.id,
    },
  });
  res.status(201).json(note);
});

// POST /api/leads/:id/calls
router.post("/:id/calls", async (req, res) => {
  const call = await prisma.callLog.create({
    data: {
      leadId: req.params.id,
      summary: req.body.summary,
      userId: req.user?.id,
    },
  });
  res.status(201).json(call);
});

// ---------------------------------------------------------------------------
// Paiements (acompte / solde) — création de lien de paiement Revolut
// ---------------------------------------------------------------------------
// Crée (ou recrée) le lien de paiement d'acompte ou de solde pour un lead, et
// l'enregistre sur le lead pour traçabilité (qui l'a envoyé, quand, montant).
// Le rapprochement automatique du paiement se fait via le webhook Revolut
// (voir routes/webhooks.js) grâce à la référence interne posée à la création
// de l'Order — pas besoin de l'email du client.
// Les 3 types de lien: acompte, solde, prestation complémentaire (extra).
const PAYMENT_KINDS = {
  deposit: { prefix: "deposit", ref: "DEPOSIT", label: "Acompte" },
  balance: { prefix: "balance", ref: "SOLDE", label: "Solde" },
  extra: { prefix: "extra", ref: "EXTRA", label: "Prestation complémentaire" },
};

async function createLeadPaymentLink(req, res, kind) {
  const cfg = PAYMENT_KINDS[kind];
  const { amount } = req.body;
  const amountNum = Number(amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    return res.status(400).json({ error: "Montant invalide" });
  }
  const label = String(req.body.label || "").trim().slice(0, 120);
  if (kind === "extra" && !label) {
    return res.status(400).json({ error: "Précisez la nature de la prestation" });
  }

  const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
  if (!lead) return res.status(404).json({ error: "Lead introuvable" });

  const reference = `${lead.id}-${cfg.ref}`;
  const clientName = `${lead.firstName || ""} ${lead.lastName || ""}`.trim() || undefined;
  const nature = kind === "extra" ? label : cfg.label;

  let order;
  try {
    order = await createPaymentOrder({
      amount: amountNum,
      reference,
      description: `Connect & Drive — ${nature} — ${clientName || lead.email}`,
      customerEmail: lead.email,
      customerName: clientName,
    });
  } catch (err) {
    console.error("[Revolut] échec création lien de paiement:", err.message);
    return res.status(502).json({ error: "Échec de la création du lien de paiement Revolut" });
  }

  const p = cfg.prefix;
  const data = {
    [`${p}Amount`]: amountNum,
    [`${p}Status`]: "ENVOYE",
    [`${p}OrderId`]: order.orderId,
    [`${p}PaymentLink`]: order.checkoutUrl,
    [`${p}SentAt`]: new Date(),
    [`${p}SentById`]: req.user?.id,
    [`${p}PaidAt`]: null,
  };
  if (kind === "extra") data.extraLabel = label;

  const updated = await prisma.lead.update({
    where: { id: lead.id },
    data,
    include: { assignedTo: true, depositSentBy: true, balanceSentBy: true, extraSentBy: true },
  });

  res.status(201).json(updated);
}

// POST /api/leads/:id/payments/deposit  { amount }
router.post("/:id/payments/deposit", async (req, res) => {
  await createLeadPaymentLink(req, res, "deposit");
});

// POST /api/leads/:id/payments/balance  { amount }
router.post("/:id/payments/balance", async (req, res) => {
  await createLeadPaymentLink(req, res, "balance");
});

// POST /api/leads/:id/payments/extra  { amount, label }
// Prestation complémentaire après installation (mise à la terre, tableau…).
router.post("/:id/payments/extra", async (req, res) => {
  await createLeadPaymentLink(req, res, "extra");
});

// POST /api/leads/:id/payments/:kind/send-email — envoie au client le lien
// de paiement déjà généré (acompte ou solde), toujours depuis
// connectanddrivefr@gmail.com (pas Brevo : lien Revolut sans redirection),
// commercial assigné en copie.
router.post("/:id/payments/:kind/send-email", async (req, res) => {
  const { kind } = req.params;
  if (!PAYMENT_KINDS[kind]) {
    return res.status(400).json({ error: "Type de paiement invalide" });
  }
  const lead = await prisma.lead.findUnique({ where: { id: req.params.id }, include: { assignedTo: true } });
  if (!lead) return res.status(404).json({ error: "Lead introuvable" });
  if (!lead.email) return res.status(400).json({ error: "Ce client n'a pas d'adresse email" });

  const p = PAYMENT_KINDS[kind].prefix;
  const link = lead[`${p}PaymentLink`];
  const amount = lead[`${p}Amount`];
  if (!link) return res.status(400).json({ error: "Générez d'abord le lien de paiement" });
  if (!isGmailSendConfigured()) {
    return res.status(503).json({ error: "Envoi Gmail non configuré — email non envoyé" });
  }

  try {
    await sendPaymentLinkEmail(kind, lead, lead.assignedTo || null, amount, link);
  } catch (err) {
    console.error("[Brevo] échec envoi lien de paiement:", err.message);
    return res.status(502).json({ error: `Échec de l'envoi de l'email : ${err.message}` });
  }
  res.json({ ok: true, to: lead.email });
});

module.exports = router;
