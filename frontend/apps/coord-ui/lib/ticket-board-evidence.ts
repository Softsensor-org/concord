export interface LandingView {
  present: boolean;
  method?: string;
  baseRef?: string;
  commitSha?: string;
  provenanceStatus?: string;
  recordedAt?: string;
  evidence: string[];
}

export function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string');
}

export function landingForTicket(board: Record<string, unknown>, id: string): LandingView {
  const idx = (board.landing_index as Record<string, Record<string, unknown>>) || {};
  const rec = idx[id];
  if (!rec) return { present: false, evidence: [] };
  return {
    present: true,
    method: typeof rec.method === 'string' ? rec.method : undefined,
    baseRef: typeof rec.base_ref === 'string' ? rec.base_ref : undefined,
    commitSha:
      typeof rec.commit_sha === 'string' ? rec.commit_sha.slice(0, 9) : undefined,
    provenanceStatus:
      typeof rec.provenance_status === 'string' ? rec.provenance_status : undefined,
    recordedAt: typeof rec.recorded_at === 'string' ? rec.recorded_at : undefined,
    evidence: asStringArray(rec.evidence)
  };
}

export function prRefsForTicket(board: Record<string, unknown>, id: string): string[] {
  const idx = (board.pr_index as Record<string, unknown>) || {};
  const v = idx[id];
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (v == null) return [];
  return [String(v)];
}
