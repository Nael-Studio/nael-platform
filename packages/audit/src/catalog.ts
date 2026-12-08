import type {
  AuditActionDefinition,
  AuditActionOptions,
  AuditCatalogOptions,
  AuditUnknownActionPolicy,
} from './interfaces';

export interface ResolvedAuditAction extends AuditActionOptions {
  action: string;
  /** False when the catalog turned capture off, or refused an unknown action. */
  capture: boolean;
  catalogued: boolean;
}

/** `addProjectMember` → `Add project member`. */
export const humanizeOperation = (name: string): string => {
  const words = name
    .replace(/^.*\./, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/**
 * The action catalog: the human-readable side of the log. Resolves an
 * operation (and any `@Audit()` options on it) to the action that is stored,
 * and applies the unknown-action policy.
 */
export class AuditActionCatalog {
  private readonly byAction = new Map<string, AuditActionDefinition>();
  private readonly byOperation = new Map<string, AuditActionDefinition>();
  private readonly policy: AuditUnknownActionPolicy;
  private readonly enabled: boolean;

  constructor(options?: AuditCatalogOptions) {
    this.enabled = Boolean(options);
    this.policy = options?.unknownActions ?? 'allow';
    for (const definition of options?.actions ?? []) {
      this.byAction.set(definition.action, definition);
      for (const operation of definition.operations ?? []) {
        this.byOperation.set(operation, definition);
      }
    }
  }

  get unknownActionPolicy(): AuditUnknownActionPolicy {
    return this.policy;
  }

  has(action: string): boolean {
    return this.byAction.has(action);
  }

  get(action: string): AuditActionDefinition | undefined {
    return this.byAction.get(action);
  }

  list(): AuditActionDefinition[] {
    return Array.from(this.byAction.values());
  }

  /**
   * Resolve the action for an explicitly named action (manual `record()`).
   * Returns the catalog entry merged into a resolution, or the unknown-action
   * treatment.
   */
  resolveAction(action: string): ResolvedAuditAction {
    const entry = this.byAction.get(action);
    if (entry) {
      return { ...entry, action: entry.action, capture: entry.capture !== false, catalogued: true };
    }
    return this.unknown(action, action);
  }

  /**
   * Resolve an automatically captured operation. Order: `@Audit({ action })`,
   * then the catalog's `operations` mapping, then the operation name itself.
   * Decorator options win over the catalog entry's defaults.
   */
  resolveOperation(operation: string, decorator?: AuditActionOptions): ResolvedAuditAction {
    const entry = decorator?.action
      ? this.byAction.get(decorator.action)
      : (this.byOperation.get(operation) ?? this.byAction.get(operation));

    if (entry) {
      return {
        ...entry,
        ...stripUndefined(decorator),
        action: entry.action,
        capture: entry.capture !== false,
        catalogued: true,
      };
    }

    const base = this.unknown(decorator?.action ?? operation, operation);
    return { ...base, ...stripUndefined(decorator), action: base.action, capture: base.capture, catalogued: false };
  }

  private unknown(action: string, operation: string): ResolvedAuditAction {
    if (!this.enabled || this.policy === 'allow') {
      return { action, capture: true, catalogued: false, label: humanizeOperation(operation) };
    }
    if (this.policy === 'refuse') {
      return { action, capture: false, catalogued: false };
    }
    return {
      action: `uncatalogued.${action}`,
      capture: true,
      catalogued: false,
      label: humanizeOperation(operation),
      payload: 'summary',
    };
  }
}

const stripUndefined = <T extends object>(value: T | undefined): Partial<T> => {
  if (!value) {
    return {};
  }
  const out: Partial<T> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (inner !== undefined) {
      (out as Record<string, unknown>)[key] = inner;
    }
  }
  return out;
};
