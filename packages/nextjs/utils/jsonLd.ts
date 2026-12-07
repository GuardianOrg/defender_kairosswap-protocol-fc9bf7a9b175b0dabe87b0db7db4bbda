/**
 * Serialize structured data for a JSON-LD <script> rendered via React
 * children (never dangerouslySetInnerHTML). The unicode escapes keep the
 * output free of <, >, and & so React's text escaping has nothing to touch
 * and no input can terminate the script tag.
 */
export const toJsonLdString = (data: unknown): string =>
  JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

/** 0x-prefixed hex (market ids, addresses). Reject anything else before it reaches markup. */
export const isHexId = (value: string): boolean => /^0x[0-9a-fA-F]+$/.test(value);
