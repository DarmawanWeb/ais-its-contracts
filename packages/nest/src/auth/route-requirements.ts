import type {
  ApiKeyScope,
  Permission,
} from '@darmawanweb/ais-its-contracts/auth';
import type { Reflector } from '@nestjs/core';

import {
  API_KEY_SCOPES_KEY,
  IS_INTERNAL_KEY,
  IS_PUBLIC_KEY,
  PLATFORM_ADMIN_KEY,
  REQUIRED_PERMISSIONS_KEY,
} from './decorators.js';

/** The guard metadata of one route, with handler-level declarations taking precedence. */
export interface RouteRequirements {
  readonly internal: boolean;
  readonly public: boolean;
  /** Permissions of the handler and its controller (merged). */
  readonly permissions: readonly Permission[];
  /** API-key scopes, when the route accepts API keys. */
  readonly scopes: readonly ApiKeyScope[] | undefined;
  /** `@RequirePlatformAdmin()` on the handler or its controller. */
  readonly platformAdmin: boolean;
}

/**
 * Reads the auth metadata of a route as the `AuthGuard` applies it
 * (handler-level requirements win over controller-level openings): a
 * handler's own `@RequirePermissions` / `@AllowApiKey` /
 * `@RequirePlatformAdmin` protect it under a controller-level `@Public()`,
 * a handler-level `@Public()` opens it under a controller-level
 * `@RequirePlatformAdmin()`, and a controller-level `@AllowApiKey` does not
 * extend to handlers with their own `@RequirePermissions`. Shared by the
 * guard and the OpenAPI builder, so the document says what the guard does.
 */
export function routeRequirementsOf(
  reflector: Reflector,
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- Nest's handler and class targets
  handler: Function,
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- Nest's handler and class targets
  controller: Function,
): RouteRequirements {
  const targets = [handler, controller];
  const ownPermissions =
    reflector.get<Permission[] | undefined, string>(
      REQUIRED_PERMISSIONS_KEY,
      handler,
    ) ?? [];
  const ownScopes = reflector.get<readonly ApiKeyScope[] | undefined, string>(
    API_KEY_SCOPES_KEY,
    handler,
  );
  const ownPlatformAdmin =
    reflector.get<boolean | undefined, string>(PLATFORM_ADMIN_KEY, handler) ===
    true;
  const ownRequirements =
    ownPermissions.length > 0 || ownScopes !== undefined || ownPlatformAdmin;
  const publicHandler =
    reflector.get<boolean | undefined, string>(IS_PUBLIC_KEY, handler) === true;
  const publicController =
    reflector.get<boolean | undefined, string>(IS_PUBLIC_KEY, controller) ===
    true;
  return {
    internal:
      reflector.getAllAndOverride<boolean | undefined, string>(
        IS_INTERNAL_KEY,
        targets,
      ) === true,
    public: publicHandler || (publicController && !ownRequirements),
    permissions: reflector.getAllAndMerge<Permission[], string>(
      REQUIRED_PERMISSIONS_KEY,
      targets,
    ),
    platformAdmin:
      reflector.getAllAndOverride<boolean | undefined, string>(
        PLATFORM_ADMIN_KEY,
        targets,
      ) === true,
    scopes:
      ownScopes ??
      (ownPermissions.length > 0
        ? undefined
        : reflector.get<readonly ApiKeyScope[] | undefined, string>(
            API_KEY_SCOPES_KEY,
            controller,
          )),
  };
}
