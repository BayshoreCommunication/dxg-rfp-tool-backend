import crypto from "node:crypto";
import type { PublicGrantPurpose } from "../domain/publicGrant";

export const hashPublicGrant = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
const newToken = () => crypto.randomBytes(32).toString("base64url");
const normalizeRecipient = (recipient?: string) => recipient?.trim().toLowerCase() ?? "";
const hashRecipient = (recipient: string) => crypto.createHash("sha256").update(recipient).digest("hex");

export type PublicGrantRecord = {
  organizationId: string; resourceId: string; purpose: PublicGrantPurpose;
  expiresAt: Date; maxUses?: number | null; useCount: number; revokedAt?: Date | null;
};
export type ConsumedPublicGrantRecord = PublicGrantRecord & {
  id: string;
  createdByUserId: string;
  recipientHash?: string | null;
};
export interface PublicAccessRepository {
  resourceOwned(resourceId: string, organizationId: string, userId: string): Promise<boolean>;
  create(input: PublicGrantRecord & { tokenHash: string; createdByUserId: string; recipientHash?: string | null }): Promise<{ id: string }>;
  consume(tokenHash: string, purpose: PublicGrantPurpose, resourceId: string, now: Date, recipientHash?: string | null): Promise<ConsumedPublicGrantRecord | null>;
  revoke(id: string, organizationId: string, reason: string): Promise<boolean>;
  /** The organization a link belongs to, read without using the link. Null for an unknown link. */
  organizationOf?(tokenHash: string): Promise<string | null>;
  /** The organization of a LIVE vendor:submit link for this proposal (not revoked, not expired, uses
      left), read without using it. Null for any other token, so a dead or view-only link tells
      the caller nothing. */
  liveVendorLinkOrganizationOf?(tokenHash: string, resourceId: string, now: Date): Promise<string | null>;
}

// Told after a vendor response link is issued, so the RFP's invited-vendor count stays current
// (ORG-403). It must not throw: the link exists either way.
export type VendorInvitedListener = (input: { organizationId: string; proposalId: string; createdByUserId: string }) => Promise<void>;

/* `organizationBlocked` is the organization block gate (organizationBlock). When it answers true
   for a link's organization the link answers as one that does not exist, and it is NOT used: no
   use is counted while the organization is blocked, so the link works as before after a
   reactivation (until its own expiry). Not given: nothing is blocked. */
export const createPublicAccessManager = (
  repository: PublicAccessRepository,
  onVendorInvited?: VendorInvitedListener,
  organizationBlocked?: (organizationId: string) => Promise<boolean>,
) => ({
  async issue(input: { organizationId: string; resourceId: string; purpose: PublicGrantPurpose; createdByUserId: string; expiresInHours?: number; maxUses?: number; recipient?: string }) {
    if (!await repository.resourceOwned(input.resourceId, input.organizationId, input.createdByUserId)) {
      throw new Error("Proposal not found for this organization");
    }
    const recipient = normalizeRecipient(input.recipient);
    if (input.purpose === "vendor:submit" && !recipient) {
      throw new Error("Recipient is required for vendor submission grants");
    }
    const token = newToken();
    const hours = Math.min(Math.max(input.expiresInHours ?? 168, 1), 720);
    const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000);
    const recipientHash = recipient ? hashRecipient(recipient) : null;
    const record = await repository.create({ ...input, tokenHash: hashPublicGrant(token), recipientHash, expiresAt, useCount: 0, maxUses: input.maxUses ?? null });
    if (input.purpose === "vendor:submit") {
      await onVendorInvited?.({ organizationId: input.organizationId, proposalId: input.resourceId, createdByUserId: input.createdByUserId });
    }
    return { id: record.id, token, expiresAt, purpose: input.purpose, resourceId: input.resourceId };
  },
  async validateAndConsume(input: {
    token: string;
    purpose: PublicGrantPurpose;
    resourceId: string;
    recipient?: string;
    allowRecipientlessVendorProposalRead?: boolean;
    allowAlternateVendorContact?: boolean;
  }) {
    const recipient = normalizeRecipient(input.recipient);
    if (
      input.purpose === "vendor:submit"
      && !recipient
      && !input.allowRecipientlessVendorProposalRead
      && !input.allowAlternateVendorContact
    ) return null;
    // Every public and vendor surface of an organization comes through here (vendor workspace,
    // drafts, uploads, finalize, receipts, revisions, the shared and public proposal pages).
    if (organizationBlocked && repository.organizationOf) {
      const organizationId = await repository.organizationOf(hashPublicGrant(input.token));
      if (organizationId && (await organizationBlocked(organizationId))) return null;
    }
    // Three states, and the repository tells them apart: a hash must match the
    // invited vendor, null means the route explicitly accepts any recipient,
    // and undefined means the caller never decided — which fails closed.
    // A recipientless read is an explicit decision, so it must send null;
    // sending undefined would be rejected before the grant is ever looked up.
    const unboundRecipient = input.purpose === "vendor:submit"
      && (input.allowAlternateVendorContact === true
        || (!recipient && input.allowRecipientlessVendorProposalRead === true));
    const recipientHash = unboundRecipient
      ? null
      : recipient
        ? hashRecipient(recipient)
        : undefined;
    return repository.consume(
      hashPublicGrant(input.token),
      input.purpose,
      input.resourceId,
      new Date(),
      recipientHash,
    );
  },
  revoke: repository.revoke,
});
