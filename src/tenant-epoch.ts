/**
 * Backwards-compatible `tenant-epoch.ts` facade re-exporting the multi-channel
 * `ScopeEpochDO` and `createScopeEpochClient` primitives from `./scope-epoch.ts`.
 */

export {
  createScopeEpochClient,
  createScopeEpochDurableObject,
  createTenantEpochClient,
  createTenantEpochDurableObject,
  DEFAULT_SCOPE_EPOCH_CHANNEL,
  formatCompositeScopeEpoch,
  normalizeScopeEpochChannel,
  SCOPE_EPOCH_WILDCARD_CHANNEL,
} from "./scope-epoch.ts";
export type {
  DurableObjectBaseConstructorLike,
  DurableObjectSqlCursorLike,
  DurableObjectSqlStorageLike,
  DurableObjectStateLike,
  DurableObjectStorageLike,
  ScopeEpochClient,
  ScopeEpochClientOptions,
  ScopeEpochDurableObjectClass,
  ScopeEpochNamespaceLike,
  ScopeEpochStubLike,
  TenantEpochClient,
  TenantEpochClientOptions,
  TenantEpochDurableObjectClass,
  TenantEpochNamespaceLike,
  TenantEpochStubLike,
} from "./scope-epoch.ts";
