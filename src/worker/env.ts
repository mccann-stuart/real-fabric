import { asMoqDraft, type MoqDraft, PINNED_MOQT_DRAFT } from "../shared/contracts";

/**
 * `wrangler types` narrows each `vars` entry to the literal currently in
 * `wrangler.jsonc`, which makes comparing it against any other value a type
 * error. Reading through here widens back to `string`, so the Gate 1 values can
 * move in configuration without a code change — which is the point of holding
 * them in configuration.
 */
export function configValue(value: string): string {
  return value;
}

export function configFlag(value: string): boolean {
  return configValue(value) === "true";
}

/**
 * Gate 1 is a claim about one draft. A trace recorded against another draft's
 * relay says nothing about the one in use, so the claim holds only while the
 * recorded trace names the pinned draft.
 *
 * `traceDraft` is the draft a recorded trace was taken on, or null when no
 * trace is recorded or it names no draft this build knows.
 */
export function recordedTransportTrace(config: {
  MOQT_DRAFT: string;
  MOQT_TRANSPORT_VERIFIED: string;
  MOQT_TRANSPORT_TRACE_DRAFT: string;
}): { verified: boolean; traceDraft: MoqDraft | null } {
  const traceDraft = configFlag(config.MOQT_TRANSPORT_VERIFIED)
    ? asMoqDraft(configValue(config.MOQT_TRANSPORT_TRACE_DRAFT))
    : null;
  const pinned = asMoqDraft(configValue(config.MOQT_DRAFT)) ?? PINNED_MOQT_DRAFT;
  return { verified: traceDraft !== null && traceDraft === pinned, traceDraft };
}

/**
 * Secrets never appear in `wrangler.jsonc`, so `wrangler types` cannot see
 * them. This is the declaration-merge point the generated file leaves open for
 * exactly that case — one optional secret, not a second copy of `Env`.
 */
declare global {
  interface Env {
    /** Provisioned Cloudflare MoQ publish+subscribe token; never put in vars. */
    MOQ_RELAY_TOKEN?: string;
  }
}
