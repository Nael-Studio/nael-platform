import { AUDIT_METADATA_KEY, NO_AUDIT_METADATA_KEY } from './constants';
import type { AuditActionOptions } from './interfaces';

const define = (key: symbol, value: unknown, target: object, propertyKey?: string | symbol): void => {
  if (propertyKey === undefined) {
    Reflect.defineMetadata(key, value, target);
    return;
  }
  Reflect.defineMetadata(key, value, target, propertyKey);
};

/**
 * Record this handler (GraphQL resolver method or HTTP controller method).
 * On a GraphQL query or an HTTP GET this opts the handler in; on a mutation or
 * write it refines what is recorded.
 *
 * ```ts
 * @Audit({ action: 'member.add', target: { type: 'Member', id: 'input.userId' }, payload: 'summary' })
 * @Mutation(() => Member)
 * addMember(@Arg('input') input: AddMemberInput) { ... }
 * ```
 */
export const Audit = (options: AuditActionOptions = {}): MethodDecorator & ClassDecorator =>
  ((target: object, propertyKey?: string | symbol) => {
    define(AUDIT_METADATA_KEY, options, target, propertyKey);
  }) as MethodDecorator & ClassDecorator;

/** Never record this handler (or, on a class, any of its handlers) automatically. */
export const NoAudit = (): MethodDecorator & ClassDecorator =>
  ((target: object, propertyKey?: string | symbol) => {
    define(NO_AUDIT_METADATA_KEY, true, target, propertyKey);
  }) as MethodDecorator & ClassDecorator;

export interface HandlerAuditMetadata {
  /** Method-level `@Audit()` merged over class-level `@Audit()`. */
  options?: AuditActionOptions;
  /** A method-level `@Audit()` is present: opts a GraphQL query or HTTP GET in. */
  explicit: boolean;
  skip: boolean;
}

/** Reads `@Audit()` / `@NoAudit()` for a handler. Method-level wins over class-level. */
export const getHandlerAuditMetadata = (
  targetClass: Function | undefined,
  handlerName: string | symbol | undefined,
): HandlerAuditMetadata => {
  if (!targetClass) {
    return { skip: false, explicit: false };
  }
  const prototype = targetClass.prototype as object | undefined;
  const methodSkip =
    prototype && handlerName !== undefined
      ? Reflect.getMetadata(NO_AUDIT_METADATA_KEY, prototype, handlerName)
      : undefined;
  const classSkip = Reflect.getMetadata(NO_AUDIT_METADATA_KEY, targetClass);
  const methodOptions =
    prototype && handlerName !== undefined
      ? (Reflect.getMetadata(AUDIT_METADATA_KEY, prototype, handlerName) as AuditActionOptions | undefined)
      : undefined;
  const classOptions = Reflect.getMetadata(AUDIT_METADATA_KEY, targetClass) as AuditActionOptions | undefined;

  const options = methodOptions || classOptions ? { ...(classOptions ?? {}), ...(methodOptions ?? {}) } : undefined;
  // An explicit method-level @Audit() overrides a class-level @NoAudit().
  const skip = Boolean(methodSkip) || (Boolean(classSkip) && !methodOptions);
  return { options, skip, explicit: Boolean(methodOptions) };
};
