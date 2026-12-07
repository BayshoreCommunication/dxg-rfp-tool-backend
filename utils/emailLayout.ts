// The shared look of every RFPilot email: a dark header with the logo, a white card and a quiet
// footer. Email-safe on purpose: tables, inline styles, a 600px column and system fonts, so it
// holds up in Gmail, Outlook and Apple Mail. Pieces take text that is already escaped unless the
// name says otherwise; use escapeEmailHtml on anything a person typed.

export const escapeEmailHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);

const COLOR = {
  header: "#222628",
  ink: "#1f2937",
  body: "#4b5563",
  muted: "#6b7280",
  faint: "#9ca3af",
  line: "#e5e7eb",
  page: "#f3f6f9",
  soft: "#f9fafb",
  brand: "#218ccb",
  brandLight: "#2fc6f5",
  brandDark: "#0069a0",
  brandMuted: "#e0f1fa",
  brandBorder: "#b9dcf0",
  brandTint: "#f5fbfe",
  green: "#059669",
  greenMuted: "#d1fae5",
  amber: "#b45309",
  amberMuted: "#fef3c7",
} as const;

export const EMAIL_COLOR = COLOR;

const FONT = "'Proxima Nova',Helvetica,Arial,sans-serif";

const trimBase = (value: string): string => value.trim().replace(/\/+$/, "");

/** Where the logo is served from: EMAIL_LOGO_URL, else the dashboard's public copy. */
export const emailLogoUrl = (): string | null => {
  const explicit = (process.env.EMAIL_LOGO_URL || "").trim();
  if (explicit) return explicit;
  const frontend = trimBase(process.env.FRONTEND_URL || "");
  return frontend ? `${frontend}/assets/email/rfpilot-mark.png` : null;
};

export const emailButton = (label: string, href: string, kind: "primary" | "secondary" = "primary"): string => {
  const look = kind === "primary"
    ? `background:${COLOR.brand};color:#ffffff;border:1px solid ${COLOR.brand};`
    : `background:#ffffff;color:${COLOR.brandDark};border:1px solid ${COLOR.brandBorder};`;
  return `<a href="${href}" style="${look}display:inline-block;padding:13px 26px;border-radius:10px;font-family:${FONT};font-size:15px;font-weight:700;line-height:1.2;text-decoration:none;">${label}</a>`;
};

export const emailButtons = (buttons: string[]): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 0;"><tr>${buttons
    .map((button, index) => `<td style="padding:0 ${index < buttons.length - 1 ? "10px" : "0"} 10px 0;">${button}</td>`)
    .join("")}</tr></table>`;

type Tone = "brand" | "green" | "amber" | "neutral";
const TONES: Record<Tone, [string, string]> = {
  brand: [COLOR.brandDark, COLOR.brandMuted],
  green: [COLOR.green, COLOR.greenMuted],
  amber: [COLOR.amber, COLOR.amberMuted],
  neutral: [COLOR.muted, "#f3f4f6"],
};

export const emailPill = (text: string, tone: Tone = "brand"): string => {
  const [fg, bg] = TONES[tone];
  return `<span style="display:inline-block;padding:4px 10px;border-radius:999px;background:${bg};color:${fg};font-size:12px;font-weight:700;letter-spacing:.02em;">${text}</span>`;
};

export const emailEyebrow = (text: string, color: string = COLOR.brand): string =>
  `<div style="margin:0 0 8px;color:${color};font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;">${text}</div>`;

export const emailHeading = (text: string): string =>
  `<h1 style="margin:0 0 10px;color:${COLOR.ink};font-family:${FONT};font-size:24px;line-height:1.3;font-weight:800;">${text}</h1>`;

export const emailParagraph = (text: string): string =>
  `<p style="margin:0 0 18px;color:${COLOR.body};font-size:15px;line-height:1.6;">${text}</p>`;

export const emailSubtle = (text: string): string =>
  `<div style="margin:-2px 0 20px;color:${COLOR.muted};font-size:14px;line-height:1.5;">${text}</div>`;

export const emailFinePrint = (text: string): string =>
  `<p style="margin:18px 0 0;color:${COLOR.faint};font-size:12px;line-height:1.6;">${text}</p>`;

export const emailSectionTitle = (text: string): string =>
  `<div style="margin:24px 0 10px;color:${COLOR.ink};font-size:14px;font-weight:700;">${text}</div>`;

/** A soft box for a quoted message or a note. `body` is HTML. */
export const emailNote = (body: string): string =>
  `<div style="margin:0 0 22px;padding:16px 18px;border-radius:12px;background:${COLOR.soft};color:#374151;font-size:15px;line-height:1.65;">${body}</div>`;

/** A message the sender wrote, set off with a blue rule. `text` is escaped here; line breaks kept. */
export const emailQuote = (text: string): string =>
  `<div style="margin:0 0 22px;padding:2px 0 2px 16px;border-left:3px solid ${COLOR.brandLight};color:#374151;font-size:15px;line-height:1.65;white-space:pre-wrap;">${escapeEmailHtml(text)}</div>`;

/** Label/value rows in a bordered box. Values are HTML. */
export const emailDetails = (rows: Array<[string, string]>): string => `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${COLOR.line};border-radius:12px;border-collapse:separate;">
    ${rows.map(([label, value], index) => {
      const top = index ? `border-top:1px solid ${COLOR.line};` : "";
      return `<tr>
      <td style="padding:12px 16px;${top}color:${COLOR.muted};font-size:13px;width:38%;vertical-align:top;">${label}</td>
      <td style="padding:12px 16px;${top}color:${COLOR.ink};font-size:14px;font-weight:600;word-break:break-word;">${value}</td>
    </tr>`;
    }).join("")}
  </table>`;

/** Numbered steps: [title, description], both HTML. */
export const emailSteps = (steps: Array<[string, string]>): string => `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
    ${steps.map(([title, body], index) => `<tr>
      <td valign="top" style="width:36px;padding:0 0 14px;">
        <div style="width:26px;height:26px;border-radius:50%;background:${COLOR.brandMuted};color:${COLOR.brandDark};font-size:13px;font-weight:700;text-align:center;line-height:26px;">${index + 1}</div>
      </td>
      <td valign="top" style="padding:2px 0 14px;">
        <div style="color:${COLOR.ink};font-size:14px;font-weight:700;">${title}</div>
        <div style="color:${COLOR.muted};font-size:13px;line-height:1.5;margin-top:2px;">${body}</div>
      </td>
    </tr>`).join("")}
  </table>`;

/** A round badge with a check or initials, optionally followed by text (HTML). */
export const emailBadgeRow = (badge: { text: string; tone?: Tone; size?: number }, beside?: string): string => {
  const [fg, bg] = TONES[badge.tone ?? "brand"];
  const size = badge.size ?? 44;
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 18px;"><tr>
    <td><div style="width:${size}px;height:${size}px;border-radius:50%;background:${bg};color:${fg};font-size:${Math.round(size * 0.42)}px;font-weight:800;text-align:center;line-height:${size}px;">${badge.text}</div></td>
    ${beside ? `<td style="padding-left:12px;">${beside}</td>` : ""}
  </tr></table>`;
};

