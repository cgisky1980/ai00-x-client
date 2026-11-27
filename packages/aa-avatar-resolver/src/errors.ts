import { AVATAR_ERROR_CODES, AvatarContractError } from 'aa-avatar-contracts';
import type { AvatarContractErrorCode } from 'aa-avatar-contracts';

export const RESOLVER_FAILURES = {
  CANCELLED: 'CANCELLED',
  REGISTRY_UNAVAILABLE: 'REGISTRY_UNAVAILABLE',
  INVALID_REGISTRY_RESPONSE: 'INVALID_REGISTRY_RESPONSE',
  STALE_REGISTRY_RESPONSE: 'STALE_REGISTRY_RESPONSE',
  MISSING_PACKAGE: 'MISSING_PACKAGE',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  GRAPH_CYCLE: 'GRAPH_CYCLE',
  GRAPH_DEPTH_LIMIT: 'GRAPH_DEPTH_LIMIT',
  GRAPH_NODE_LIMIT: 'GRAPH_NODE_LIMIT',
  INCOMPATIBLE: 'INCOMPATIBLE',
  SIGNATURE_REJECTED: 'SIGNATURE_REJECTED',
  SIGNATURE_VERIFICATION_FAILED: 'SIGNATURE_VERIFICATION_FAILED',
  IMMUTABLE_REF_MISMATCH: 'IMMUTABLE_REF_MISMATCH',
  INVALID_CLIP_BLOB: 'INVALID_CLIP_BLOB',
  INVALID_DIRECTION: 'INVALID_DIRECTION',
  INVALID_PHASE: 'INVALID_PHASE',
  INVALID_ASSET_SELECTION: 'INVALID_ASSET_SELECTION',
  INVALID_REFERENCE: 'INVALID_REFERENCE',
  INVALID_VERSION: 'INVALID_VERSION',
  INVALID_PLAN: 'INVALID_PLAN',
} as const;

export type ResolverFailure = (typeof RESOLVER_FAILURES)[keyof typeof RESOLVER_FAILURES];

/** Contract error code plus a stable, resolver-specific failure reason. */
export class AvatarResolverError extends AvatarContractError {
  readonly reason: ResolverFailure;

  constructor(
    code: AvatarContractErrorCode,
    reason: ResolverFailure,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(code, message, { ...details, reason });
    this.name = 'AvatarResolverError';
    this.reason = reason;
  }
}

export function fail(
  code: AvatarContractErrorCode,
  reason: ResolverFailure,
  message: string,
  details: Readonly<Record<string, unknown>> = {},
): never {
  throw new AvatarResolverError(code, reason, message, details);
}

export function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    fail(AVATAR_ERROR_CODES.INVALID_VALUE, RESOLVER_FAILURES.CANCELLED, 'Avatar resolution was cancelled');
  }
}

export function isCancellation(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function isResolverError(error: unknown): error is AvatarResolverError {
  return error instanceof AvatarResolverError;
}

const OPTIONAL_RECOVERABLE = new Set<ResolverFailure>([
  RESOLVER_FAILURES.MISSING_PACKAGE,
  RESOLVER_FAILURES.VERSION_CONFLICT,
  RESOLVER_FAILURES.GRAPH_CYCLE,
  RESOLVER_FAILURES.GRAPH_DEPTH_LIMIT,
  RESOLVER_FAILURES.INCOMPATIBLE,
]);

/** Missing/conflicting optional edges may be omitted; trust failures may not. */
export function canOmitOptional(error: unknown): boolean {
  return isResolverError(error) && OPTIONAL_RECOVERABLE.has(error.reason);
}
