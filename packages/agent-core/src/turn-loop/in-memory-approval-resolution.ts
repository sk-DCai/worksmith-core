import type { ApprovalResolution, ApprovalResolutionPort } from './types.js';

export interface InMemoryApprovalResolution extends ApprovalResolutionPort {
  setResolution(resolution: ApprovalResolution): void;
  clearResolution(approvalId: string): void;
}

/** Hermetic fake for a user-facing approval store or DB adapter. */
export function createInMemoryApprovalResolution(): InMemoryApprovalResolution {
  const resolutions = new Map<string, ApprovalResolution>();
  return {
    setResolution(resolution) {
      resolutions.set(resolution.approvalId, structuredClone(resolution));
    },
    clearResolution(approvalId) {
      resolutions.delete(approvalId);
    },
    async getResolution({ approvalId }) {
      const resolution = resolutions.get(approvalId);
      return resolution ? structuredClone(resolution) : null;
    },
  };
}
