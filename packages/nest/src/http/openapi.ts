import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  PROBLEM_CONTENT_TYPE,
  ProblemDetailsSchema,
} from '@darmawanweb/ais-its-contracts/api';
import {
  HTTP_HEADERS,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE_PATH,
} from '@darmawanweb/ais-its-contracts/auth';
import type { INestApplication } from '@nestjs/common';
import { ModulesContainer, Reflector } from '@nestjs/core';
import {
  DocumentBuilder,
  type OpenAPIObject,
  type SecuritySchemeObject,
  SwaggerModule,
} from '@nestjs/swagger';
import * as z from 'zod';

import {
  type RouteRequirements,
  routeRequirementsOf,
} from '../auth/route-requirements.js';
import { DOCS_PATH, OPENAPI_JSON_PATH } from './global-prefix.js';
import {
  API_KEY_SCOPES_EXTENSION,
  PLATFORM_ADMIN_DESCRIPTION,
  PLATFORM_ADMIN_ROLES_EXTENSION,
  PLATFORM_ADMIN_WITHOUT_API_KEYS_DESCRIPTION,
  SECURITY_SCHEMES,
} from './openapi-security.js';

/** A tag of the OpenAPI document. */
export interface OpenApiTag {
  readonly name: string;
  readonly description?: string | undefined;
}

/** Metadata of a service's OpenAPI document. */
export interface OpenApiOptions {
  readonly title: string;
  readonly description?: string | undefined;
  /** API version (usually the package version). */
  readonly version: string;
  readonly tags?: readonly (string | OpenApiTag)[] | undefined;
  /** `servers[].url`; default: none (same origin). */
  readonly servers?: readonly string[] | undefined;
  /**
   * Security schemes beyond the platform's `bearer`, `apiKey` and
   * `internalToken` (`components.securitySchemes`), by name, e.g.
   * `{ refreshCookie: REFRESH_COOKIE_SECURITY_SCHEME }` for operations
   * decorated with `@ApiCookieAuth('refreshCookie')`. Every scheme an
   * operation references must be declared (see {@link OpenApiSecurityError}).
   */
  readonly securitySchemes?:
    Readonly<Record<string, SecuritySchemeObject>> | undefined;
}

/**
 * The refresh token cookie of the auth service as an OpenAPI security scheme
 * (`apiKey` in the HttpOnly cookie `aisits_rt`, path `/api/v2/auth`).
 *
 * @example
 * openapi: { title, version, securitySchemes: { refreshCookie: REFRESH_COOKIE_SECURITY_SCHEME } }
 * // on the refresh and logout operations:
 * @Public() @ApiCookieAuth('refreshCookie') @Post('refresh') refresh() {}
 */
export const REFRESH_COOKIE_SECURITY_SCHEME: Readonly<SecuritySchemeObject> =
  Object.freeze({
    type: 'apiKey',
    in: 'cookie',
    name: REFRESH_TOKEN_COOKIE,
    description: `Refresh token (HttpOnly cookie ${REFRESH_TOKEN_COOKIE}, path ${REFRESH_TOKEN_COOKIE_PATH})`,
  });

/**
 * The document is invalid: operations reference security schemes that are
 * not declared (e.g. `@ApiCookieAuth('x')` without `securitySchemes.x`), or
 * `securitySchemes` redefines a platform scheme.
 */
export class OpenApiSecurityError extends Error {
  override readonly name = 'OpenApiSecurityError';

  /**
   * @param problems one line per undeclared reference or invalid
   *   declaration, e.g. `POST /api/v2/auth/refresh references undeclared scheme "x"`.
   */
  constructor(readonly problems: readonly string[]) {
    super(
      `Invalid OpenAPI security: ${problems.join('; ')}. ` +
        'Declare the schemes in OpenApiOptions.securitySchemes.',
    );
  }
}

/** Name of the shared problem details schema in `components.schemas`. */
export const PROBLEM_DETAILS_SCHEMA_NAME = 'ProblemDetails';

