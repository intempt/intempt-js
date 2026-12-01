/** contracts.md C-5.2 `flags` entry: a flag the server serves to this visitor. */
export interface ServedFlag {
  value: unknown;
  valueType: 'boolean' | 'string' | 'number' | 'json';
  variationId: string | number;
  variant: string | null;
}
