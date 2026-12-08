import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";
import { ConvexError } from "convex/values";

import type { SlugConstraints } from "../shared.js";
import {
  DEFAULT_MAX_LENGTH,
  DEFAULT_MIN_LENGTH,
  DEFAULT_SCOPE,
  normalizeSlug,
  slugKey,
  validateSlug,
} from "../shared.js";

import type { SlugsOptions, SlugWriteResult } from "./types.js";

/** Numeric length backstop forwarded to the component on each write. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
interface LengthBounds {
  maxLength: number;
  minLength: number;
}

/**
 * The slug component's function references, as exposed on the host via
 * `components.slugs`.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface SlugsComponent {
  mutations: {
    release: FunctionReference<
      "mutation",
      "internal",
      { scope: string; slug: string },
      null
    >;
    rename: FunctionReference<
      "mutation",
      "internal",
      { bounds: LengthBounds; fromSlug: string; scope: string; toSlug: string },
      SlugWriteResult
    >;
    reserve: FunctionReference<
      "mutation",
      "internal",
      {
        bounds: LengthBounds;
        resourceRef: string;
        scope: string;
        slug: string;
      },
      SlugWriteResult
    >;
  };
  queries: {
    redirectFor: FunctionReference<
      "query",
      "internal",
      { scope: string; slug: string },
      null | string
    >;
    resolve: FunctionReference<
      "query",
      "internal",
      { scope: string; slug: string },
      null | string
    >;
    slugForResource: FunctionReference<
      "query",
      "internal",
      { resourceRef: string; scope: string },
      null | string
    >;
  };
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
interface RunQueryCtx {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/index.d.ts; this change renames nothing there
  runQuery<Q extends FunctionReference<"query", "internal">>(
    reference: Q,
    args: FunctionArgs<Q>,
  ): Promise<FunctionReturnType<Q>>;
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
interface RunMutationCtx {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/index.d.ts; this change renames nothing there
  runMutation<M extends FunctionReference<"mutation", "internal">>(
    reference: M,
    args: FunctionArgs<M>,
  ): Promise<FunctionReturnType<M>>;
}

/**
 * Consumer-facing client for the unique slug / handle registry. The host owns
 * meaning and auth; it passes an opaque `resourceRef` and an optional `scope`.
 *
 * Slug validation (length, charset, reserved words) runs here against the
 * resolved {@link SlugsOptions}; the component re-guards length at the trust
 * boundary. An invalid write short-circuits to a typed result with no round-trip.
 *
 * @see https://oss.vllnt.com/packages/convex-slugs
 */
export class Slugs {
  private readonly defaultScope: string;
  private readonly foldCase: boolean;
  private readonly constraints: SlugConstraints;

  /**
   * @param component - The mounted component, `components.slugs`.
   * @param options - Scope, case folding and validation rules; see {@link SlugsOptions}.
   * @throws `ConvexError` with `data.code` `INVALID_OPTIONS` for an empty
   *   `defaultScope` or invalid length bounds.
   */
  constructor(
    private readonly component: SlugsComponent,
    options: SlugsOptions = {},
  ) {
    this.defaultScope = options.defaultScope ?? DEFAULT_SCOPE;
    this.foldCase = options.foldCase ?? true;
    const minLength = options.minLength ?? DEFAULT_MIN_LENGTH;
    const maxLength = options.maxLength ?? DEFAULT_MAX_LENGTH;
    if (
      this.defaultScope === "" ||
      !Number.isInteger(minLength) ||
      !Number.isInteger(maxLength) ||
      minLength < 0 ||
      maxLength < Math.max(1, minLength)
    ) {
      throw new ConvexError({
        code: "INVALID_OPTIONS",
        message:
          "Slugs options: defaultScope must be non-empty; minLength and maxLength must be integers with 0 <= minLength <= maxLength and maxLength >= 1",
      });
    }
    this.constraints = {
      maxLength,
      minLength,
      pattern: options.pattern,
      // Match reserved words on the same normalized form as slugs.
      reservedWords: (options.reservedWords ?? []).map((w) => this.norm(w)),
    };
  }

  /** The form a slug is validated and stored in. */
  private norm(slug: string): string {
    return normalizeSlug(slug, this.foldCase);
  }

  /** The key sent to the component, which also matches rows stored by 0.2.0. */
  private key(slug: string): string {
    return slugKey(slug, this.foldCase);
  }

  private scopeOf(scope: string | undefined): string {
    return scope ?? this.defaultScope;
  }