const HTTP_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const;

type SchemaObject = NonNullable<
  NonNullable<OpenAPIObject['components']>['schemas']
>[string];

/** The contracts `ProblemDetailsSchema` as an OpenAPI 3.0 schema object. */
function problemDetailsSchema(): SchemaObject {
  return z.toJSONSchema(ProblemDetailsSchema, {
    target: 'openapi-3.0',
  }) as SchemaObject;
}

/**
 * Declares the problem details schema and adds a `default` response
 * (`application/problem+json`) to every operation that has none, so that
 * generated clients know the error shape of spec §5.
 */
export function addProblemResponses(document: OpenAPIObject): OpenAPIObject {
  document.components ??= {};
  document.components.schemas ??= {};
  document.components.schemas[PROBLEM_DETAILS_SCHEMA_NAME] ??=
    problemDetailsSchema();
  for (const pathItem of Object.values(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (operation === undefined) continue;
      operation.responses.default ??= {
        description: 'Problem details (RFC 9457)',
        content: {
          [PROBLEM_CONTENT_TYPE]: {
            schema: {
              $ref: `#/components/schemas/${PROBLEM_DETAILS_SCHEMA_NAME}`,
            },
          },
        },
      };
    }
  }
  return document;
}

/**
 * What the `AuthGuard` requires on an operation, resolved from its route
 * handler (see {@link addPlatformAdminDescriptions}); `undefined` when the
 * handler is not known.
 */
export type OperationRequirementsResolver = (
  operation: object,
) => RouteRequirements | undefined;

/**
 * The platform administrator sentence that matches what the `AuthGuard`
 * does on an operation: {@link PLATFORM_ADMIN_DESCRIPTION} when it accepts
 * API keys, else {@link PLATFORM_ADMIN_WITHOUT_API_KEYS_DESCRIPTION} (`401
 * INVALID_API_KEY` for a key). Whether it accepts keys comes from the
 * guard's own reading of the route (`requirements`, with its precedence)
 * when given, else from the operation's `x-api-key-scopes`.
 */
export function platformAdminDescriptionOf(
  operation: object,
  requirements?: Pick<RouteRequirements, 'scopes'>,
): string {
  const scopes: unknown =
    requirements === undefined
      ? Reflect.get(operation, API_KEY_SCOPES_EXTENSION)
      : requirements.scopes;
  return Array.isArray(scopes) && scopes.length > 0
    ? PLATFORM_ADMIN_DESCRIPTION
    : PLATFORM_ADMIN_WITHOUT_API_KEYS_DESCRIPTION;
}

/**
 * Adds the platform administrator sentence ({@link platformAdminDescriptionOf})
 * to the description of every operation that requires a platform
 * administrator (`@RequirePlatformAdmin`, `x-required-roles:
 * ["super_admin"]`), keeping its own description first. An operation whose
 * own description already names `PLATFORM_ADMIN_REQUIRED` keeps it as it
 * is (a service's own wording).
 *
 * With `resolve` (as `buildOpenApiDocument` passes it), the guard's reading
 * of each route decides: `@nestjs/swagger` copies controller-level
 * extensions onto every route, while the guard lets handler-level
 * declarations win — a handler's own `@RequirePermissions` does not accept
 * a controller-level `@AllowApiKey`'s keys, and a handler-level `@Public()`
 * (or `@Internal()`) route under a controller-level
 * `@RequirePlatformAdmin()` gets no sentence and loses `x-required-roles`.
 */
