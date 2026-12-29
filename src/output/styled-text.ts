import type { CliStyledSpan } from '../core/cli-io.ts';

/** Spans of a line drawn on a terminal. Off a terminal a caller prints their text alone. */
export const plain = (text: string): CliStyledSpan => ({ text });
export const bold = (text: string): CliStyledSpan => ({ text, style: 'bold' });
export const dim = (text: string): CliStyledSpan => ({ text, style: 'dim' });
export const accent = (text: string): CliStyledSpan => ({ text, style: 'accent' });
