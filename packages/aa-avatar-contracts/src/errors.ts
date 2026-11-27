export const AVATAR_ERROR_CODES = {
  INVALID_SCHEMA: 'INVALID_SCHEMA',
  INVALID_REFERENCE: 'INVALID_REFERENCE',
  INVALID_DIGEST: 'INVALID_DIGEST',
  INVALID_VERSION: 'INVALID_VERSION',
  INVALID_VALUE: 'INVALID_VALUE',
  INVALID_TIMESTAMP: 'INVALID_TIMESTAMP',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  UNSAFE_PATH: 'UNSAFE_PATH',
  DUPLICATE_ID: 'DUPLICATE_ID',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  LEGACY_AVATAR: 'LEGACY_AVATAR',
  SNAPSHOT_REQUIRED: 'SNAPSHOT_REQUIRED',
  INVALID_SIGNATURE: 'INVALID_SIGNATURE',
  GRAPH_MISMATCH: 'GRAPH_MISMATCH',
  EXPIRED: 'EXPIRED',
  ENTITLEMENT_REQUIRED: 'ENTITLEMENT_REQUIRED',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
} as const;

export type AvatarContractErrorCode =
  (typeof AVATAR_ERROR_CODES)[keyof typeof AVATAR_ERROR_CODES];

export class AvatarContractError extends Error {
  readonly code: AvatarContractErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: AvatarContractErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'AvatarContractError';
    this.code = code;
    this.details = details;
  }
}
