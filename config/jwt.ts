import type { SignOptions } from "jsonwebtoken";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";

const DEFAULT_JWT_SECRET = "your-secret-key-change-in-production";

const JWT_SECRET =
  process.env.JWT_SECRET || process.env.SECRET_KEY || DEFAULT_JWT_SECRET;

const ACCESS_TOKEN_EXPIRE_MINUTES = Math.max(
  1,
  Number.parseInt(process.env.ACCESS_TOKEN_EXPIRE_MINUTES || "15", 10) || 15,
);
const REFRESH_TOKEN_EXPIRE_DAYS = Math.max(
  1,
  Number.parseInt(process.env.REFRESH_TOKEN_EXPIRE_DAYS || "30", 10) || 30,
);
const JWT_EXPIRE = `${ACCESS_TOKEN_EXPIRE_MINUTES}m`;
const JWT_ISSUER = process.env.JWT_ISSUER || "rfpilot-api";
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || "rfpilot-web";

if (process.env.NODE_ENV === "production" && JWT_SECRET === DEFAULT_JWT_SECRET) {
  throw new Error("JWT_SECRET must be set in production");
}

export const TOKEN_EXPIRY_MS = ACCESS_TOKEN_EXPIRE_MINUTES * 60 * 1000;
export const REFRESH_TOKEN_EXPIRY_MS =
  REFRESH_TOKEN_EXPIRE_DAYS * 24 * 60 * 60 * 1000;

export interface TokenPayload {
  userId: string;
  email: string;
  role: string;
  organizationId?: string;
  sessionId?: string;
  roles?: string[];
  rolesVersion?: number;
  /** Set by the authenticate middleware from the stored account, never signed. */
  accountType?: "planner" | "admin";
}

export interface TokenResponse {
  accessToken: string;
  expiresAt: number; // Unix timestamp when token expires
  expiresIn: number; // Seconds until expiration
}

export type NotificationSocketTicketPayload = {
  userId: string;
  organizationId: string;
  sessionId: string;
};

const NOTIFICATION_SOCKET_TICKET_TTL_SECONDS = 30;
const NOTIFICATION_SOCKET_AUDIENCE = `${JWT_AUDIENCE}:notification-ws`;

// A short-lived capability for the direct, malware-scanned proposal upload
// route only. It cannot be used as a normal API access token.
const PROPOSAL_UPLOAD_AUDIENCE = `${JWT_AUDIENCE}:proposal-upload`;
export const generateProposalUploadTicket = (payload: TokenPayload) => {
  if (!payload.organizationId || !payload.sessionId) throw new Error("Active session required");
  return {
    ticket: jwt.sign({ ...payload, purpose: "proposal_upload" }, JWT_SECRET, {
      algorithm: "HS256", issuer: JWT_ISSUER, audience: PROPOSAL_UPLOAD_AUDIENCE,
      subject: payload.userId, expiresIn: 120, jwtid: crypto.randomUUID(),
    }),
    expiresAt: Date.now() + 120_000,
  };
};

export const verifyProposalUploadTicket = (ticket: string): TokenPayload => {
  const decoded = jwt.verify(ticket, JWT_SECRET, {
    algorithms: ["HS256"], issuer: JWT_ISSUER, audience: PROPOSAL_UPLOAD_AUDIENCE,
  }) as jwt.JwtPayload;
  if (decoded.purpose !== "proposal_upload" || typeof decoded.sub !== "string" ||
      typeof decoded.email !== "string" || typeof decoded.role !== "string" ||
      typeof decoded.organizationId !== "string" || typeof decoded.sessionId !== "string" ||
      typeof decoded.rolesVersion !== "number") throw new Error("Invalid proposal upload ticket");
  return {
    userId: decoded.sub, email: decoded.email, role: decoded.role,
    organizationId: decoded.organizationId, sessionId: decoded.sessionId,
    rolesVersion: decoded.rolesVersion,
  };
};

// Generate an access token using the configured lifetime.
export const generateAccessToken = (payload: TokenPayload): TokenResponse => {
  const accessToken = jwt.sign({
    email: payload.email,
    role: payload.role,
    organizationId: payload.organizationId,
    sessionId: payload.sessionId,
    roles: payload.roles,
    rolesVersion: payload.rolesVersion,
  }, JWT_SECRET, {
    expiresIn: JWT_EXPIRE,
    algorithm: "HS256",
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    subject: payload.userId,
    jwtid: crypto.randomUUID(),
  } as SignOptions);

  const expiresAt = Date.now() + TOKEN_EXPIRY_MS;
  const expiresIn = Math.floor(TOKEN_EXPIRY_MS / 1000); // Convert to seconds

  return {
    accessToken,
    expiresAt,
    expiresIn,
  };
};

export const generateNotificationSocketTicket = (
  payload: NotificationSocketTicketPayload,
) => {
  const ticket = jwt.sign(
    {
      purpose: "notification_ws",
      organizationId: payload.organizationId,
      sessionId: payload.sessionId,
    },
    JWT_SECRET,
    {
      expiresIn: NOTIFICATION_SOCKET_TICKET_TTL_SECONDS,
      algorithm: "HS256",
      issuer: JWT_ISSUER,
      audience: NOTIFICATION_SOCKET_AUDIENCE,
      subject: payload.userId,
      jwtid: crypto.randomUUID(),
    } as SignOptions,
  );
  return {
    ticket,
    expiresAt:
      Date.now() + NOTIFICATION_SOCKET_TICKET_TTL_SECONDS * 1000,
  };
};

export const verifyNotificationSocketTicket = (
  ticket: string,
): NotificationSocketTicketPayload => {
  try {
    const decoded = jwt.verify(ticket, JWT_SECRET, {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: NOTIFICATION_SOCKET_AUDIENCE,
    }) as jwt.JwtPayload;
    if (
      decoded.purpose !== "notification_ws" ||
      !decoded.sub ||
      typeof decoded.organizationId !== "string" ||
      typeof decoded.sessionId !== "string"
    ) {
      throw new Error("Required notification ticket claims are missing");
    }
    return {
      userId: decoded.sub,
      organizationId: decoded.organizationId,
      sessionId: decoded.sessionId,
    };
  } catch {
    throw new Error("Invalid or expired notification socket ticket");
  }
};

// Verify access token
export const verifyAccessToken = (token: string): TokenPayload => {
  try {
    const decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }) as jwt.JwtPayload;
    if (!decoded.sub || typeof decoded.email !== "string" || typeof decoded.role !== "string") {
      throw new Error("Required access-token claims are missing");
    }
    return {
      userId: decoded.sub,
      email: decoded.email,
      role: decoded.role,
      organizationId: typeof decoded.organizationId === "string" ? decoded.organizationId : undefined,
      sessionId: typeof decoded.sessionId === "string" ? decoded.sessionId : undefined,
      roles: Array.isArray(decoded.roles) ? decoded.roles.filter((role): role is string => typeof role === "string") : undefined,
      rolesVersion: typeof decoded.rolesVersion === "number" ? decoded.rolesVersion : undefined,
    };
  } catch (error) {
    throw new Error("Invalid or expired token", { cause: error });
  }
};

// Decode token without verification (to check expiry)
export const decodeToken = (token: string): jwt.JwtPayload | null => {
  try {
    return jwt.decode(token) as jwt.JwtPayload;
  } catch {
    return null;
  }
};
