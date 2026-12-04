// Envoi d'emails depuis la boîte Gmail de l'entreprise (connectanddrivefr@gmail.com)
// via l'API Gmail — utilisé pour les liens de paiement, qui ne doivent PAS
// passer par Brevo : Brevo remplace les liens par des liens de suivi des clics
// (redirection), impossible à désactiver par message. Ici le lien Revolut
// arrive tel quel chez le client, et le mail apparaît dans les « Envoyés ».
//
// Configuration (dans Vercel), au choix :
//  1. Le plus simple : GMAIL_APP_PASSWORD = « mot de passe d'application » Google
//     du compte connectanddrivefr@gmail.com (Compte Google > Sécurité >
//     Mots de passe des applications ; validation en 2 étapes requise).
//     Envoi par le serveur SMTP de Gmail.
//  2. Sinon : identifiants OAuth (GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET,
//     GMAIL_REFRESH_TOKEN, scope gmail.modify) du même compte — API Gmail.
const { google } = require("googleapis");

const GMAIL_SENDER_EMAIL = process.env.GMAIL_SENDER_EMAIL || "connectanddrivefr@gmail.com";
const GMAIL_SENDER_NAME = process.env.GMAIL_SENDER_NAME || "Connect & Drive";

function hasAppPassword() {
  return Boolean(process.env.GMAIL_APP_PASSWORD);
}

function hasOAuth() {
  return Boolean(process.env.GMAIL_CLIENT_ID && process.env.GMAIL_CLIENT_SECRET && process.env.GMAIL_REFRESH_TOKEN);
}

function isGmailSendConfigured() {
  return hasAppPassword() || hasOAuth();
}

function getGmailClient() {
  const oAuth2Client = new google.auth.OAuth2(process.env.GMAIL_CLIENT_ID, process.env.GMAIL_CLIENT_SECRET);
  oAuth2Client.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });
  return google.gmail({ version: "v1", auth: oAuth2Client });
}

// En-tête encodé RFC 2047 (accents, €, emojis dans l'objet ou le nom).
function encodeHeader(value) {
  return `=?UTF-8?B?${Buffer.from(String(value), "utf8").toString("base64")}?=`;
}

function stripCrlf(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").trim();
}

function buildRawMessage({ to, cc, subject, html, replyTo }) {
  const lines = [
    `From: ${encodeHeader(GMAIL_SENDER_NAME)} <${GMAIL_SENDER_EMAIL}>`,
    `To: ${stripCrlf(to)}`,
    ...(cc && cc.length ? [`Cc: ${cc.map(stripCrlf).join(", ")}`] : []),
    ...(replyTo ? [`Reply-To: ${stripCrlf(replyTo)}`] : []),
    `Subject: ${encodeHeader(stripCrlf(subject))}`,
    "MIME-Version: 1.0",
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(html, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n"),
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

async function sendGmail({ to, cc, subject, html, replyTo }) {
  if (!isGmailSendConfigured()) throw new Error("Envoi Gmail non configuré (GMAIL_APP_PASSWORD manquant)");
  if (hasAppPassword()) {
    const nodemailer = require("nodemailer");
    const transporter = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user: GMAIL_SENDER_EMAIL, pass: String(process.env.GMAIL_APP_PASSWORD).replace(/\s+/g, "") },
    });
    const info = await transporter.sendMail({
      from: { name: GMAIL_SENDER_NAME, address: GMAIL_SENDER_EMAIL },
      to,
      ...(cc && cc.length ? { cc } : {}),
      ...(replyTo ? { replyTo } : {}),
      subject,
      html,
    });
    return { messageId: info.messageId };
  }
  const gmail = getGmailClient();
  const raw = buildRawMessage({ to, cc, subject, html, replyTo });
  const res = await gmail.users.messages.send({ userId: "me", requestBody: { raw } });
  return { messageId: res.data.id };
}

module.exports = { sendGmail, isGmailSendConfigured, buildRawMessage, GMAIL_SENDER_EMAIL };