export const emailCode = (code: string): string => `
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 18px;"><tr>
    ${code.split("").map((digit) => `<td style="padding:0 4px 0 0;"><div style="width:48px;height:60px;border:1px solid ${COLOR.brandBorder};background:${COLOR.brandTint};border-radius:12px;text-align:center;line-height:60px;font-size:28px;font-weight:800;color:${COLOR.header};font-family:${FONT};">${escapeEmailHtml(digit)}</div></td>`).join("")}
  </tr></table>`;

export type EmailLayoutInput = {
  /** Shown after the subject in the inbox list. Plain text. */
  preheader: string;
  /** The card's content, HTML. */
  body: string;
  /** The thin bar under the header. */
  accent?: string;
  /** One line above the footer, HTML (why the reader got this). */
  footerNote?: string;
  /** A link to help, for people with an RFPilot account. */
  helpUrl?: string;
};

export const renderEmailLayout = ({ preheader, body, accent = COLOR.brand, footerNote, helpUrl }: EmailLayoutInput): string => {
  const logo = emailLogoUrl();
  const mark = logo
    ? `<td style="padding-right:12px;"><img src="${escapeEmailHtml(logo)}" width="40" height="40" alt="" style="display:block;border:0;"></td>`
    : "";
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:${COLOR.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeEmailHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLOR.page};">
  <tr><td align="center" style="padding:32px 16px;">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:100%;font-family:${FONT};">
      <tr><td style="background:${COLOR.header};border-radius:16px 16px 0 0;padding:20px 32px;">
        <table role="presentation" cellpadding="0" cellspacing="0"><tr>
          ${mark}
          <td style="font-family:${FONT};font-size:24px;font-weight:800;line-height:1;letter-spacing:-.01em;"><span style="color:#ffffff;">RFP</span><span style="color:${COLOR.brandLight};font-weight:400;">ilot</span></td>
        </tr></table>
      </td></tr>
      <tr><td style="height:4px;background:${accent};line-height:4px;font-size:0;">&nbsp;</td></tr>
      <tr><td style="background:#ffffff;padding:36px 32px 32px;border-radius:0 0 16px 16px;color:${COLOR.body};font-size:15px;line-height:1.6;">
        ${body}
      </td></tr>
      <tr><td style="padding:22px 32px 0;text-align:center;color:${COLOR.faint};font-size:12px;line-height:1.6;">
        ${footerNote ? `${footerNote}<br>` : ""}RFPilot${helpUrl ? ` &nbsp;·&nbsp; <a href="${escapeEmailHtml(helpUrl)}" style="color:${COLOR.faint};">Help center</a>` : ""}
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
};

/** The dashboard address for a path, or null when FRONTEND_URL is not set. */
export const dashboardLink = (path: string): string | null => {
  const frontend = trimBase(process.env.FRONTEND_URL || "");
  return frontend ? `${frontend}${path}` : null;
};
