import { describe, expect, it } from "vitest";
import {
  createNetLogRedactor,
  credentialForms,
  holdsCredential,
  REDACTED,
  redactText,
} from "../scripts/netlog-redaction.mjs";

// Stand-ins with the shape of a relay token. Neither is a credential.
const CREDENTIAL = "fabric-test-token.AbC123_-xyz.0987654321-not-a-secret";
const AWKWARD_CREDENTIAL = 'fabric test/token+with=odd"characters\\and?more';

const utf8 = (text: string) => new TextEncoder().encode(text);

function base64(...parts: Uint8Array[]): string {
  let binary = "";
  for (const part of parts) for (const byte of part) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A NetLog as Chrome leaves it on a pipe: it cannot seek back over the last comma. */
function pipedNetLog(credential: string): string {
  const dump = base64(utf8(`\u0001GET /${credential} HTTP/3`));
  return [
    '{"constants":{"logFormatVersion":1},',
    '"events":[',
    `{"params":{"url":"https://relay.test/${credential}"},"type":2},`,
    `{"params":{"bytes":"${dump}"},"type":3},`,
    `{"params":{"headers":[":path: /${encodeURIComponent(credential)}"]},"type":4},`,
    '],"polledData":{}}',
  ].join("\n");
}

describe("NetLog credential redaction", () => {
  it("recognises nothing when there is no credential to look for", () => {
    expect(credentialForms("")).toEqual([]);
    expect(credentialForms(undefined)).toEqual([]);
    expect(credentialForms(null)).toEqual([]);
  });

  it("lists the plain, encoded and byte-dump forms, longest first", () => {
    const forms = credentialForms(AWKWARD_CREDENTIAL);
    expect(forms).toContain(AWKWARD_CREDENTIAL);
    expect(forms).toContain(encodeURIComponent(AWKWARD_CREDENTIAL));
    expect(forms).toContain(JSON.stringify(AWKWARD_CREDENTIAL).slice(1, -1));
    expect(new Set(forms).size).toBe(forms.length);
    expect([...forms].sort((left, right) => right.length - left.length)).toEqual(forms);
  });

  it("finds the credential in a byte dump whatever surrounds it", () => {
    const forms = credentialForms(CREDENTIAL);
    for (let before = 0; before < 7; before += 1) {
      for (let after = 0; after < 4; after += 1) {
        const dump = base64(
          new Uint8Array(before).fill(0x41 + before),
          utf8(CREDENTIAL),
          new Uint8Array(after).fill(0x61 + after),
        );
        expect(holdsCredential(dump, forms), `${before} before, ${after} after`).toBe(true);
        const redacted = redactText(dump, forms);
        expect(redacted.replacements).toBe(1);
        expect(holdsCredential(redacted.text, forms)).toBe(false);
        // Nor does the credential's body survive at any alignment.
        const body = credentialForms(CREDENTIAL.slice(3, -3));
        expect(holdsCredential(redacted.text, body)).toBe(false);
      }
    }
  });

  it("replaces every occurrence and counts each one", () => {
    const forms = credentialForms(AWKWARD_CREDENTIAL);
    const text = [
      `plain ${AWKWARD_CREDENTIAL}`,
      `again ${AWKWARD_CREDENTIAL}`,
      `encoded ${encodeURIComponent(AWKWARD_CREDENTIAL)}`,
      `escaped ${JSON.stringify(AWKWARD_CREDENTIAL)}`,
    ].join("\n");
    const redacted = redactText(text, forms);
    expect(redacted.replacements).toBe(4);
    expect(holdsCredential(redacted.text, forms)).toBe(false);
    expect(redacted.text.split(REDACTED)).toHaveLength(5);
  });

  it("leaves text without the credential exactly as it was", () => {
    const forms = credentialForms(CREDENTIAL);
    const text = '{"events":[\n{"params":{"url":"https://relay.test/other"}}\n]}';
    expect(redactText(text, forms)).toEqual({ text, replacements: 0 });
    expect(holdsCredential(text, forms)).toBe(false);
  });

  it("catches a credential split across two chunks at every point", () => {
    const forms = credentialForms(CREDENTIAL);
    const log = pipedNetLog(CREDENTIAL);
    const whole = createNetLogRedactor(forms);
    const expected = whole.write(log) + whole.end();
    expect(whole.replacements).toBe(3);
    expect(holdsCredential(expected, forms)).toBe(false);

    for (let split = 0; split <= log.length; split += 1) {
      const redactor = createNetLogRedactor(forms);
      const first = redactor.write(log.slice(0, split));
      // Nothing is released until it has been checked against what follows.
      expect(holdsCredential(first, forms)).toBe(false);
      const written = first + redactor.write(log.slice(split)) + redactor.end();
      expect(written, `split at ${split}`).toBe(expected);
      expect(redactor.replacements, `split at ${split}`).toBe(3);
    }
  });

  it("gives the same trace whatever size the chunks arrive in", () => {
    const forms = credentialForms(AWKWARD_CREDENTIAL);
    const log = pipedNetLog(AWKWARD_CREDENTIAL);
    const whole = createNetLogRedactor(forms);
    const expected = whole.write(log) + whole.end();

    for (const size of [1, 2, 3, 7, 64, 4096]) {
      const redactor = createNetLogRedactor(forms);
      let written = "";
      for (let index = 0; index < log.length; index += size) {
        written += redactor.write(log.slice(index, index + size));
      }
      written += redactor.end();
      expect(written, `chunks of ${size}`).toBe(expected);
      expect(redactor.replacements, `chunks of ${size}`).toBe(whole.replacements);
      expect(holdsCredential(written, forms)).toBe(false);
    }
  });

  it("repairs the comma Chrome cannot remove on a pipe, so the trace parses", () => {
    const forms = credentialForms(CREDENTIAL);
    const log = pipedNetLog(CREDENTIAL);
    expect(() => JSON.parse(log)).toThrow();

    const redactor = createNetLogRedactor(forms);
    const written = redactor.write(log) + redactor.end();
    const parsed = JSON.parse(written) as { events: { params: Record<string, unknown> }[] };
    expect(parsed.events).toHaveLength(3);
    expect(parsed.events[0]?.params.url).toBe(`https://relay.test/${REDACTED}`);
  });
});
