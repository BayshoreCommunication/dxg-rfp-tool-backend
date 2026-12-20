import type { Request, Response } from "express";
import crypto from "node:crypto";
import type { AuthRequest } from "../middleware/auth";
import { isAwaitingPlacement, ORGANIZATION_SETUP_REQUIRED } from "../src/modules/auth/infrastructure/mongo/organizationSetup";
import { ORGANIZATION_BLOCKED, OrganizationBlockedError } from "../src/modules/organizationBlock/domain";
import { organizationBlockGate } from "../src/modules/organizationBlock/organizationBlockGate";
import { organizationForEmailDomain } from "../src/modules/accessRequests/accessRequests";
import {
  authenticateGoogleIdentity,
  authenticateWithCredentials,
  authenticateAdminCredentials,
  getAuthenticatedUserAccount,
  getAuthenticatedAdminAccount,
  registerCustomerAccount,
  registerAdminAccount,
  requestAuthenticationOtp,
  resetCustomerPassword,
  requestAdminPasswordResetOtp,
  resetAdminPassword,
  verifyAuthenticationOtp,
  beginAuthenticatedSession,
  authenticationSessions,
} from "../src/modules/auth/composition";
import type { OtpPurpose } from "../src/modules/auth/domain/ports/otpPorts";
import { linkedProviderMessage } from "../src/modules/auth/domain/linkedProviders";
import { twoFactor } from "../src/modules/twoFactor/composition";
import type { PrimaryMethod } from "../src/modules/twoFactor/domain/secondFactorPolicy";

export const applicationUserResponse = (user: {
  id: string;
  name: string;
  email: string;
  role: string;
  phone?: string;
  company?: string;
  avatar?: string;
  createdAt?: Date;
  organizationId?: string;
}) => ({
  _id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
  phone: user.phone,
  company: user.company,
  avatar: user.avatar,
  createdAt: user.createdAt,
});

const refreshCookieName = () => process.env.NODE_ENV === "production"
  ? "__Host-rfpilot_refresh"
  : "rfpilot_refresh";
