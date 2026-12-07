import { shouldUseLinkedProvider, type LinkedProvider, type PasswordSignInFacts } from "../../auth/domain/linkedProviders";
import { emailDomain, isEmail, normalizeEmail } from "../domain/ssoRules";

/* The sign-in page asks for the email first, then shows the right next step: company SSO when
   an active connection covers the email's domain; Google or Microsoft ("social") for an account
   that never chose a password; otherwise the password form. An older account of unknown kind that
   is linked to Google or Microsoft gets the password form with `providers`, so the page can offer
   them beside it.

   An unknown email answers exactly like an account with a password. The answer does reveal that
   an account exists when it is "social" or carries providers; `/api/auth/login` already reveals
   that for any email (404 USER_NOT_FOUND), and this route is dashboard-only and limited per
   visitor more tightly than login, so it adds no faster way to list accounts. */
export type SignInMethod = "company" | "password" | "social";

export type DiscoverResult =
  | { kind: "validation" }
  | { kind: "found"; method: SignInMethod; providers?: LinkedProvider[] };

export const createDiscoverSignInMethod = (deps: {
  companySsoForDomain(domain: string): Promise<boolean>;
  passwordSignInFacts?(email: string): Promise<PasswordSignInFacts | null>;
}) =>
  async (rawEmail: unknown): Promise<DiscoverResult> => {
    const email = normalizeEmail(rawEmail);
    if (!isEmail(email)) return { kind: "validation" };
    if (await deps.companySsoForDomain(emailDomain(email))) return { kind: "found", method: "company" };
    const facts = deps.passwordSignInFacts ? await deps.passwordSignInFacts(email) : null;
    if (!facts || !shouldUseLinkedProvider(facts)) return { kind: "found", method: "password" };
    if (facts.passwordSet === false) return { kind: "found", method: "social", providers: facts.providers };
    return { kind: "found", method: "password", providers: facts.providers };
  };
