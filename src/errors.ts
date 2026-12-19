/** Error types used across Reelforge. Every error carries a stable machine-readable `code`. */

export class ReelforgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export interface ValidationIssue {
  /** Dot path to the offending value, for example `scenes[1].layers[0].from`. */
  path: string;
  message: string;
}

export class ValidationError extends ReelforgeError {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    const head = issues.slice(0, 5).map((i) => `${i.path || '<root>'}: ${i.message}`);
    const more = issues.length > 5 ? ` (+${issues.length - 5} more)` : '';
    super('ERR_VALIDATION', `Invalid video definition: ${head.join('; ')}${more}`);
    this.issues = issues;
  }
}

export class RenderError extends ReelforgeError {
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(code, message, options);
  }
}

export class EncoderError extends ReelforgeError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('ERR_ENCODER', message, options);
  }
}

export class BrowserError extends ReelforgeError {
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(code, message, options);
  }
}

export class StoreError extends ReelforgeError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('ERR_STORE', message, options);
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
