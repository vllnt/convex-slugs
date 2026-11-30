import { ConvexError } from "convex/values";
import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";
import type { SlugsOptions, SlugWriteResult } from "./types.js";
import {
  DEFAULT_MAX_LENGTH,
  DEFAULT_MIN_LENGTH,
  DEFAULT_SCOPE,
  normalizeSlug,
  slugKey,
  validateSlug,
} from "../shared.js";
import type { SlugConstraints } from "../shared.js";

/** Numeric length backstop forwarded to the component on each write. */
interface LengthBounds {
  minLength: number;
  maxLength: number;
}

/**
 * The slug component's function references, as exposed on the host via
 * `components.slugs`.
 */
export interface SlugsComponent {
  mutations: {
    reserve: FunctionReference<
      "mutation",
      "internal",
      { scope: string; slug: string; resourceRef: string; bounds: LengthBounds },
      SlugWriteResult
    >;
    release: FunctionReference<
      "mutation",
      "internal",
      { scope: string; slug: string },
      null
    >;
    rename: FunctionReference<
      "mutation",
      "internal",
      { scope: string; fromSlug: string; toSlug: string; bounds: LengthBounds },
      SlugWriteResult
    >;
  };
  queries: {
    resolve: FunctionReference<
      "query",
      "internal",
      { scope: string; slug: string },
      string | null
    >;
    redirectFor: FunctionReference<
      "query",
      "internal",
      { scope: string; slug: string },
      string | null
    >;
    slugForResource: FunctionReference<
      "query",
      "internal",
      { scope: string; resourceRef: string },
      string | null
    >;
  };
}

interface RunQueryCtx {
  runQuery<Q extends FunctionReference<"query", "internal">>(
    reference: Q,
    args: FunctionArgs<Q>,
  ): Promise<FunctionReturnType<Q>>;
}

interface RunMutationCtx {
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
      minLength,
      maxLength,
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
      minLength: this.constraints.minLength,
      maxLength: this.constraints.maxLength,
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
      scope: this.scopeOf(scope),
      slug: this.key(slug),
      resourceRef,
      bounds: this.bounds,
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
      scope: this.scopeOf(scope),
      fromSlug: this.key(fromSlug),
      toSlug: this.key(toSlug),
      bounds: this.bounds,
    });
  }

  /**
   * Resolve `slug` to its `resourceRef`, or `null`. Does not follow redirects.
   *
   * @param ctx - A query, mutation or action context.
   * @param slug - Raw slug; normalized before lookup.
   * @param scope - Namespace; defaults to `defaultScope`.
   */
  resolve(ctx: RunQueryCtx, slug: string, scope?: string): Promise<string | null> {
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
  ): Promise<string | null> {
    return ctx.runQuery(this.component.queries.redirectFor, {
      scope: this.scopeOf(scope),
      slug: this.key(slug),
    });
  }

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
  ): Promise<string | null> {
    return ctx.runQuery(this.component.queries.slugForResource, {
      scope: this.scopeOf(scope),
      resourceRef,
    });
  }
}

export type { SlugsOptions, SlugWriteResult };
