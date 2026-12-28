/**
 * A path as a single shell word, for a line an operator is meant to copy.
 *
 * Printed paths get pasted. An unquoted one breaks on a space and, worse, hands whatever the
 * path contains to the shell -- so a directory name is enough to run something the reader did
 * not type. Single quotes take everything literally; the dance around an embedded quote is the
 * only case that needs care.
 */
export function shellQuote(p: string): string {
  return `'${p.split("'").join(`'"'"'`)}'`
}