export const correlationId = (req: Request) => {
  const supplied = req.headers["x-correlation-id"];
  return typeof supplied === "string" && supplied.length <= 128
    ? supplied
    : crypto.randomUUID();
};
const setRefreshCookie = (res: Response, token: string, expiresAt: number) => {
  res.cookie(refreshCookieName(), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    expires: new Date(expiresAt),
  });
};
const clearRefreshCookie = (res: Response) => {
  res.clearCookie(refreshCookieName(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
  });
};
const cookieValue = (req: Request, name: string) => {
  const cookies = String(req.headers.cookie ?? "").split(";");
  for (const cookie of cookies) {
    const [key, ...value] = cookie.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return "";
};
export const isAuthorizedBff = (req: Request) => {
  const expected = process.env.BFF_SHARED_SECRET;
  const supplied = req.headers["x-rfpilot-bff-key"];
  if (!expected || typeof supplied !== "string") return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};
export const rejectInvalidBffCredential = (req: Request, res: Response) => {
  if (
    req.headers["x-rfpilot-bff-key"] !== undefined &&
    !isAuthorizedBff(req)
  ) {
    res.status(403).json({
      success: false,
      code: "BFF_AUTHORIZATION_INVALID",
      message: "BFF authorization is invalid",
    });
    return true;
  }
  return false;
};
const presentedRefreshToken = (req: Request) =>
  cookieValue(req, refreshCookieName()) ||
  (isAuthorizedBff(req) && typeof req.body?.refreshToken === "string"
    ? req.body.refreshToken
    : "");
// ORG-306: answered only to someone who proved the address (signup code or Google), so the name
// of the organization that verified the domain may be shown.
const domainMatchResponse = (organizationName: string) => ({
  success: false,
  code: "ORGANIZATION_DOMAIN_MATCH",
  errorCode: "ORGANIZATION_DOMAIN_MATCH",
  message: `${organizationName} already uses RFPilot with your email domain. Request access, or choose to create a separate organization.`,
  organizationName,
});
/* What a member of an organization that RFPilot staff blocked is told at sign-in (owner decision,
   2026-11-18): 403 with a code the dashboard shows a plain message for. Only someone who has just
   proved who they are (password, Google, company sign-in, second factor) ever gets this answer. */
export const respondOrganizationBlocked = (res: Response): void => {
  res.status(403).json({
    success: false,
    code: ORGANIZATION_BLOCKED.code,
    errorCode: ORGANIZATION_BLOCKED.code,
    message: ORGANIZATION_BLOCKED.message,
  });
};
/** For a sign-in handler's catch: answers and returns true when the session was refused for a block. */
export const respondIfOrganizationBlocked = (res: Response, error: unknown): boolean => {
  if (!(error instanceof OrganizationBlockedError)) return false;
  respondOrganizationBlocked(res);
  return true;
};
export const createSession = async (req: Request, res: Response, user: {
  id: string;
  organizationId?: string;
}) => {
  if (!user.organizationId) throw new Error("User has no organization membership");
  const session = await beginAuthenticatedSession({
    userId: user.id,
    organizationId: user.organizationId,
    correlationId: correlationId(req),
    userAgent: req.headers["user-agent"],
    ip: req.ip,
  });
  setRefreshCookie(res, session.refreshToken, session.refreshExpiresAt);
  return session;
};
export const bffRefreshResponse = (req: Request, session: {
  refreshToken: string;
  refreshExpiresAt: number;
}) => isAuthorizedBff(req) ? {
  refreshToken: session.refreshToken,
  refreshExpiresAt: session.refreshExpiresAt,
} : {};
export const bffRequestsAccountOnly = (req: Request) =>
  isAuthorizedBff(req) && req.body?.createSession === false;

/* ORG-303/304: a correct password (or SSO identity) is only the first step when
   the member has 2FA or their organization requires it. No session or access
   token is issued here; the client gets a short-lived challenge token that is
   only accepted by /api/auth/2fa/challenge or the /api/auth/2fa/enrolment pair.
   Returns true when it has answered the request. */
export const respondWithSecondFactorStep = async (
  req: Request,
  res: Response,
  user: { id: string; organizationId?: string },
  method: PrimaryMethod,
): Promise<boolean> => {
  if (!user.organizationId) return false;
  // Checked before 2FA so a member of a blocked organization never gets a challenge they can't use.
  // beginAuthenticatedSession refuses too; this is the same rule asked one step earlier.
  if (await organizationBlockGate.isBlocked(user.organizationId)) {
    respondOrganizationBlocked(res);
    return true;
  }
  // Checked before 2FA so an account waiting for DXG never gets a challenge it can't use.
  if (await isAwaitingPlacement(user.organizationId)) {
    res.status(403).json({
      success: false,
      code: ORGANIZATION_SETUP_REQUIRED.code,
      errorCode: ORGANIZATION_SETUP_REQUIRED.code,
      message: ORGANIZATION_SETUP_REQUIRED.message,
    });
    return true;
  }
  const next = await twoFactor.assessSignIn({ userId: user.id, organizationId: user.organizationId, method });
  if (next.step === "none") return false;
  res.status(200).json({
    success: true,
    twoFactorRequired: true,
    nextStep: next.step === "challenge" ? "two_factor_challenge" : "two_factor_enrolment",
    message: next.step === "challenge"
      ? "Enter the code from your authenticator app"
      : "Your organization requires two-factor authentication. Set it up to continue.",
    challengeToken: next.challengeToken,
    challengeExpiresAt: next.challengeExpiresAt,
  });
  return true;
};

/* ─────────────────────────────────────────
   POST /api/auth/send-otp
   Send signup OTP (spam check: reject if user already exists)
───────────────────────────────────────── */
export const sendSignupOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email } = req.body;
    if (!email) {
      res.status(400).json({ success: false, message: "Email is required" });
      return;
    }

    const normalizedEmail = email.toLowerCase().trim();

    const result = await requestAuthenticationOtp(normalizedEmail, "signup");
    if (result.kind === "account_exists") {
      res.status(409).json({
        success: false,
        message: "An account with this email already exists. Please sign in.",
      });
      return;
    }

    res.status(200).json({
      success: true,
      message: "Verification code sent to your email",
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    console.error("Send signup OTP error:", error);
    res.status(500).json({
      success: false,
      message: `Error sending verification code: ${errorMessage}`,
      error: errorMessage,
    });
  }
};

