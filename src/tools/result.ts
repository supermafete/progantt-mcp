import { AccessDeniedError, NotFoundError } from '../projects.js';

export type TextResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

export function ok(payload: unknown): TextResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: isPlainObject(payload)
      ? (payload as Record<string, unknown>)
      : { value: payload },
  };
}

export function err(message: string): TextResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

export function withErrorMapping<T>(fn: () => Promise<T>): Promise<T | TextResult> {
  return fn().catch((e: unknown) => {
    if (e instanceof NotFoundError) return err(e.message);
    if (e instanceof AccessDeniedError) return err(e.message);
    if (e instanceof Error) return err(e.message);
    console.error('tool failed', e);
    return err('Internal error');
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