  private get bounds(): LengthBounds {
    return {
      maxLength: this.constraints.maxLength,
      minLength: this.constraints.minLength,
    };
  }

  /**
   * Reserve `slug` for `resourceRef`. Returns `{ ok: false, reason }` when the
   * slug is invalid (`SLUG_INVALID`), reserved (`SLUG_RESERVED`), or already held
   * (`SLUG_TAKEN`).
   *
   * @param ctx - A mutation or action context.
   * @param slug - Raw slug; normalized before validation and storage.
   * @param resourceRef - Opaque host reference that will hold the slug.
   * @param scope - Namespace; defaults to `defaultScope`.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  reserve(
    ctx: RunMutationCtx,
    slug: string,
    resourceRef: string,
    scope?: string,
  ): Promise<SlugWriteResult> {
    const reason = validateSlug(this.norm(slug), this.constraints);
    if (reason !== null) {
      return Promise.resolve({ ok: false, reason });
    }
    return ctx.runMutation(this.component.mutations.reserve, {
      bounds: this.bounds,
      resourceRef,
      scope: this.scopeOf(scope),
      slug: this.key(slug),
    });
  }

  /**
   * Release `slug` (idempotent — releasing an unheld slug is a no-op) and
   * delete the redirects that point at it.
   *
   * @param ctx - A mutation or action context.
   * @param slug - Raw slug; normalized before lookup.
   * @param scope - Namespace; defaults to `defaultScope`.
   */
  release(ctx: RunMutationCtx, slug: string, scope?: string): Promise<null> {
    return ctx.runMutation(this.component.mutations.release, {
      scope: this.scopeOf(scope),
      slug: this.key(slug),
    });
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
  /**
   * Rename `fromSlug` to `toSlug`, recording a redirect. The `toSlug` is
   * validated; an invalid target short-circuits to `{ ok: false, reason }`.
   * Returns `SLUG_NOT_FOUND` when `fromSlug` is not held and `SLUG_TAKEN` when
   * `toSlug` is held or equals `fromSlug`.
   *
   * @param ctx - A mutation or action context.
   * @param fromSlug - The currently held slug.
   * @param toSlug - The new slug; validated like `reserve`.
   * @param scope - Namespace; defaults to `defaultScope`.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  rename(
    ctx: RunMutationCtx,
    fromSlug: string,
    toSlug: string,
    scope?: string,
  ): Promise<SlugWriteResult> {
    const reason = validateSlug(this.norm(toSlug), this.constraints);
    if (reason !== null) {
      return Promise.resolve({ ok: false, reason });
    }
    return ctx.runMutation(this.component.mutations.rename, {
      bounds: this.bounds,
      fromSlug: this.key(fromSlug),
      scope: this.scopeOf(scope),
      toSlug: this.key(toSlug),
    });
  }

  /**
   * Resolve `slug` to its `resourceRef`, or `null`. Does not follow redirects.
   *
   * @param ctx - A query, mutation or action context.
   * @param slug - Raw slug; normalized before lookup.
   * @param scope - Namespace; defaults to `defaultScope`.
   */
  resolve(
    ctx: RunQueryCtx,
    slug: string,
    scope?: string,
  ): Promise<null | string> {
    return ctx.runQuery(this.component.queries.resolve, {
      scope: this.scopeOf(scope),
      slug: this.key(slug),
    });
  }

  /**
   * Where a renamed `slug` now points (the live slug, chains collapsed), or
   * `null`.
   *
   * @param ctx - A query, mutation or action context.
   * @param slug - Raw slug; normalized before lookup.
   * @param scope - Namespace; defaults to `defaultScope`.
   */
  redirectFor(
    ctx: RunQueryCtx,
    slug: string,
    scope?: string,
  ): Promise<null | string> {
    return ctx.runQuery(this.component.queries.redirectFor, {
      scope: this.scopeOf(scope),
      slug: this.key(slug),
    });
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
  /**
   * The slug currently held by `resourceRef`, or `null`.
   *
   * @param ctx - A query, mutation or action context.
   * @param resourceRef - Opaque host reference, compared exactly.
   * @param scope - Namespace; defaults to `defaultScope`.
   */
  slugForResource(
    ctx: RunQueryCtx,
    resourceRef: string,
    scope?: string,
  ): Promise<null | string> {
    return ctx.runQuery(this.component.queries.slugForResource, {
      resourceRef,
      scope: this.scopeOf(scope),
    });
  }
}

// eslint-disable-next-line unicorn/prefer-export-from -- the re-export form ships in dist/client/index.d.ts; this change keeps it
export type { SlugsOptions, SlugWriteResult };