export function addPlatformAdminDescriptions(
  document: OpenAPIObject,
  resolve?: OperationRequirementsResolver,
): OpenAPIObject {
  for (const pathItem of Object.values(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (operation === undefined) continue;
      const extensions = operation as unknown as Record<string, unknown>;
      const roles: unknown = extensions[PLATFORM_ADMIN_ROLES_EXTENSION];
      if (!Array.isArray(roles) || !roles.includes('super_admin')) continue;
      const requirements = resolve?.(operation);
      if (
        requirements !== undefined &&
        (requirements.public ||
          requirements.internal ||
          !requirements.platformAdmin)
      ) {
        // The guard does not check the role here.
        Reflect.deleteProperty(extensions, PLATFORM_ADMIN_ROLES_EXTENSION);
        continue;
      }
      const own = operation.description ?? '';
      if (own.includes('PLATFORM_ADMIN_REQUIRED')) continue;
      const sentence = platformAdminDescriptionOf(operation, requirements);
      operation.description = own === '' ? sentence : `${own}\n\n${sentence}`;
    }
  }
  return document;
}

/** The default `operationId` of `@nestjs/swagger` (`Controller_method[_version]`). */
function defaultOperationId(
  controllerKey: string,
  methodKey: string,
  version?: string,
): string {
  return version === undefined || version === ''
    ? `${controllerKey}_${methodKey}`
    : `${controllerKey}_${methodKey}_${version}`;
}

/**
 * The controller classes of an application by name (`ModulesContainer`);
 * empty when the container is not available.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- controller classes
function controllersByName(app: INestApplication): Map<string, Function[]> {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- controller classes
  const byName = new Map<string, Function[]>();
  let container: ModulesContainer;
  try {
    container = app.get(ModulesContainer, { strict: false });
  } catch {
    return byName;
  }
  for (const module of container.values()) {
    for (const wrapper of module.controllers.values()) {
      const controller: unknown = wrapper.metatype;
      if (typeof controller !== 'function') continue;
      const list = byName.get(controller.name) ?? [];
      if (!list.includes(controller)) list.push(controller);
      byName.set(controller.name, list);
    }
  }
  return byName;
}

/** Names of the security schemes referenced by the document and its operations, with where. */
function securityReferences(
  document: OpenAPIObject,
): { readonly scheme: string; readonly where: string }[] {
  const references: { scheme: string; where: string }[] = [];
  for (const requirement of document.security ?? [])
    for (const scheme of Object.keys(requirement))
      references.push({ scheme, where: 'the document' });
  for (const [path, pathItem] of Object.entries(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      for (const requirement of operation?.security ?? [])
        for (const scheme of Object.keys(requirement))
          references.push({
            scheme,
            where: `${method.toUpperCase()} ${path}`,
          });
    }
  }
  return references;
}

/**
 * Checks that every security scheme the document references is declared
 * in `components.securitySchemes` (OpenAPI 3: an undeclared name makes the
 * document invalid, and generated clients drop the requirement).
 *
 * @throws {OpenApiSecurityError} listing each undeclared reference.
 */
export function assertSecuritySchemesDeclared(document: OpenAPIObject): void {
  const declared = new Set(
    Object.keys(document.components?.securitySchemes ?? {}),
  );
  const problems = [
    ...new Set(
      securityReferences(document)
        .filter(({ scheme }) => !declared.has(scheme))
        .map(
          ({ scheme, where }) =>
            `${where} references undeclared scheme "${scheme}"`,
        ),
    ),
  ];
  if (problems.length > 0) throw new OpenApiSecurityError(problems);
}

const PLATFORM_SCHEME_NAMES: ReadonlySet<string> = new Set(
  Object.values(SECURITY_SCHEMES),
);

/**
 * Builds the OpenAPI document of an application that is created but not
 * necessarily initialized (no connection is needed): metadata, the bearer,
 * `X-API-Key` and `X-Internal-Token` security schemes (bearer is the default
 * requirement) plus `options.securitySchemes`, tags, problem responses and
 * the platform-administrator note of `@RequirePlatformAdmin` operations.
 *
 * @throws {OpenApiSecurityError} when an operation references an undeclared
 *   security scheme, or `securitySchemes` redefines a platform scheme.
 */
