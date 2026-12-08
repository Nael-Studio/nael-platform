import type { FeatureFlagPatch, FeatureFlagRecord } from '../interfaces';

const LIST_FIELDS = ['enabledForUsers', 'disabledForUsers', 'enabledForRoles'] as const;

const PATCH_FIELDS = new Set<string>([
  ...LIST_FIELDS,
  'enabled',
  'description',
  'metadata',
  'rolloutPercentage',
  'updatedBy',
  'updatedAt',
]);

/** Trims, drops empties and de-duplicates a targeting list. */
export const normalizeList = (values: readonly string[]): string[] => [
  ...new Set(values.map((value) => String(value).trim()).filter(Boolean)),
];

/**
 * Drops `undefined` fields and normalizes targeting values, producing exactly
 * the fields a store should write.
 */
export const normalizePatch = (
  patch: FeatureFlagPatch & { updatedAt: Date },
): Partial<FeatureFlagRecord> => {
  const out: Partial<FeatureFlagRecord> = {};
  for (const [field, value] of Object.entries(patch)) {
    // Only known fields reach the store: a patch built from a request body must
    // not rename the key or write arbitrary (dotted) paths.
    if (value === undefined || !PATCH_FIELDS.has(field)) continue;
    (out as Record<string, unknown>)[field] = value;
  }
  for (const field of LIST_FIELDS) {
    const list = out[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      throw new Error(`${field} must be an array of strings`);
    }
    out[field] = normalizeList(list);
  }
  if (out.rolloutPercentage !== undefined) {
    const pct = Number(out.rolloutPercentage);
    if (!Number.isFinite(pct)) {
      throw new Error('rolloutPercentage must be a number between 0 and 100');
    }
    out.rolloutPercentage = Math.max(0, Math.min(100, pct));
  }
  return out;
};

export const applyPatch = (
  record: FeatureFlagRecord,
  patch: FeatureFlagPatch & { updatedAt: Date },
): FeatureFlagRecord => ({ ...record, ...normalizePatch(patch) });

export const cloneRecord = (record: FeatureFlagRecord): FeatureFlagRecord => ({
  ...record,
  ...(record.metadata ? { metadata: { ...record.metadata } } : {}),
  ...(record.enabledForUsers ? { enabledForUsers: [...record.enabledForUsers] } : {}),
  ...(record.disabledForUsers ? { disabledForUsers: [...record.disabledForUsers] } : {}),
  ...(record.enabledForRoles ? { enabledForRoles: [...record.enabledForRoles] } : {}),
});