/* ─────────────────────────────────────────
   POST /api/auth/verify-otp
   Verify signup OTP (mark as verified, do not create account yet)
───────────────────────────────────────── */
export const verifySignupOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) {
      res.status(400).json({ success: false, message: "Email and OTP are required" });
      return;
    }

    const result = await verifyAuthenticationOtp(
      email.toLowerCase().trim(),
      otp.trim(),
      "signup",
    );
    if (result.kind === "not_found") {
      res.status(400).json({ success: false, message: "OTP not found or already used. Please request a new one." });
      return;
    }

    if (result.kind === "expired") {
      res.status(400).json({ success: false, message: "OTP has expired. Please request a new one." });
      return;
    }

    if (result.kind === "invalid") {
      res.status(400).json({ success: false, message: "Invalid OTP. Please try again." });
      return;
    }

    // ORG-306: the code proved this address, so naming the organization already using its company
    // domain reveals nothing to a stranger. The dashboard then offers "Request access".
    const match = await organizationForEmailDomain(email);
    res.status(200).json({
      success: true,
      message: "Email verified successfully",
      organizationMatch: match ? { name: match.name } : null,
    });
  } catch (error) {
    console.error("Verify signup OTP error:", error);
    res.status(500).json({
      success: false,
      message: "Error verifying OTP",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

/* ─────────────────────────────────────────
   POST /api/auth/register
   Create account (only after OTP verified)
───────────────────────────────────────── */
export const signUp = async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidBffCredential(req, res)) return;
    // ORG-306: on a company domain already in use, creating a separate organization is an explicit choice.
    if (req.body?.separateOrganization !== true) {
      const match = await organizationForEmailDomain(req.body?.email);
      if (match) {
        res.status(409).json(domainMatchResponse(match.name));
        return;
      }
    }
    const result = await registerCustomerAccount(req.body ?? {});
    if (result.kind === "validation") {
      res.status(400).json({ success: false, message: "Name, email, and password are required" });
      return;
    }
    if (result.kind === "invalid_password") {
      res.status(400).json({ success: false, message: "Password must be at least 8 characters" });
      return;
    }
    if (result.kind === "unverified") {
      res.status(403).json({
        success: false,
        message: "Email not verified. Please complete OTP verification first.",
      });
      return;
    }

    if (result.kind === "email_conflict") {
      res.status(409).json({ success: false, message: "User with this email already exists" });
      return;
    }

    const user = { ...result.user, _id: result.user.id, id: undefined };
    if (bffRequestsAccountOnly(req)) {
      res.status(201).json({
        success: true,
        message: "Account created successfully",
        user,
      });
      return;
    }

    const session = await createSession(req, res, result.user);
    res.status(201).json({
      success: true,
      message: "Account created successfully",
      user,
      accessToken: session.accessToken,
      tokenExpiresAt: session.expiresAt,
      tokenExpiresIn: session.expiresIn,
      sessionId: session.sessionId,
      ...bffRefreshResponse(req, session),
    });
  } catch (error) {
    console.error("Sign up error:", error);
    res.status(500).json({
      success: false,
      message: "Error during registration",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

/* ─────────────────────────────────────────
   POST /api/auth/login
   Sign in with email + password
───────────────────────────────────────── */
export const signInWithCredentials = async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidBffCredential(req, res)) return;
    const result = await authenticateWithCredentials(req.body ?? {}, "customer", { correlationId: correlationId(req) });
    if (result.kind === "validation") {
      res.status(400).json({ success: false, message: "Email and password are required" });
      return;
    }

    if (result.kind === "not_found") {
      res.status(404).json({
        success: false,
        message: "No account found with this email. Please create an account first.",
        errorCode: "USER_NOT_FOUND",
      });
      return;
    }

    if (result.kind === "wrong_password") {
      res.status(401).json({
        success: false,
        message: "Incorrect password. Please try again.",
        errorCode: "WRONG_PASSWORD",
      });
      return;
    }

    // Same status as a wrong password, so a dashboard without this code still shows a failure.
    if (result.kind === "use_linked_provider") {
      res.status(401).json({
        success: false,
        message: linkedProviderMessage(result.providers),
        errorCode: "USE_LINKED_PROVIDER",
        providers: result.providers,
      });
      return;
    }

    if (result.kind === "blocked") {
      res.status(403).json({
        success: false,
        message: "Your account has been blocked. Please contact support.",
        errorCode: "USER_BLOCKED",
      });
      return;
    }
    if (result.kind === "not_admin") {
      res.status(403).json({ success: false, message: "This account cannot use customer login." });
      return;
    }

    if (bffRequestsAccountOnly(req)) {
      res.status(201).json({
        success: true,
        message: "Admin account created successfully",
        user: applicationUserResponse(result.user),
      });
      return;
    }

    if (await respondWithSecondFactorStep(req, res, result.user, "password")) return;
    const session = await createSession(req, res, result.user);
    res.status(200).json({
      success: true,
      message: "Login successful",
      user: applicationUserResponse(result.user),
      accessToken: session.accessToken,
      tokenExpiresAt: session.expiresAt,
      tokenExpiresIn: session.expiresIn,
      sessionId: session.sessionId,
      ...bffRefreshResponse(req, session),
    });
  } catch (error) {
    if (respondIfOrganizationBlocked(res, error)) return;
    console.error("Sign in error:", error);
    res.status(500).json({
      success: false,
      message: "Error during login",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

/* ─────────────────────────────────────────────
   POST /api/auth/google
   Sign in with Google (create account if not exists)
───────────────────────────────────────────── */
export const signInWithGoogle = async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidBffCredential(req, res)) return;
    const result = await authenticateGoogleIdentity(req.body?.idToken, { separateOrganization: req.body?.separateOrganization === true });
    if (result.kind === "validation") {
      res.status(400).json({ success: false, message: "Google ID token is required" });
      return;
    }
    if (result.kind === "invalid_identity") {
      res.status(401).json({ success: false, message: "Invalid Google identity token" });
      return;
    }
    if (result.kind === "blocked") {
      res.status(403).json({
        success: false,
        message: "Your account has been suspended. Please contact support.",
      });
      return;
    }
    if (result.kind === "sso_required") {
      res.status(403).json({
        success: false,
        code: "SSO_REQUIRED",
        message: "Your company requires you to sign in with its own sign-in. Use \"Sign in with your company\".",
      });
      return;
    }

    if (result.kind === "domain_match") {
      res.status(409).json(domainMatchResponse(result.organizationName));
      return;
    }

    if (await respondWithSecondFactorStep(req, res, result.user, "sso")) return;
    const session = await createSession(req, res, result.user);
    res.status(200).json({
      success: true,
      message: result.isNewUser
        ? "Google account created and signed in successfully"
        : "Google sign in successful",
      isNewUser: result.isNewUser,
      user: applicationUserResponse(result.user),
      accessToken: session.accessToken,
      tokenExpiresAt: session.expiresAt,
      tokenExpiresIn: session.expiresIn,
      sessionId: session.sessionId,
      ...bffRefreshResponse(req, session),
    });
  } catch (error) {
    if (respondIfOrganizationBlocked(res, error)) return;
    console.error("Google sign in error:", error);
    res.status(500).json({
      success: false,
      message: "Error during Google sign in",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

/* ─────────────────────────────────────────────
   POST /api/auth/admin/signup
   Create admin account
───────────────────────────────────────────── */
export const signUpAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidBffCredential(req, res)) return;
    const result = await registerAdminAccount(
      req.body ?? {},
      process.env.ADMIN_SIGNUP_SECRET,
    );
    if (result.kind === "validation") {
      res.status(400).json({
        success: false,
        message: "Name, email, and password are required",
      });
      return;
    }

    if (result.kind === "invalid_password") {
      res.status(400).json({ success: false, message: "Password must be at least 8 characters" });
      return;
    }
    if (result.kind === "invalid_secret") {
      res.status(403).json({
        success: false,
        message: "Invalid admin signup secret.",
      });
      return;
    }

    if (result.kind === "email_conflict") {
      res
        .status(409)
        .json({ success: false, message: "User with this email already exists" });
      return;
    }

    const session = await createSession(req, res, result.user);
    res.status(201).json({
      success: true,
      message: "Admin account created successfully",
      user: applicationUserResponse(result.user),
      accessToken: session.accessToken,
      tokenExpiresAt: session.expiresAt,
      tokenExpiresIn: session.expiresIn,
      sessionId: session.sessionId,
      ...bffRefreshResponse(req, session),
    });
  } catch (error) {
    console.error("Admin sign up error:", error);
    res.status(500).json({
      success: false,
      message: "Error during admin registration",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

/* ─────────────────────────────────────────────
   POST /api/auth/admin/signin
   Admin-only sign in
───────────────────────────────────────────── */
export const signInAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidBffCredential(req, res)) return;
    const result = await authenticateAdminCredentials(req.body ?? {}, "admin", { correlationId: correlationId(req) });
    if (result.kind === "validation") {
      res.status(400).json({ success: false, message: "Email and password are required" });
      return;
    }

    if (result.kind === "not_found") {
      res.status(404).json({
        success: false,
        message: "No account found with this email.",
        errorCode: "USER_NOT_FOUND",
      });
      return;
    }

    if (result.kind === "wrong_password" || result.kind === "use_linked_provider") {
      res.status(401).json({
        success: false,
        message: "Incorrect password. Please try again.",
        errorCode: "WRONG_PASSWORD",
      });
      return;
    }

    if (result.kind === "not_admin") {
      res.status(403).json({
        success: false,
        message: "This account does not have admin access.",
        errorCode: "NOT_ADMIN",
      });
      return;
    }

    if (result.kind === "blocked") {
      res.status(403).json({
        success: false,
        message: "Your account has been blocked. Please contact support.",
        errorCode: "USER_BLOCKED",
      });
      return;
    }

    const session = await createSession(req, res, result.user);
    res.status(200).json({
      success: true,
      message: "Admin login successful",
      user: applicationUserResponse(result.user),
      accessToken: session.accessToken,
      tokenExpiresAt: session.expiresAt,
      tokenExpiresIn: session.expiresIn,
      sessionId: session.sessionId,
      ...bffRefreshResponse(req, session),
    });
  } catch (error) {
    console.error("Admin sign in error:", error);
    res.status(500).json({
      success: false,
      message: "Error during admin login",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

/* ─────────────────────────────────────────
   GET /api/auth/me
   Get current user
───────────────────────────────────────── */
export const getCurrentUser = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const lookup = req.user?.accountType === "admin"
      ? getAuthenticatedAdminAccount
      : getAuthenticatedUserAccount;
    const user = req.user?.userId ? await lookup(req.user.userId) : null;
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }
    res.status(200).json({ success: true, user: applicationUserResponse(user) });
  } catch (error) {
    console.error("Get current user error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching user",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

/* ─────────────────────────────────────────
   POST /api/auth/logout
───────────────────────────────────────── */
export const signOut = async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.userId && req.user.organizationId && req.user.sessionId) {
    await authenticationSessions.revokeSession({
      userId: req.user.userId,
      organizationId: req.user.organizationId,
      sessionId: req.user.sessionId,
      correlationId: correlationId(req),
    });
  }
  clearRefreshCookie(res);
  res.status(200).json({ success: true, message: "Signed out successfully" });
};

export const signOutSession = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    if (
      typeof req.body?.refreshToken === "string" &&
      !isAuthorizedBff(req)
    ) {
      res.status(403).json({
        success: false,
        code: "BFF_AUTHORIZATION_REQUIRED",
        message: "BFF authorization required",
      });
      return;
    }
    const refreshToken = presentedRefreshToken(req);
    if (refreshToken) {
      await authenticationSessions.revokePresented({
        refreshToken,
        correlationId: correlationId(req),
      });
    }
    clearRefreshCookie(res);
    res.status(200).json({
      success: true,
      message: "Signed out successfully",
    });
  } catch (error) {
    clearRefreshCookie(res);
    console.error("Refresh session logout error:", error);
    res.status(500).json({
      success: false,
      message: "Unable to confirm session revocation",
    });
  }
};

export const refreshSession = async (req: Request, res: Response): Promise<void> => {
  if (rejectInvalidBffCredential(req, res)) return;
  const rotationKey = req.headers['x-rfpilot-refresh-operation'];
  if (rotationKey !== undefined && (!isAuthorizedBff(req) || typeof rotationKey !== 'string' || !/^[a-f0-9]{64}$/.test(rotationKey))) {
    res.status(400).json({success:false, code:'INVALID_REFRESH_OPERATION', message:'Invalid refresh operation'});
    return;
  }
  const refreshToken = presentedRefreshToken(req);
  if (!refreshToken) {
    res.status(401).json({
      success: false,
      code: "REFRESH_SESSION_REQUIRED",
      message: "Refresh session required",
    });
    return;
  }
  let result: Awaited<ReturnType<typeof authenticationSessions.rotate>>;
  try {
    result = await authenticationSessions.rotate({
      refreshToken,
      ...(typeof rotationKey === 'string' ? { rotationKey } : {}),
      correlationId: correlationId(req),
      userAgent: req.headers["user-agent"],
      ip: req.ip,
    });
  } catch {
    // A lost database/audit response is retryable with the same operation.
    // Never clear a valid refresh cookie or expose credentials in error logs.
    res.status(503).set('Retry-After', '3').json({ success: false,
      code: 'AUTH_REFRESH_TEMPORARILY_UNAVAILABLE', message: 'Please retry session refresh shortly' });
    return;
  }
  if (result.kind !== "rotated") {
    clearRefreshCookie(res);
    res.status(401).json({
      success: false,
      code: "REFRESH_SESSION_EXPIRED",
      reason: result.kind,
      message: "Refresh session is invalid or expired",
    });
    return;
  }
  setRefreshCookie(res, result.refreshToken, result.refreshExpiresAt);
  res.status(200).json({
    success: true,
    accessToken: result.accessToken,
    tokenExpiresAt: result.expiresAt,
    tokenExpiresIn: result.expiresIn,
    sessionId: result.sessionId,
    ...bffRefreshResponse(req, result),
  });
};

export const signOutAll = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user?.userId || !req.user.organizationId) {
    res.status(401).json({ success: false, message: "Authentication required" });
    return;
  }
  const revoked = await authenticationSessions.revokeAll({
    userId: req.user.userId,
    organizationId: req.user.organizationId,
    correlationId: correlationId(req),
  });
  clearRefreshCookie(res);
  res.status(200).json({ success: true, revoked });
};

export const listSessions = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user?.userId || !req.user.organizationId) {
    res.status(401).json({ success: false, message: "Authentication required" });
    return;
  }
  const sessions = await authenticationSessions.listActive({
    userId: req.user.userId,
    organizationId: req.user.organizationId,
  });
  res.status(200).json({ success: true, sessions, currentSessionId: req.user.sessionId });
};

