/* Google and Microsoft accounts may have no password their owner knows: sign-up through either
   stores a random hash. `hasPassword` on the user records whether a person chose one; accounts
   from before the field was added have it unset, so it is unknown for them.

   A password sign-in that fails on an account with no chosen password, or on an account of
   unknown kind that is linked to Google or Microsoft, points the person at the provider instead
   of saying the password is incorrect. */
export type LinkedProvider = "google" | "microsoft";

export type PasswordSignInFacts = {
  /** true: the person chose a password; false: they never did; undefined: older account, unknown. */
  passwordSet?: boolean;
  providers: LinkedProvider[];
};

export const linkedProvidersOf = (account: {
  googleId?: unknown;
  federatedIdentities?: ReadonlyArray<{ provider?: unknown }> | null;
}): LinkedProvider[] => {
  const providers: LinkedProvider[] = [];
  if (typeof account.googleId === "string" && account.googleId) providers.push("google");
  if ((account.federatedIdentities ?? []).some((identity) => identity?.provider === "microsoft")) providers.push("microsoft");
  return providers;
};

export const passwordSetOf = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

/** Should a failed or offered password point the person at Google or Microsoft instead? */
export const shouldUseLinkedProvider = (facts: PasswordSignInFacts): boolean =>
  facts.passwordSet === false || (facts.passwordSet === undefined && facts.providers.length > 0);

const PROVIDER_LABEL: Record<LinkedProvider, string> = { google: "Google", microsoft: "Microsoft" };

/** Never says the password is incorrect: for these accounts it may be that none was ever set. */
export const linkedProviderMessage = (providers: LinkedProvider[]): string => {
  const names = providers.map((provider) => PROVIDER_LABEL[provider]);
  const via = names.length ? `${names.join(" or ")} sign-in` : "single sign-on";
  const action = names.length ? `Continue with ${names.join(" or ")}` : "Use your company sign-in";
  return `This account is set up for ${via}. ${action}, or use Forgot password to set a password.`;
};
