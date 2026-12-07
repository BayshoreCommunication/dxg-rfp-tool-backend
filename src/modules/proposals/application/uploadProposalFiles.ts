import type { ProposalFileStoragePort } from "../domain/ports/proposalFileStoragePort";
import { PROPOSAL_FILE_PRIVATE_SEGMENT } from "./proposalFileAccess";

export type ProposalUploadFile = {
  fieldname: string;
  originalname: string;
  path: string;
  // Bytes received. Optional so older callers keep working; when it is
  // known, an empty file is refused before anything is stored.
  size?: number;
};

export type ProposalUploadScan = (
  localPath: string,
) => Promise<"clean" | "infected" | "unavailable" | "skipped">;

export class ProposalFileUploadError extends Error {
  constructor(
    public readonly code: "MALWARE_DETECTED" | "MALWARE_SCAN_UNAVAILABLE" | "FILE_EMPTY",
    message: string,
  ) {
    super(message);
  }
}

const safeObjectName = (name: string) =>
  name.replace(/[^a-zA-Z0-9._-]/g, "_");

export const createUploadProposalFiles = (dependencies: {
  storage: ProposalFileStoragePort;
  folderName: string;
  malwareScan: ProposalUploadScan;
  now?: () => number;
}) => async (input: {
  ownerUserId: string;
  files: ProposalUploadFile[];
}) => {
  if (input.files.length === 0) return { kind: "no_files" as const };
  // Checked for every file first, so a batch with an empty file stores none.
  const empty = input.files.find((file) => file.size === 0);
  if (empty) {
    throw new ProposalFileUploadError("FILE_EMPTY", `${empty.originalname} is empty. Choose a file with content.`);
  }
  const now = dependencies.now ?? Date.now;
  const results: Array<{
    fieldname: string;
    originalname: string;
    url: string;
  }> = [];
  for (const [index, file] of input.files.entries()) {
    const scan = await dependencies.malwareScan(file.path);
    if (scan === "infected") {
      throw new ProposalFileUploadError("MALWARE_DETECTED", "An uploaded file failed the malware scan.");
    }
    if (scan === "unavailable") {
      throw new ProposalFileUploadError("MALWARE_SCAN_UNAVAILABLE", "File scanning is temporarily unavailable.");
    }
    const objectKey = [
      dependencies.folderName,
      // The private segment marks the object as one that must be presigned to
      // read, and the owner id that follows is what authorizes that presign.
      PROPOSAL_FILE_PRIVATE_SEGMENT,
      input.ownerUserId,
      `${now()}-${index}-${safeObjectName(file.originalname)}`,
    ].join("/");
    const url = await dependencies.storage.upload({
      localPath: file.path,
      objectKey,
    });
    results.push({
      fieldname: file.fieldname,
      originalname: file.originalname,
      url,
    });
  }
  return { kind: "uploaded" as const, files: results };
};
