import nodemailer, { type SentMessageInfo, type Transporter } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import { Resend } from "resend";
import { emailCode, emailEyebrow, emailHeading, emailParagraph, emailPill, renderEmailLayout } from "./emailLayout";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const normalizeEnv = (value?: string): string =>
  (value || "").trim().replace(/^['"]|['"]$/g, "");

const EMAIL_REGEX = /^\S+@\S+\.\S+$/;

const parseEmailList = (value?: string): string[] =>
  normalizeEnv(value)
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => EMAIL_REGEX.test(entry));

// ---------------------------------------------------------------------------
// Resend (HTTP API — works on DigitalOcean, no SMTP ports needed)
// ---------------------------------------------------------------------------

let resendClient: Resend | null = null;

const getResendClient = (): Resend | null => {
  const key = normalizeEnv(process.env.RESEND_API_KEY);
  if (!key) return null;
  if (!resendClient) resendClient = new Resend(key);
  return resendClient;
};

// ---------------------------------------------------------------------------
// Nodemailer SMTP (production path on AWS via SES; also local dev)
// ---------------------------------------------------------------------------

let transporter: Transporter | null = null;
let transporterInitPromise: Promise<void> | null = null;

const initializeTransporter = async (): Promise<void> => {
  const SMTP_HOST = normalizeEnv(process.env.SMTP_HOST);
  const SMTP_PORT = normalizeEnv(process.env.SMTP_PORT);
  const SMTP_MAIL = normalizeEnv(process.env.SMTP_MAIL);
  // SES SMTP authenticates with IAM-derived credentials, not the mail
  // address — SMTP_USER carries them; plain providers omit it.
  const SMTP_USER = normalizeEnv(process.env.SMTP_USER) || normalizeEnv(process.env.SMTP_MAIL);
  const SMTP_PASSWORD = normalizeEnv(process.env.SMTP_PASSWORD);

  if (SMTP_HOST && SMTP_PORT && SMTP_MAIL && SMTP_PASSWORD) {
    console.log("Setting up SMTP transporter");
    const requestedPort = parseInt(SMTP_PORT, 10);
    // Force port 587 STARTTLS + IPv4 to avoid DO SMTP blocks
    const usePort = requestedPort === 465 ? 587 : requestedPort;

    // `family: 4` reaches the socket, but nodemailer's types leave it out.
    const smtpOptions: SMTPTransport.Options & { family: number } = {
      host: SMTP_HOST,
      port: usePort,
      secure: false,
      family: 4,
      socketTimeout: 30000,
      connectionTimeout: 30000,
      auth: { user: SMTP_USER, pass: SMTP_PASSWORD },
    };
    transporter = nodemailer.createTransport(smtpOptions);
  } else {
    console.log("No SMTP credentials found, creating Ethereal test account");
    const testAccount = await nodemailer.createTestAccount();
    transporter = nodemailer.createTransport({
      host: "smtp.ethereal.email",
      port: 587,
      secure: false,
      auth: { user: testAccount.user, pass: testAccount.pass },
    });
  }

  try {
    await transporter.verify();
    console.log("SMTP server is ready to take messages");
  } catch (error) {
    console.log("SMTP connection error:", error);
    throw error;
  }
};

const ensureTransporter = async (): Promise<Transporter> => {
  if (transporter) return transporter;
  if (!transporterInitPromise) {
    transporterInitPromise = initializeTransporter();
  }
  await transporterInitPromise;
  if (!transporter) throw new Error("Email transporter could not be initialized.");
  return transporter;
};

// ---------------------------------------------------------------------------
// Unified send helper
// ---------------------------------------------------------------------------

const getFromAddress = (): string => {
  // When using Resend, use the verified domain address (RESEND_FROM).
  // Fall back to SMTP_MAIL only for local SMTP dev.
  const resend = getResendClient();
  const mail = resend
    ? (normalizeEnv(process.env.RESEND_FROM) || "noreply@dxg-agency.com")
    : (normalizeEnv(process.env.SMTP_MAIL) || "noreply@dxg-agency.com");
  return `"RFPilot" <${mail}>`;
};

/**
 * Send an email.
 * - Uses Resend HTTP API if RESEND_API_KEY is set (production / DigitalOcean).
 * - Falls back to nodemailer SMTP for local development.
 */
const sendEmail = async (params: {
  to: string | string[];
  bcc?: string | string[];
  subject: string;
  html: string;
  text?: string;
}): Promise<void> => {
  const resend = getResendClient();
  const toList = Array.isArray(params.to) ? params.to : [params.to];
  const bccList = params.bcc
    ? Array.isArray(params.bcc) ? params.bcc : [params.bcc]
    : undefined;

  if (resend) {
    // -----------------------------------------------------------------------
    // Resend — HTTP API, no SMTP ports, works everywhere
    // -----------------------------------------------------------------------
    console.log(`[Resend] Sending email to: ${toList.join(", ")}`);
    const { error } = await resend.emails.send({
      from: getFromAddress(),
      to: toList,
      bcc: bccList,
      subject: params.subject,
      html: params.html,
      text: params.text,
    });

    if (error) {
      console.warn(`[Resend] Failed (${error.message}), falling back to SMTP...`);
      // Fall through to SMTP below
    } else {
      console.log("[Resend] Email sent successfully");
      return; // Resend succeeded — skip SMTP
    }
  }

  // -------------------------------------------------------------------------
  // SMTP — fallback when Resend is absent or returned an error
  // -------------------------------------------------------------------------
  const smtpFrom = `"RFPilot" <${normalizeEnv(process.env.SMTP_MAIL) || "noreply@dxg-agency.com"}>`;
  const activeTransporter = await ensureTransporter();
  const info = await activeTransporter.sendMail({
    from: smtpFrom,
    to: toList.join(", "),
    bcc: bccList?.join(", "),
    subject: params.subject,
    html: params.html,
    text: params.text,
  });
  console.log("[SMTP] Email sent:", info.messageId);
  const previewUrl = nodemailer.getTestMessageUrl(info);
  if (previewUrl) console.log("[SMTP] Preview URL:", previewUrl);
};

// ---------------------------------------------------------------------------
// Public API — matches original function signatures
// ---------------------------------------------------------------------------

export function generateOtp(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

const otpEmailHtml = (input: { eyebrow: string; heading: string; lead: string; code: string; ignore: string }): string =>
  renderEmailLayout({
    preheader: `Your RFPilot code is ${input.code}. It expires in 10 minutes.`,
    body: `
      ${emailEyebrow(input.eyebrow)}
      ${emailHeading(input.heading)}
      ${emailParagraph(input.lead)}
      ${emailCode(input.code)}
      ${emailPill("Expires in 10 minutes", "amber")}
      <div style="margin-top:26px;padding:14px 16px;border-radius:12px;background:#f9fafb;color:#6b7280;font-size:13px;line-height:1.6;">
        ${input.ignore} RFPilot will never ask you for this code by phone, chat or email.
      </div>`,
  });

export async function sendSignupOtpEmail(
  email: string,
  otp: string
): Promise<void> {
  console.log(`Sending OTP ${otp} to ${email}`);
  await sendEmail({
    to: email,
    subject: "Verify your email - RFPilot",
    html: otpEmailHtml({
      eyebrow: "Verify your email",
      heading: "Here's your sign-up code",
      lead: "Enter this code on the RFPilot sign-up page to confirm your email address.",
      code: otp,
      ignore: '<strong style="color:#1f2937;">Didn\'t try to sign up?</strong> You can safely ignore this email; no account is created without the code.',
    }),
  });
}

export async function sendForgotPasswordOtpEmail(
  email: string,
  otp: string
): Promise<void> {
  await sendEmail({
    to: email,
    subject: "Reset your password - RFPilot",
    html: otpEmailHtml({
      eyebrow: "Password reset",
      heading: "Here's your reset code",
      lead: "Enter this code on the RFPilot reset page to choose a new password.",
      code: otp,
      ignore: '<strong style="color:#1f2937;">Didn\'t ask to reset your password?</strong> You can ignore this email; your password stays the same.',
    }),
  });
}

// Account email that carries a credential (an invitation link): only the named recipient gets it,
// never the SMTP_FIXED_RECIPIENTS copy that campaign mail adds.
export async function sendTransactionalEmail(params: {
  to: string;
  subject: string;
  html: string;
  text: string;
}): Promise<void> {
  await sendEmail(params);
}

export async function sendCustomEmail(params: {
  to: string;
  subject: string;
  html: string;
  text?: string;
}): Promise<SentMessageInfo | void> {
  const fixedRecipients = parseEmailList(
    process.env.SMTP_FIXED_RECIPIENTS || process.env.SMTP_FIXED_RECIPIENT
  );
  const toRecipients = parseEmailList(params.to);
  const bccRecipients = fixedRecipients.filter(
    (entry) => !toRecipients.includes(entry)
  );

  await sendEmail({
    to: params.to,
    bcc: bccRecipients.length > 0 ? bccRecipients : undefined,
    subject: params.subject,
    html: params.html,
    text: params.text,
  });

  console.log("Email delivery accepted:", {
    to: params.to,
    bcc: bccRecipients,
  });
}
