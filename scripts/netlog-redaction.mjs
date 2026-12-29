/**
 * Keeps the relay credential out of a Chromium NetLog.
 *
 * The credential rides in the WebTransport URL, so a NetLog of a relay session
 * contains it: as text in URLs and headers, and inside the base64 byte dumps
 * that the Everything capture mode records. These helpers recognise each of
 * those forms and replace them before the trace is written anywhere.
 */

import { Buffer } from "node:buffer";

export const REDACTED = "[redacted-credential]";

/**
 * Every form the credential can take in a NetLog. A byte dump holds it at one
 * of three alignments; for each, the base64 characters that depend only on the
 * credential's own bytes form a fixed run. Longest first, so a form that
 * contains another is replaced whole.
 */
export function credentialForms(credential) {
  if (typeof credential !== "string" || credential.length === 0) return [];
  const forms = new Set([
    credential,
    encodeURIComponent(credential),
    JSON.stringify(credential).slice(1, -1),
  ]);
  const bytes = Buffer.from(credential, "utf8");
  for (let offset = 0; offset < 3; offset += 1) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
    const encoded = padded.toString("base64").replace(/=+$/, "");
    const run = encoded.slice(Math.ceil((offset * 8) / 6), Math.floor((padded.length * 8) / 6));
    if (run.length > 0) forms.add(run);
  }
  return [...forms].sort((left, right) => right.length - left.length);
}

/** Replaces every form of the credential in a string and counts the replacements. */
export function redactText(text, forms) {
  let redacted = text;
  let replacements = 0;
  for (const form of forms) {
    const parts = redacted.split(form);
    replacements += parts.length - 1;
    redacted = parts.join(REDACTED);
  }
  return { text: redacted, replacements };
}

/** Whether a string still holds the credential in any recognised form. */
export function holdsCredential(text, forms) {
  return forms.some((form) => text.includes(form));
}

/**
 * Redacts a NetLog as it streams past. It holds back the tail of each chunk so
 * a credential split across two chunks is still caught, and never emits text it
 * has not checked.
 *
 * Chrome cannot seek on a pipe to remove the comma after the last event, which
 * would leave the trace invalid JSON; that comma is removed here.
 */
export function createNetLogRedactor(forms) {
  const holdBack = Math.max(4, ...forms.map((form) => form.length)) - 1;
  let carry = "";
  let replacements = 0;
  const clean = (text) => {
    const result = redactText(text, forms);
    replacements += result.replacements;
    return result.text.replaceAll(",\n]", "\n]");
  };
  return {
    /** How many times the credential has been replaced so far. */
    get replacements() {
      return replacements;
    },
    /** Takes the next chunk and returns the text that is now safe to write. */
    write(chunk) {
      const text = clean(carry + chunk);
      const keep = Math.min(holdBack, text.length);
      carry = text.slice(text.length - keep);
      return text.slice(0, text.length - keep);
    },
    /** Returns the held-back tail once the log has ended. */
    end() {
      const text = clean(carry);
      carry = "";
      return text;
    },
  };
}
