import mongoose from "mongoose";
import Proposal from "../../../../modal/proposalsModel";

/* Subscriptions phase 5d. How many proposals one member created in one organization, per UTC
   month, for the staff member usage page. Counts only: no title, content or status leaves here.
   The query names the organization and the member (index organizationId + userId + createdAt). */
export const mongoMemberProposals = {
  async createdByMonth(organizationId: string, userId: string, from: Date, to: Date): Promise<Map<string, number>> {
    if (!mongoose.isValidObjectId(organizationId) || !mongoose.isValidObjectId(userId)) return new Map();
    const rows = await Proposal.aggregate<{ _id: string; count: number }>([
      {
        $match: {
          organizationId: new mongoose.Types.ObjectId(organizationId),
          userId: new mongoose.Types.ObjectId(userId),
          createdAt: { $gte: from, $lt: to },
        },
      },
      { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" } }, count: { $sum: 1 } } },
    ]);
    return new Map(rows.map((row) => [row._id, row.count]));
  },
};
