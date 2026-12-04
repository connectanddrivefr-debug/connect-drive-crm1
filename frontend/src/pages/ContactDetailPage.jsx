import { useEffect, useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { api, getCurrentUser } from "../api/client";
import OnHoldModal from "../components/OnHoldModal";
import { MailIcon, PhoneIcon, WhatsAppIcon } from "../components/Icons";
import { urgencyOf, whatsAppUrl } from "../lib/contact";

const STATUS_LABELS = {
  NOUVEAU: "Nouveau",
  CONTACTE: "Contacté",
  DEVIS_ENVOYE: "Devis envoyé",
  EN_ATTENTE: "En attente",
  SIGNE: "Signé",
  PERDU: "Perdu",
};

// Suggestions courantes pour la provenance manuelle — l'utilisateur peut
// aussi taper une valeur libre non listée ici.
const SOURCE_DETAIL_SUGGESTIONS = [
  "V2C", "Facebook", "Bouche à oreille", "Salon / événement", "Ancien client", "Parrainage",
];

const VISIT_STATUS_LABELS = {
  NON_PROGRAMMEE: "Aucune visite en cours",
  A_PROGRAMMER: "À programmer",
  PROGRAMMEE: "Programmée",
};

const PHOTOS_STATUS_LABELS = {
  NON_DEMANDEES: "Non demandées",
  EN_ATTENTE: "En attente du client",
  RECUES: "Reçues",
};

const INSTALLATION_STATUS_LABELS = {
  NON_PROGRAMMEE: "Aucune installation en cours",
  PROGRAMMEE: "Programmée",
  INSTALLEE: "Client installé",
};

function todayLocal() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// "2026-09-20T14:30:00.000Z" -> "2026-09-20T14:30" (format attendu par <input type="datetime-local">)
function toDatetimeLocal(isoString) {
  if (!isoString) return "";
  const d = new Date(isoString);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const PRODUCTS = [
  { value: "V2C_TRYDAN", label: "V2C Trydan" },
  { value: "SMAPPEE_EV_WALL", label: "Smappee EV Wall" },
  { value: "AUTRE", label: "Autre" },
];

// Libellés lisibles pour les clés du simulateur de devis (connectndrive.fr)
const ANSWER_KEY_LABELS = {
  lieu: "Lieu",
  voiture: "Véhicule électrique",
  phase: "Alimentation",
  borne: "Borne choisie",
  cable: "Câble",
  distance: "Distance câble",
  quand: "Délai souhaité",
};

// "des-que-possible" → "Des que possible"
function humanize(value) {
  const text = String(value).replace(/[-_]/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Affiche joliment les notes initiales d'un lead. Reconnaît le format
// "Réponses simulateur:\n{...json...}" (envoyé par connectndrive.fr) et le
// transforme en petites étiquettes lisibles ; sinon affiche le texte brut.
function renderNotes(notesText) {
  const blocks = notesText.split("\n\n");
  return (
    <div className="notes-box">
      {blocks.map((block, i) => {
        const match = block.match(/^Réponses simulateur:\n([\s\S]+)$/);
        if (match) {
          try {
            const data = JSON.parse(match[1]);
            return (
              <div key={i} className="notes-answers">
                {Object.entries(data).map(([k, v]) => (
                  <span key={k} className="notes-chip">
                    <strong>{ANSWER_KEY_LABELS[k] || humanize(k)}:</strong> {humanize(v)}
                  </span>
                ))}
              </div>
            );
          } catch {
            // JSON non valide: on retombe sur l'affichage brut ci-dessous
          }
        }
        return <p key={i} className="notes-line">{block}</p>;
      })}
    </div>
  );
}

export default function ContactDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [lead, setLead] = useState(null);
  const [noteText, setNoteText] = useState("");
  const [callText, setCallText] = useState("");
  const [quoteForm, setQuoteForm] = useState({ product: "V2C_TRYDAN", amount: "" });
  // Édition en ligne d'un devis existant : { id, product, amount } ou null
  const [editingQuote, setEditingQuote] = useState(null);
  const [users, setUsers] = useState(null); // null = pas encore chargé / pas admin
  const [editingAddress, setEditingAddress] = useState(false);
  const [addressForm, setAddressForm] = useState({ address: "", postalCode: "", city: "" });
  const [editingOrigin, setEditingOrigin] = useState(false);
  const [originForm, setOriginForm] = useState({ sourceDetail: "", isProfessional: false, company: "" });
  const [visitSlots, setVisitSlots] = useState("");
  const [visitDate, setVisitDate] = useState("");
  const [installationDate, setInstallationDate] = useState("");
  const [callbackDate, setCallbackDate] = useState("");
  const [showOnHold, setShowOnHold] = useState(false);
  const [depositAmountInput, setDepositAmountInput] = useState("");
  const [balanceAmountInput, setBalanceAmountInput] = useState("");
  const [extraAmountInput, setExtraAmountInput] = useState("");
  const [extraLabelInput, setExtraLabelInput] = useState("");
  const [paymentLoading, setPaymentLoading] = useState(null); // "deposit" | "balance" | null
  const [technicians, setTechnicians] = useState([]);
  const [techSaving, setTechSaving] = useState(false);
  // Section "Client installé": n° de série de la borne posée
  const [installSerial, setInstallSerial] = useState("");
  const [installDay, setInstallDay] = useState(todayLocal());
  const [installMsg, setInstallMsg] = useState(null); // { type: "ok" | "error", text }
  const [installSaving, setInstallSaving] = useState(false);

  async function load() {
    const data = await api.getLead(id);
    setLead(data);
  }

  useEffect(() => {
    load();
    // Échoue silencieusement si l'utilisateur n'est pas admin (403) —
    // le sélecteur d'assignation reste simplement caché dans ce cas.
    api.getUsers().then(setUsers).catch(() => setUsers(null));
    api.getInstallTechnicians().then(setTechnicians).catch(() => setTechnicians([]));
  }, [id]);

  useEffect(() => {
    if (!lead) return;
    setVisitSlots(lead.technicalVisitSlots || "");
    setVisitDate(toDatetimeLocal(lead.technicalVisitDate));
    setInstallationDate(toDatetimeLocal(lead.installationDate));
    setCallbackDate(toDatetimeLocal(lead.callbackDate));
  }, [lead?.id, lead?.technicalVisitSlots, lead?.technicalVisitDate, lead?.installationDate, lead?.callbackDate]);

  async function changeVisitStatus(status) {
    await api.updateLead(id, { technicalVisitStatus: status });
    load();
  }

  async function saveVisitSlots(e) {
    e.preventDefault();
    await api.updateLead(id, { technicalVisitSlots: visitSlots.trim() || null });
    load();
  }

  async function saveVisitDate(e) {
    e.preventDefault();
    await api.updateLead(id, { technicalVisitDate: visitDate ? new Date(visitDate).toISOString() : null });
    load();
  }

  async function toggleCallback(checked) {
    await api.updateLead(id, { callbackRequested: checked });
    load();
  }

  async function saveCallbackDate(e) {
    e.preventDefault();
    await api.updateLead(id, { callbackDate: callbackDate ? new Date(callbackDate).toISOString() : null });
    load();
  }

  async function changePhotosStatus(status) {
    await api.updateLead(id, { photosStatus: status });
    load();
  }

  async function changeInstallationStatus(status) {
    await api.updateLead(id, { installationStatus: status });
    load();
  }

  // Technicien en charge: déclenche la création de la conversation Kraaft
  // du chantier (si l'installation est programmée) et l'ajout du technicien.
  async function changeInstallTechnician(technicianId) {
    setTechSaving(true);
    try {
      await api.updateLead(id, { installTechnicianId: technicianId || null });
      await load();
    } finally {
      setTechSaving(false);
    }
  }

  async function submitInstalled(e, confirmFuzzy = false, serialOverride = null) {
    if (e) e.preventDefault();
    const serialNumber = (serialOverride || installSerial).trim();
    if (!serialNumber) return;
    setInstallSaving(true);
    setInstallMsg(null);
    try {
      const r = await api.markLeadInstalled(id, {
        serialNumber,
        installedAt: installDay ? new Date(`${installDay}T12:00:00`).toISOString() : null,
        confirmFuzzy,
      });
      setInstallSerial("");
      setInstallMsg({ type: "ok", text: `Borne ${r.serialNumber} rattachée — client installé` });
      await load();
    } catch (err) {
      // Numéro proche d'une borne du stock (O/0, I/1…): on propose la correction
      if (err.details && err.details.suggestion && !confirmFuzzy) {
        if (window.confirm(err.message)) return submitInstalled(null, true, err.details.suggestion);
      }
      setInstallMsg({ type: "error", text: err.message });
    } finally {
      setInstallSaving(false);
    }
  }

  async function detachCharger(c) {
    if (!window.confirm(`Retirer la borne ${c.serialNumber} de cette fiche ? Elle repartira dans le stock.`)) return;
    await api.detachLeadCharger(id, c.id);
    load();
  }

  async function saveInstallationDate(e) {
    e.preventDefault();
    await api.updateLead(id, { installationDate: installationDate ? new Date(installationDate).toISOString() : null });
    load();
  }

  async function changeAssignment(userId) {
    await api.updateLead(id, { assignedToId: userId || null });
    load();
  }

  async function markPhoneVerified() {
    await api.updateLead(id, { phoneVerified: true });
    load();
  }

  async function handleDelete() {
    const nom = `${lead?.firstName || ""} ${lead?.lastName || ""}`.trim() || lead?.email;
    if (!window.confirm(`Supprimer définitivement le lead "${nom}" ? Cette action est irréversible.`)) {
      return;
    }
    try {
      await api.deleteLead(id);
      navigate("/");
    } catch (err) {
      alert(`Erreur: ${err.message}`);
    }
  }

  function startEditAddress() {
    setAddressForm({
      address: lead.address || "",
      postalCode: lead.postalCode || "",
      city: lead.city || "",
    });
    setEditingAddress(true);
  }

  async function submitAddress(e) {
    e.preventDefault();
    await api.updateLead(id, {
      address: addressForm.address.trim() || null,
      postalCode: addressForm.postalCode.trim() || null,
      city: addressForm.city.trim() || null,
    });
    setEditingAddress(false);
    load();
  }

  function startEditOrigin() {
    setOriginForm({
      sourceDetail: lead.sourceDetail || "",
      isProfessional: Boolean(lead.isProfessional),
      company: lead.company || "",
    });
    setEditingOrigin(true);
  }

  async function submitOrigin(e) {
    e.preventDefault();
    await api.updateLead(id, {
      sourceDetail: originForm.sourceDetail.trim() || null,
      isProfessional: originForm.isProfessional,
      company: originForm.isProfessional ? originForm.company.trim() || null : null,
    });
    setEditingOrigin(false);
    load();
  }

  if (!lead) return <p>Chargement…</p>;

  async function changeStatus(status) {
    if (status === lead.status) return;
    if (status === "EN_ATTENTE") {
      setShowOnHold(true);
      return;
    }
    // Le bouton d'étape change tout de suite, l'enregistrement suit.
    const before = lead;
    setLead((l) => ({ ...l, status }));
    try {
      await api.updateLeadStatus(id, status);
    } catch (err) {
      setLead(before);
      alert(`Erreur: ${err.message}`);
      return;
    }
    load();
  }

  async function submitNote(e) {
    e.preventDefault();
    if (!noteText.trim()) return;
    await api.addNote(id, noteText);
    setNoteText("");
    load();
  }

  async function submitCall(e) {
    e.preventDefault();
    if (!callText.trim()) return;
    await api.addCall(id, callText);
    setCallText("");
    load();
  }

  async function submitQuote(e) {
    e.preventDefault();
    if (!quoteForm.amount) return;
    await api.createQuote({ leadId: id, product: quoteForm.product, amount: parseFloat(quoteForm.amount) });
    setQuoteForm({ product: "V2C_TRYDAN", amount: "" });
    load();
  }

  async function saveQuoteEdit(e) {
    e.preventDefault();
    if (!editingQuote || !editingQuote.amount) return;
    try {
      await api.updateQuote(editingQuote.id, {
        product: editingQuote.product,
        amount: parseFloat(editingQuote.amount),
      });
      setEditingQuote(null);
      load();
    } catch (err) {
      alert(err.message || "Impossible de modifier le devis");
    }
  }

  async function removeQuote(q) {
    const label = `${Number(q.amount).toLocaleString("fr-FR", { minimumFractionDigits: 2 })} €`;
    if (!window.confirm(`Supprimer le devis de ${label} ?`)) return;
    try {
      await api.deleteQuote(q.id);
      load();
    } catch (err) {
      alert(err.message || "Impossible de supprimer le devis");
    }
  }

  // Génère (ou régénère) le lien de paiement Revolut pour l'acompte ou le
  // solde et copie automatiquement le lien dans le presse-papiers pour que
  // l'utilisateur puisse l'envoyer directement au client.
  async function generatePaymentLink(kind) {
    const amount = kind === "deposit" ? depositAmountInput : kind === "extra" ? extraAmountInput : balanceAmountInput;
    if (!amount || Number(amount) <= 0) return;
    if (kind === "extra" && !extraLabelInput.trim()) {
      alert("Précisez la nature de la prestation (ex. mise à la terre).");
      return;
    }
    setPaymentLoading(kind);
    try {
      const updated = kind === "deposit"
        ? await api.createDepositLink(id, parseFloat(amount))
        : kind === "extra"
        ? await api.createExtraLink(id, parseFloat(amount), extraLabelInput.trim())
        : await api.createBalanceLink(id, parseFloat(amount));
      // La réponse de cette route n'inclut pas toutes les relations (quotes,
      // statusHistory, etc.) utilisées ailleurs sur la page — on recharge le
      // lead complet plutôt que d'écraser l'état avec un objet partiel.
      await load();
      if (kind === "deposit") setDepositAmountInput("");
      else if (kind === "extra") { setExtraAmountInput(""); setExtraLabelInput(""); }
      else setBalanceAmountInput("");
      const link = updated[`${kind}PaymentLink`];
      if (link && navigator.clipboard) {
        navigator.clipboard.writeText(link).catch(() => {});
      }
    } catch (err) {
      alert(`Erreur: ${err.message}`);
    } finally {
      setPaymentLoading(null);
    }
  }

  // Envoie au client, par email, le lien de paiement déjà généré (acompte ou
  // solde), depuis connectanddrivefr@gmail.com.
  async function sendPaymentEmail(kind) {
    const amount = lead[`${kind}Amount`];
    const label = kind === "deposit" ? "d'acompte" : kind === "extra" ? `« ${lead.extraLabel || "prestation complémentaire"} »` : "du solde";
    const montant = amount != null ? ` de ${Number(amount).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €` : "";
    if (!lead.email) { alert("Ce client n'a pas d'adresse email."); return; }
    if (!window.confirm(`Envoyer le lien de paiement ${label}${montant} à ${lead.email} ?`)) return;
    setPaymentLoading(`${kind}-email`);
    try {
      await api.sendPaymentLinkEmail(id, kind);
      await load();
      alert(`Email envoyé à ${lead.email}`);
    } catch (err) {
      alert(`Erreur: ${err.message}`);
    } finally {
      setPaymentLoading(null);
    }
  }

  function copyLink(link) {
    if (link && navigator.clipboard) navigator.clipboard.writeText(link).catch(() => {});
  }

  const me = getCurrentUser();
  const waUrl = whatsAppUrl(lead, me?.firstName);
  const urgency = urgencyOf(lead);

  function openWhatsApp() {
    if (!waUrl) return;
    window.open(waUrl, "_blank", "noopener");
    // Trace dans les notes de la fiche, puis rafraîchissement de l'historique.
    api.addNote(id, `💬 WhatsApp ouvert${me?.firstName ? ` par ${me.firstName}` : ""}`).then(load).catch(() => {});
  }

  return (
    <div className="contact-page">
      <Link to="/" className="back-link">&larr; Retour au pipeline</Link>

      <div className="contact-header">
        <h1>{lead.firstName || ""} {lead.lastName || ""}</h1>
        <span className={`badge badge-${lead.source.toLowerCase()}`}>{lead.source}</span>
        {lead.sourceDetail && <span className="badge">{lead.sourceDetail}</span>}
        {lead.isProfessional && <span className="badge badge-pro">Pro</span>}
        {urgency && <span className={`urgency urgency-${urgency.tone}`} style={{ marginBottom: 0 }}>{urgency.text}</span>}
        {users && (
          <button type="button" className="btn-danger" onClick={handleDelete} title="Supprimer ce lead (admin uniquement)">
            Supprimer le lead
          </button>
        )}
      </div>

      <div className="contact-actions">
        {lead.phone && (
          <a href={`tel:${lead.phone}`} className="action-btn action-btn-call">
            <PhoneIcon /> Appeler
          </a>
        )}
        {waUrl && (
          <button type="button" className="action-btn action-btn-wa" onClick={openWhatsApp}>
            <WhatsAppIcon /> WhatsApp
          </button>
        )}
        {lead.email && (
          <a href={`mailto:${lead.email}`} className="action-btn action-btn-mail">
            <MailIcon /> E-mail
          </a>
        )}
      </div>

      {lead.source === "SIMULATEUR" && lead.phoneVerified === false && (
        <div className="unverified-callout">
          <span>⚠️ Numéro de téléphone non vérifié — suspicion de spam</span>
          <button type="button" className="btn-primary" onClick={markPhoneVerified}>
            Marquer comme vérifié
          </button>
        </div>
      )}

      {lead.estimatedPrice != null && (
        <div className="price-callout">
          <span className="price-callout-label">Prix estimé (simulateur)</span>
          <span className="price-callout-value">{Number(lead.estimatedPrice).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} € TTC</span>
        </div>
      )}

      <div className="status-selector">
        {Object.entries(STATUS_LABELS).map(([key, label]) => (
          <button
            key={key}
            className={`status-pill ${lead.status === key ? "active" : ""}`}
            onClick={() => changeStatus(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {lead.status === "EN_ATTENTE" && (
        <div className="onhold-callout">
          <div>
            <strong>⏸ Projet en attente</strong>
            {lead.onHoldReason && <> — {lead.onHoldReason}</>}
            <div className="onhold-callout-meta">
              {lead.onHoldAt && <>Depuis le {new Date(lead.onHoldAt).toLocaleDateString("fr-FR")}</>}
              {lead.onHoldUntil && <> · À recontacter le {new Date(lead.onHoldUntil).toLocaleDateString("fr-FR")}</>}
              {" · "}Relances automatiques suspendues
            </div>
          </div>
          <button type="button" className="btn-ghost" onClick={() => setShowOnHold(true)}>Modifier</button>
        </div>
      )}

      {showOnHold && (
        <OnHoldModal
          lead={lead}
          onClose={() => setShowOnHold(false)}
          onConfirm={async (extra) => {
            await api.updateLeadStatus(id, "EN_ATTENTE", extra);
            setShowOnHold(false);
            load();
          }}
        />
      )}

      <div className="contact-grid">
        <section className="card">
          <h3>Coordonnées</h3>
          <div className="info-list">
            <div className="info-field">
              <span className="info-label">Email</span>
              <span className="info-value">{lead.email}</span>
            </div>

            <div className="info-field">
              <span className="info-label">Téléphone</span>
              <span className="info-value">
                {lead.phone ? (
                  <a href={`tel:${lead.phone}`} className="phone-link" title="Cliquer pour appeler — sélectionner le texte pour copier">
                    {lead.phone}
                  </a>
                ) : (
                  "—"
                )}
              </span>
            </div>

            {!editingAddress && (
              <>
                <div className="info-field">
                  <span className="info-label">Adresse</span>
                  <span className="info-value">{lead.address || "—"}</span>
                </div>
                <div className="info-field">
                  <span className="info-label">Code postal / Ville</span>
                  <span className="info-value">{lead.postalCode || "—"} {lead.city || ""}</span>
                </div>
                <button type="button" className="btn-link" onClick={startEditAddress}>
                  {lead.address ? "Modifier l'adresse" : "Ajouter l'adresse"}
                </button>
              </>
            )}
            {editingAddress && (
              <form onSubmit={submitAddress} className="inline-form-stack">
                <label>
                  Adresse (n°, rue)
                  <input
                    placeholder="Ex: 12 rue des Lilas"
                    value={addressForm.address}
                    onChange={(e) => setAddressForm((f) => ({ ...f, address: e.target.value }))}
                  />
                </label>
                <label>
                  Code postal
                  <input
                    placeholder="Code postal"
                    value={addressForm.postalCode}
                    onChange={(e) => setAddressForm((f) => ({ ...f, postalCode: e.target.value }))}
                  />
                </label>
                <label>
                  Ville
                  <input
                    placeholder="Ville"
                    value={addressForm.city}
                    onChange={(e) => setAddressForm((f) => ({ ...f, city: e.target.value }))}
                  />
                </label>
                <div className="inline-form-actions">
                  <button type="submit" className="btn-primary">Enregistrer</button>
                  <button type="button" className="btn-ghost" onClick={() => setEditingAddress(false)}>Annuler</button>
                </div>
              </form>
            )}

            {!editingOrigin && (
              <>
                <div className="info-field">
                  <span className="info-label">Provenance (détail)</span>
                  <span className="info-value">{lead.sourceDetail || "—"}</span>
                </div>
                <div className="info-field">
                  <span className="info-label">Type de client</span>
                  <span className="info-value">{lead.isProfessional ? "Professionnel" : "Particulier"}</span>
                </div>
                {lead.isProfessional && (
                  <div className="info-field">
                    <span className="info-label">Entreprise</span>
                    <span className="info-value">{lead.company || "—"}</span>
                  </div>
                )}
                <button type="button" className="btn-link" onClick={startEditOrigin}>
                  Modifier la provenance / le type de client
                </button>
              </>
            )}
            {editingOrigin && (
              <form onSubmit={submitOrigin} className="inline-form-stack">
                <label>
                  Provenance (précision)
                  <input
                    list="source-detail-suggestions-detail"
                    placeholder="Ex: V2C, Facebook…"
                    value={originForm.sourceDetail}
                    onChange={(e) => setOriginForm((f) => ({ ...f, sourceDetail: e.target.value }))}
                  />
                  <datalist id="source-detail-suggestions-detail">
                    {SOURCE_DETAIL_SUGGESTIONS.map((s) => <option key={s} value={s} />)}
                  </datalist>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={originForm.isProfessional}
                    onChange={(e) => setOriginForm((f) => ({ ...f, isProfessional: e.target.checked }))}
                  />
                  Client professionnel (pro)
                </label>
                {originForm.isProfessional && (
                  <label>
                    Entreprise
                    <input
                      placeholder="Nom de l'entreprise"
                      value={originForm.company}
                      onChange={(e) => setOriginForm((f) => ({ ...f, company: e.target.value }))}
                    />
                  </label>
                )}
                <div className="inline-form-actions">
                  <button type="submit" className="btn-primary">Enregistrer</button>
                  <button type="button" className="btn-ghost" onClick={() => setEditingOrigin(false)}>Annuler</button>
                </div>
              </form>
            )}

            {lead.notesText && (
              <div className="info-field">
                <span className="info-label">Notes initiales</span>
                {renderNotes(lead.notesText)}
              </div>
            )}

            {users && lead.status !== "SIGNE" && (
              <div className="info-field">
                <span className="info-label">Commercial assigné</span>
                <select value={lead.assignedToId || ""} onChange={(e) => changeAssignment(e.target.value)}>
                  <option value="">— Non assigné —</option>
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>{u.firstName} {u.lastName} ({u.role})</option>
                  ))}
                </select>
              </div>
            )}
            {lead.status === "SIGNE" && (
              <div className="info-field">
                <span className="info-label">Commercial assigné</span>
                <span className="info-value">
                  {lead.assignedTo ? `${lead.assignedTo.firstName} ${lead.assignedTo.lastName}` : "— Non assigné —"}
                  <span className="muted"> (verrouillé, lead signé)</span>
                </span>
              </div>
            )}
            {!users && lead.status !== "SIGNE" && lead.assignedTo && (
              <div className="info-field">
                <span className="info-label">Commercial assigné</span>
                <span className="info-value">{lead.assignedTo.firstName} {lead.assignedTo.lastName}</span>
              </div>
            )}
          </div>
        </section>

        <section className="card">
          <h3>Rappels</h3>
          <div className="info-list">
            <div className="info-field">
              <span className="info-label">Visite technique</span>
              <select value={lead.technicalVisitStatus} onChange={(e) => changeVisitStatus(e.target.value)}>
                {Object.entries(VISIT_STATUS_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </div>

            {lead.technicalVisitStatus === "A_PROGRAMMER" && (
              <form onSubmit={saveVisitSlots} className="inline-form">
                <input
                  placeholder="Créneaux dispo du client (ex: mardi/jeudi après-midi)"
                  value={visitSlots}
                  onChange={(e) => setVisitSlots(e.target.value)}
                />
                <button type="submit" className="btn-primary">Enregistrer</button>
              </form>
            )}

            {lead.technicalVisitStatus === "PROGRAMMEE" && (
              <form onSubmit={saveVisitDate} className="inline-form">
                <input
                  type="datetime-local"
                  value={visitDate}
                  onChange={(e) => setVisitDate(e.target.value)}
                />
                <button type="submit" className="btn-primary">Enregistrer</button>
              </form>
            )}

            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={Boolean(lead.callbackRequested)}
                onChange={(e) => toggleCallback(e.target.checked)}
              />
              Client à rappeler
            </label>

            {lead.callbackRequested && (
              <form onSubmit={saveCallbackDate} className="inline-form">
                <input
                  type="datetime-local"
                  value={callbackDate}
                  onChange={(e) => setCallbackDate(e.target.value)}
                />
                <button type="submit" className="btn-primary">Enregistrer</button>
              </form>
            )}

            <div className="info-field">
              <span className="info-label">Photos</span>
              <select value={lead.photosStatus} onChange={(e) => changePhotosStatus(e.target.value)}>
                {Object.entries(PHOTOS_STATUS_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </div>

            <div className="info-field">
              <span className="info-label">Installation</span>
              <select value={lead.installationStatus} onChange={(e) => changeInstallationStatus(e.target.value)}>
                {Object.entries(INSTALLATION_STATUS_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </div>

            {lead.installationStatus === "PROGRAMMEE" && (
              <form onSubmit={saveInstallationDate} className="inline-form">
                <input
                  type="datetime-local"
                  value={installationDate}
                  onChange={(e) => setInstallationDate(e.target.value)}
                />
                <button type="submit" className="btn-primary">Enregistrer</button>
              </form>
            )}

            {lead.installationStatus === "PROGRAMMEE" && (
              <div className="info-field">
                <span className="info-label">Technicien en charge</span>
                <select
                  value={lead.installTechnicianId || ""}
                  disabled={techSaving}
                  onChange={(e) => changeInstallTechnician(e.target.value)}
                >
                  <option value="">— Choisir le technicien —</option>
                  {technicians.map((t) => (
                    <option key={t.id} value={t.id}>{t.firstName} {t.lastName || ""}</option>
                  ))}
                </select>
                {techSaving && <span className="muted">Création de la conversation Kraaft…</span>}
                {!techSaving && lead.kraaftRoomId && !lead.kraaftSyncError && (
                  <span className="kraaft-ok">✓ Conversation Kraaft du chantier créée</span>
                )}
                {!techSaving && lead.kraaftSyncError && <span className="error">Kraaft : {lead.kraaftSyncError}</span>}
              </div>
            )}

            {(lead.installationStatus === "PROGRAMMEE" || lead.installationStatus === "INSTALLEE") && (
              <div className="info-field install-done">
                <span className="info-label">Client installé — n° de série de la borne</span>
                <form onSubmit={submitInstalled} className="inline-form">
                  <input
                    className="mono"
                    placeholder="N° de série (ex. TVA1Z6)"
                    value={installSerial}
                    onChange={(e) => setInstallSerial(e.target.value.toUpperCase())}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <input type="date" value={installDay} onChange={(e) => setInstallDay(e.target.value)} />
                  <button type="submit" className="btn-primary" disabled={installSaving || !installSerial.trim()}>
                    {installSaving ? "…" : "Client installé"}
                  </button>
                </form>
                {installMsg && <span className={installMsg.type === "ok" ? "kraaft-ok" : "error"}>{installMsg.text}</span>}
                <span className="muted">La borne passe « installée » dans le stock. La photo Kraaft du n° de série fait la même chose automatiquement.</span>
              </div>
            )}

            {lead.chargers && lead.chargers.length > 0 && (
              <div className="info-field">
                <span className="info-label">Borne(s) installée(s)</span>
                {lead.chargers.map((c) => (
                  <span key={c.id} className="info-value">
                    <span className="mono">{c.serialNumber}</span> — {c.model}
                    {c.reference && <span className="muted"> ({c.reference})</span>}
                    {c.installedAt && <span className="muted"> · {new Date(c.installedAt).toLocaleDateString("fr-FR")}</span>}
                    {" "}
                    <button type="button" className="btn-ghost btn-small" onClick={() => detachCharger(c)} title="Erreur de saisie : retirer cette borne de la fiche">
                      Retirer
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </section>

        <section className="card">
          <h3>Devis</h3>
          {lead.quotes.length === 0 && <p className="muted">Aucun devis envoyé.</p>}
          {lead.quotes.map((q) => (
            editingQuote?.id === q.id ? (
              <form key={q.id} className="quote-row quote-row-edit" onSubmit={saveQuoteEdit}>
                <select
                  value={editingQuote.product}
                  onChange={(e) => setEditingQuote((f) => ({ ...f, product: e.target.value }))}
                >
                  {PRODUCTS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                </select>
                <input
                  type="number" step="0.01" min="0" autoFocus
                  value={editingQuote.amount}
                  onChange={(e) => setEditingQuote((f) => ({ ...f, amount: e.target.value }))}
                />
                <button type="submit" className="btn-primary quote-action">OK</button>
                <button type="button" className="btn-ghost quote-action" onClick={() => setEditingQuote(null)}>Annuler</button>
              </form>
            ) : (
              <div key={q.id} className="quote-row">
                <span>{PRODUCTS.find((p) => p.value === q.product)?.label || q.product}</span>
                <span>{Number(q.amount).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €</span>
                <span className={`badge badge-quote-${q.status.toLowerCase()}`}>{q.status}</span>
                <span className="muted">{new Date(q.sentAt).toLocaleDateString("fr-FR")}</span>
                <span className="quote-actions">
                  <button
                    type="button" className="btn-ghost quote-action" title="Modifier le devis"
                    onClick={() => setEditingQuote({ id: q.id, product: q.product, amount: String(Number(q.amount)) })}
                  >Modifier</button>
                  <button
                    type="button" className="btn-danger quote-action" title="Supprimer le devis"
                    onClick={() => removeQuote(q)}
                  >Supprimer</button>
                </span>
              </div>
            )
          ))}
          <form onSubmit={submitQuote} className="inline-form">
            <select value={quoteForm.product} onChange={(e) => setQuoteForm((f) => ({ ...f, product: e.target.value }))}>
              {PRODUCTS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
            <input
              type="number" step="0.01" placeholder="Montant €"
              value={quoteForm.amount}
              onChange={(e) => setQuoteForm((f) => ({ ...f, amount: e.target.value }))}
            />
            <button type="submit" className="btn-primary">Envoyer devis</button>
          </form>
        </section>

        <section className="card">
          <h3>Paiements</h3>
          <div className="payment-row">
            <div className="payment-row-header">
              <span>Acompte</span>
              <span className={`badge badge-payment-${lead.depositStatus.toLowerCase()}`}>
                {lead.depositStatus === "PAYE" ? "Payé" : lead.depositStatus === "ENVOYE" ? "Envoyé" : "Non envoyé"}
              </span>
            </div>
            {lead.depositAmount != null && (
              <div className="payment-row-meta">
                {Number(lead.depositAmount).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €
                {lead.depositSentAt && ` — envoyé le ${new Date(lead.depositSentAt).toLocaleDateString("fr-FR")}`}
                {lead.depositSentBy && ` par ${lead.depositSentBy.firstName}`}
                {lead.depositPaidAt && ` — payé le ${new Date(lead.depositPaidAt).toLocaleDateString("fr-FR")}`}
              </div>
            )}
            {lead.depositPaymentLink && (
              <div className="payment-row-link">
                <a href={lead.depositPaymentLink} target="_blank" rel="noreferrer">{lead.depositPaymentLink}</a>
                <button type="button" className="btn-ghost" onClick={() => copyLink(lead.depositPaymentLink)}>Copier</button>
                {lead.depositStatus !== "PAYE" && (
                  <button
                    type="button" className="btn-primary"
                    disabled={paymentLoading === "deposit-email"}
                    onClick={() => sendPaymentEmail("deposit")}
                  >
                    {paymentLoading === "deposit-email" ? "Envoi…" : "Envoyer par email"}
                  </button>
                )}
              </div>
            )}
            <div className="inline-form">
              <input
                type="number" step="0.01" placeholder="Montant acompte €"
                value={depositAmountInput}
                onChange={(e) => setDepositAmountInput(e.target.value)}
              />
              <button
                type="button" className="btn-primary"
                disabled={paymentLoading === "deposit"}
                onClick={() => generatePaymentLink("deposit")}
              >
                {lead.depositPaymentLink ? "Régénérer le lien" : "Générer le lien"}
              </button>
            </div>
          </div>

          <div className="payment-row">
            <div className="payment-row-header">
              <span>Solde</span>
              <span className={`badge badge-payment-${lead.balanceStatus.toLowerCase()}`}>
                {lead.balanceStatus === "PAYE" ? "Payé" : lead.balanceStatus === "ENVOYE" ? "Envoyé" : "Non envoyé"}
              </span>
            </div>
            {lead.balanceAmount != null && (
              <div className="payment-row-meta">
                {Number(lead.balanceAmount).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €
                {lead.balanceSentAt && ` — envoyé le ${new Date(lead.balanceSentAt).toLocaleDateString("fr-FR")}`}
                {lead.balanceSentBy && ` par ${lead.balanceSentBy.firstName}`}
                {lead.balancePaidAt && ` — payé le ${new Date(lead.balancePaidAt).toLocaleDateString("fr-FR")}`}
              </div>
            )}
            {lead.balancePaymentLink && (
              <div className="payment-row-link">
                <a href={lead.balancePaymentLink} target="_blank" rel="noreferrer">{lead.balancePaymentLink}</a>
                <button type="button" className="btn-ghost" onClick={() => copyLink(lead.balancePaymentLink)}>Copier</button>
                {lead.balanceStatus !== "PAYE" && (
                  <button
                    type="button" className="btn-primary"
                    disabled={paymentLoading === "balance-email"}
                    onClick={() => sendPaymentEmail("balance")}
                  >
                    {paymentLoading === "balance-email" ? "Envoi…" : "Envoyer par email"}
                  </button>
                )}
              </div>
            )}
            <div className="inline-form">
              <input
                type="number" step="0.01" placeholder="Montant solde €"
                value={balanceAmountInput}
                onChange={(e) => setBalanceAmountInput(e.target.value)}
              />
              <button
                type="button" className="btn-primary"
                disabled={paymentLoading === "balance"}
                onClick={() => generatePaymentLink("balance")}
              >
                {lead.balancePaymentLink ? "Régénérer le lien" : "Générer le lien"}
              </button>
            </div>
          </div>

          <div className="payment-row">
            <div className="payment-row-header">
              <span>Prestation complémentaire{lead.extraLabel ? ` — ${lead.extraLabel}` : ""}</span>
              <span className={`badge badge-payment-${(lead.extraStatus || "NON_ENVOYE").toLowerCase()}`}>
                {lead.extraStatus === "PAYE" ? "Payé" : lead.extraStatus === "ENVOYE" ? "Envoyé" : "Non envoyé"}
              </span>
            </div>
            {lead.extraAmount != null && (
              <div className="payment-row-meta">
                {Number(lead.extraAmount).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €
                {lead.extraSentAt && ` — envoyé le ${new Date(lead.extraSentAt).toLocaleDateString("fr-FR")}`}
                {lead.extraSentBy && ` par ${lead.extraSentBy.firstName}`}
                {lead.extraPaidAt && ` — payé le ${new Date(lead.extraPaidAt).toLocaleDateString("fr-FR")}`}
              </div>
            )}
            {lead.extraPaymentLink && (
              <div className="payment-row-link">
                <a href={lead.extraPaymentLink} target="_blank" rel="noreferrer">{lead.extraPaymentLink}</a>
                <button type="button" className="btn-ghost" onClick={() => copyLink(lead.extraPaymentLink)}>Copier</button>
                {lead.extraStatus !== "PAYE" && (
                  <button
                    type="button" className="btn-primary"
                    disabled={paymentLoading === "extra-email"}
                    onClick={() => sendPaymentEmail("extra")}
                  >
                    {paymentLoading === "extra-email" ? "Envoi…" : "Envoyer par email"}
                  </button>
                )}
              </div>
            )}
            <div className="inline-form">
              <input
                type="text" list="extra-nature-options" placeholder="Nature (ex. mise à la terre)"
                value={extraLabelInput}
                onChange={(e) => setExtraLabelInput(e.target.value)}
              />
              <datalist id="extra-nature-options">
                <option value="Mise à la terre" />
                <option value="Changement de tableau électrique" />
                <option value="Ajout de protection différentielle" />
                <option value="Passage de câble supplémentaire" />
                <option value="Augmentation de puissance / mise aux normes" />
              </datalist>
            </div>
            <div className="inline-form">
              <input
                type="number" step="0.01" placeholder="Montant prestation €"
                value={extraAmountInput}
                onChange={(e) => setExtraAmountInput(e.target.value)}
              />
              <button
                type="button" className="btn-primary"
                disabled={paymentLoading === "extra"}
                onClick={() => generatePaymentLink("extra")}
              >
                {lead.extraPaymentLink ? "Régénérer le lien" : "Générer le lien"}
              </button>
            </div>
          </div>
        </section>

        <section className="card">
          <h3>Historique du statut</h3>
          <ul className="timeline">
            {lead.statusHistory.map((h) => (
              <li key={h.id}>
                <strong>{STATUS_LABELS[h.toStatus]}</strong> — {new Date(h.changedAt).toLocaleString("fr-FR")}
                {h.changedBy && <span className="muted"> ({h.changedBy})</span>}
              </li>
            ))}
          </ul>
        </section>

        <section className="card">
          <h3>Emails envoyés (Brevo)</h3>
          {lead.emailLogs.length === 0 && <p className="muted">Aucun email envoyé.</p>}
          <ul className="timeline">
            {lead.emailLogs.map((e) => (
              <li key={e.id}>
                {e.subject} — {new Date(e.sentAt).toLocaleString("fr-FR")}
                {!e.success && <span className="error"> (échec: {e.errorMsg})</span>}
              </li>
            ))}
          </ul>
        </section>

        <section className="card">
          <h3>Appels</h3>
          <ul className="timeline">
            {lead.calls.map((c) => (
              <li key={c.id}>{c.summary} — {new Date(c.callAt).toLocaleString("fr-FR")}</li>
            ))}
          </ul>
          <form onSubmit={submitCall} className="inline-form">
            <input placeholder="Résumé de l'appel" value={callText} onChange={(e) => setCallText(e.target.value)} />
            <button type="submit" className="btn-primary">Ajouter</button>
          </form>
        </section>

        <section className="card">
          <h3>Notes</h3>
          <ul className="timeline">
            {lead.notes.map((n) => (
              <li key={n.id}>{n.content} — {new Date(n.createdAt).toLocaleString("fr-FR")}</li>
            ))}
          </ul>
          <form onSubmit={submitNote} className="inline-form">
            <input placeholder="Ajouter une note" value={noteText} onChange={(e) => setNoteText(e.target.value)} />
            <button type="submit" className="btn-primary">Ajouter</button>
          </form>
        </section>
      </div>
    </div>
  );
}
