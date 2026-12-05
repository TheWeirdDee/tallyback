/** Server-side reads for public pages. Failures are returned as null, never thrown into a page. */
const API = process.env.API_ORIGIN ?? "http://localhost:4000";

export async function serverGet<T>(path: string, revalidate = 30): Promise<T | null> {
  try {
    const res = await fetch(`${API}/api/v1${path}`, {
      next: { revalidate },
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { data: T };
    return j.data;
  } catch {
    return null;
  }
}

/** Like serverGet, but tells a missing resource (404) apart from an outage, so a page can say which. */
export async function serverGetStatus<T>(
  path: string,
  revalidate = 30,
): Promise<{ data: T } | { missing: true } | { unavailable: true }> {
  try {
    const res = await fetch(`${API}/api/v1${path}`, {
      next: { revalidate },
      headers: { accept: "application/json" },
    });
    if (res.status === 404) return { missing: true };
    if (!res.ok) return { unavailable: true };
    const j = (await res.json()) as { data: T };
    return { data: j.data };
  } catch {
    return { unavailable: true };
  }
}

export interface ProofRun {
  runId: string;
  scenario: string;
  status: string;
  commitSha: string;
  deploymentId: string;
  startedAt: string;
  endedAt: string | null;
  conditions: Record<string, string | number | boolean>;
  links: { label: string; chainId: number; txHash: string }[];
  measurements: Record<string, unknown>;
  failures: { step: string; reason: string }[];
}
