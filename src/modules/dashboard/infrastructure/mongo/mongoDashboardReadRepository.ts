import mongoose from "mongoose";
import EmailCampaign from "../../../../../modal/emailModel";
import Proposal from "../../../../../modal/proposalsModel";
import type { DashboardReadRepository } from "../../domain/ports/dashboardReadRepository";
import { tenantObjectId } from "../../../shared/tenancy/tenantContext";
import { requestActorFor, scopeProposalFilter } from "../../../identity/application/proposalAccess";

export const mongoDashboardReadRepository: DashboardReadRepository = {
  async getOwnedOverview(ownerUserId) {
    const userId = new mongoose.Types.ObjectId(ownerUserId);
    const organizationId = tenantObjectId();
    // The same set the Proposals page calls "All": archived proposals and
    // saved copies are excluded, and the same access scope applies, so the
    // dashboard total and the list agree.
    const ownedProposals = scopeProposalFilter(requestActorFor(ownerUserId), "view", {
      isArchived: { $ne: true },
      isCopy: { $ne: true },
    });
    const [totalProposals, emailRows, proposalViewRows, latestDocuments] =
      await Promise.all([
        Proposal.countDocuments(ownedProposals), // tenant-scoped: ownedProposals applies the access policy
        EmailCampaign.aggregate<{
          totalEmailSent: number;
          totalEmailClicked: number;
        }>([
          { $match: { userId, organizationId } },
          {
            $group: {
              _id: null,
              totalEmailSent: { $sum: "$sentCount" },
              totalEmailClicked: { $sum: "$clickedCount" },
            },
          },
        ]),
        Proposal.aggregate<{ totalProposalViews: number }>([
          { $match: ownedProposals },
          {
            $group: {
              _id: null,
              totalProposalViews: { $sum: "$viewsCount" },
            },
          },
        ]),
        Proposal.find(ownedProposals) // tenant-scoped: ownedProposals applies the access policy
          .sort({ createdAt: -1 })
          .limit(5)
          .select(
            "_id status isActive isFavorite viewsCount createdAt event contact",
          )
          .lean<Record<string, unknown>[]>(),
      ]);
    return {
      totals: {
        totalProposals,
        totalEmailSent: emailRows[0]?.totalEmailSent ?? 0,
        totalEmailClicked: emailRows[0]?.totalEmailClicked ?? 0,
        totalProposalViews: proposalViewRows[0]?.totalProposalViews ?? 0,
      },
      latestProposals: latestDocuments,
    };
  },
};