export function buildOpenApiDocument(
  app: INestApplication,
  options: OpenApiOptions,
): OpenAPIObject {
  const redefined = Object.keys(options.securitySchemes ?? {}).filter((name) =>
    PLATFORM_SCHEME_NAMES.has(name),
  );
  if (redefined.length > 0) {
    throw new OpenApiSecurityError(
      redefined.map(
        (name) =>
          `securitySchemes.${name} redefines a platform scheme (bearer, apiKey and internalToken are fixed)`,
      ),
    );
  }
  const builder = new DocumentBuilder()
    .setTitle(options.title)
    .setVersion(options.version)
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Access token (EdDSA JWT)',
      },
      SECURITY_SCHEMES.BEARER,
    )
    .addApiKey(
      {
        type: 'apiKey',
        in: 'header',
        name: HTTP_HEADERS.API_KEY,
        description: 'API key sk_<id>_<secret>',
      },
      SECURITY_SCHEMES.API_KEY,
    )
    .addApiKey(
      {
        type: 'apiKey',
        in: 'header',
        name: HTTP_HEADERS.INTERNAL_TOKEN,
        description: 'Service-to-service token',
      },
      SECURITY_SCHEMES.INTERNAL_TOKEN,
    )
    .addSecurityRequirements(SECURITY_SCHEMES.BEARER);
  for (const [name, scheme] of Object.entries(options.securitySchemes ?? {}))
    builder.addSecurity(name, { ...scheme });
  if (options.description !== undefined)
    builder.setDescription(options.description);
  for (const server of options.servers ?? []) builder.addServer(server);
  for (const tag of options.tags ?? []) {
    if (typeof tag === 'string') builder.addTag(tag);
    else builder.addTag(tag.name, tag.description);
  }
  // Operation ids are the default ones; recording them maps each operation
  // to its route handler, whose guard metadata decides the admin note.
  const routes = new Map<string, { controller: string; method: string }>();
  const raw = SwaggerModule.createDocument(app, builder.build(), {
    operationIdFactory: (controllerKey, methodKey, version) => {
      const id = defaultOperationId(controllerKey, methodKey, version);
      routes.set(id, { controller: controllerKey, method: methodKey });
      return id;
    },
  });
  const controllers = controllersByName(app);
  const reflector = new Reflector();
  const resolve: OperationRequirementsResolver = (operation) => {
    const operationId: unknown = Reflect.get(operation, 'operationId');
    const route =
      typeof operationId === 'string' ? routes.get(operationId) : undefined;
    const candidates =
      route === undefined ? undefined : controllers.get(route.controller);
    // Unknown, or two controller classes of the same name: the extensions decide.
    if (route === undefined || candidates?.length !== 1) return undefined;
    const [controller] = candidates;
    const prototype: unknown = controller?.prototype;
    const handler: unknown =
      typeof prototype === 'object' && prototype !== null
        ? Reflect.get(prototype, route.method)
        : undefined;
    if (controller === undefined || typeof handler !== 'function')
      return undefined;
    return routeRequirementsOf(reflector, handler, controller);
  };
  const document = addPlatformAdminDescriptions(
    addProblemResponses(raw),
    resolve,
  );
  assertSecuritySchemesDeclared(document);
  return document;
}

/** Serves Swagger UI at `/docs` and the document at `/openapi.json` (outside the prefix). */
export function setupSwagger(
  app: INestApplication,
  document: OpenAPIObject,
  title: string,
): void {
  SwaggerModule.setup(DOCS_PATH, app, document, {
    useGlobalPrefix: false,
    jsonDocumentUrl: OPENAPI_JSON_PATH,
    raw: ['json'],
    customSiteTitle: title,
  });
}

/** Writes a document as pretty JSON (with a trailing newline, for commits). */
export async function writeOpenApiDocument(
  document: OpenAPIObject,
  outFile: string,
): Promise<void> {
  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, serializeOpenApiDocument(document), 'utf8');
}

/** The committed form of a document: 2-space JSON with a final newline. */
export function serializeOpenApiDocument(document: OpenAPIObject): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
