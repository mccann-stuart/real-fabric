export declare const REDACTED: string;

export declare function credentialForms(credential: unknown): string[];

export declare function redactText(
  text: string,
  forms: readonly string[],
): { text: string; replacements: number };

export declare function holdsCredential(text: string, forms: readonly string[]): boolean;

export declare function createNetLogRedactor(forms: readonly string[]): {
  readonly replacements: number;
  write(chunk: string): string;
  end(): string;
};