export const revokeSession = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user?.userId || !req.user.organizationId) {
    res.status(401).json({ success: false, message: "Authentication required" });
    return;
  }
  const revoked = await authenticationSessions.revokeSession({
    userId: req.user.userId,
    organizationId: req.user.organizationId,
    sessionId: req.params.id,
    correlationId: correlationId(req),
    reason: "user_revoked_device",
  });
  if (!revoked) {
    res.status(404).json({ success: false, message: "Session not found" });
    return;
  }
  if (req.params.id === req.user.sessionId) clearRefreshCookie(res);
  res.status(200).json({ success: true, revoked });
};

/* ─────────────────────────────────────────
   POST /api/auth/forgot-password/send-otp
   Request password reset OTP
───────────────────────────────────────── */
const createSendForgotPasswordOtp = (
  requestOtp: (email: string, purpose: OtpPurpose) => Promise<unknown>,
  purpose: OtpPurpose,
) => async (req: Request, res: Response): Promise<void> => {
  try {
    const { email } = req.body;
    if (!email) {
      res.status(400).json({ success: false, message: "Email is required" });
      return;
    }

    const normalizedEmail = email.toLowerCase().trim();

    await requestOtp(normalizedEmail, purpose);

    res.status(200).json({
      success: true,
      message: "If an account with this email exists, a reset code has been sent.",
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    console.error("Forgot password OTP error:", error);
    res.status(500).json({
      success: false,
      message: `Error sending reset code: ${errorMessage}`,
      error: errorMessage,
    });
  }
};

/* ─────────────────────────────────────────
   POST /api/auth/forgot-password/verify-otp
   Verify the forgot-password OTP
───────────────────────────────────────── */
const createVerifyForgotPasswordOtp = (purpose: OtpPurpose) =>
  async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) {
      res.status(400).json({ success: false, message: "Email and OTP are required" });
      return;
    }

    const result = await verifyAuthenticationOtp(
      email.toLowerCase().trim(),
      otp.trim(),
      purpose,
    );
    if (result.kind === "not_found") {
      res.status(400).json({ success: false, message: "OTP not found or already used. Please request a new one." });
      return;
    }

    if (result.kind === "expired") {
      res.status(400).json({ success: false, message: "OTP has expired. Please request a new one." });
      return;
    }

    if (result.kind === "invalid") {
      res.status(400).json({ success: false, message: "Invalid OTP. Please try again." });
      return;
    }

    res.status(200).json({ success: true, message: "OTP verified. You can now reset your password." });
  } catch (error) {
    console.error("Verify forgot-password OTP error:", error);
    res.status(500).json({
      success: false,
      message: "Error verifying OTP",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

/* ─────────────────────────────────────────
   POST /api/auth/forgot-password/reset
   Reset password (only if OTP was verified)
───────────────────────────────────────── */
const createResetPassword = (reset: typeof resetCustomerPassword) =>
  async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await reset(req.body ?? {});
    if (result.kind === "validation") {
      res.status(400).json({ success: false, message: "Email and new password are required" });
      return;
    }
    if (result.kind === "invalid_password") {
      res.status(400).json({ success: false, message: "Password must be at least 8 characters" });
      return;
    }

    if (result.kind === "unauthorized") {
      res.status(403).json({
        success: false,
        message: "Password reset not authorized. Please verify your OTP first.",
      });
      return;
    }

    if (result.kind === "not_found") {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    if (result.organizationId) {
      await authenticationSessions.revokeAll({
        userId: result.userId,
        organizationId: result.organizationId,
        correlationId: correlationId(req),
        reason: "password_reset",
      });
    }
    clearRefreshCookie(res);
    res.status(200).json({ success: true, message: "Password reset successfully. You can now sign in." });
  } catch (error) {
    console.error("Reset password error:", error);
    res.status(500).json({
      success: false,
      message: "Error resetting password",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

export const sendForgotPasswordOtp = createSendForgotPasswordOtp(requestAuthenticationOtp, "forgot-password");
export const verifyForgotPasswordOtp = createVerifyForgotPasswordOtp("forgot-password");
export const resetPassword = createResetPassword(resetCustomerPassword);

/* Admin password reset: same three steps, but the code is issued, verified
   and consumed under its own purpose and only an `admins` account is reset. */
export const sendAdminForgotPasswordOtp = createSendForgotPasswordOtp(requestAdminPasswordResetOtp, "admin-forgot-password");
export const verifyAdminForgotPasswordOtp = createVerifyForgotPasswordOtp("admin-forgot-password");
export const resetAdminForgotPassword = createResetPassword(resetAdminPassword);
