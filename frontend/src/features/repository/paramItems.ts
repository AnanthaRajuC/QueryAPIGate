import type { ParameterRule } from './api';

/** A list's items in words: their type - or "objects", for a list of objects (a step's for_each, ADR 0040). */
export function itemsLabel(items: ParameterRule['items']): string {
  return typeof items === 'object' && items !== null ? 'objects' : (items ?? 'string');
}

/** Whether a parameter is a list of objects: sent as a JSON array, never in a query string. */
export function isObjectList(rule: ParameterRule | undefined): boolean {
  return rule?.type === 'array' && typeof rule.items === 'object' && rule.items !== null;
}
