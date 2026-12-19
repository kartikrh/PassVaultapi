const nodemailer = require("nodemailer");
const { decrypt } = require("./index");

// Fail fast instead of nodemailer's 2-minute default: a host that blocks
// outbound SMTP (e.g. Railway below the Pro plan) otherwise holds every
// request that sends mail open until it times out.
const SMTP_TIMEOUTS = { connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000 };

const buildMailTransporter = (settings, decryptedPassword) => {
  if (settings.mailType === 1) {
    return nodemailer.createTransport({
      ...SMTP_TIMEOUTS,
      service: "gmail",
      auth: {
        user: settings.email,
        pass: decryptedPassword,
      },
    });
  }
  return nodemailer.createTransport({
    ...SMTP_TIMEOUTS,
    host: settings.smtpAddress,
    port: Number(settings.portNumber),
    secure: Boolean(settings.isEnableSSL),
    auth: {
      user: settings.userName || settings.email,
      pass: decryptedPassword,
    },
  });
};

const getDefaultMailSettings = () => {
  const settings = (global.tblMailSettings || []).find((item) => item.isDefault && item.isActive);
  if (!settings) {
    throw new Error("No default mail settings configured");
  }
  return settings;
};

const getMailSettingsById = (id) => {
  if (!id) return null;
  return (global.tblMailSettings || []).find((item) => item.id == id && item.isActive) || null;
};

// Sends through the given mailSettingId (a White Label's assigned Mail
// Setting) when one is passed and still active, otherwise falls back to
// whichever Mail Settings row is marked default+active.
const sendMail = async ({ to, subject, text, html, mailSettingId }) => {
  const settings = getMailSettingsById(mailSettingId) || getDefaultMailSettings();
  const decryptedPassword = await decrypt(settings.password);
  const transporter = buildMailTransporter(settings, decryptedPassword);
  await transporter.sendMail({ from: settings.email, to, subject, text, html });
};

module.exports = { buildMailTransporter, getDefaultMailSettings, getMailSettingsById, sendMail };
