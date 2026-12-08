import { ConvexError, v } from "convex/values";

import { lookupKeys, storedSlug } from "../shared.js";

import { internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { internalMutation, mutation } from "./_generated/server.js";
import { lengthBounds, reserveResult } from "./validators.js";

/**
 * Hard cap, in UTF-16 code units (`string.length`), on the slug, `scope` and
 * `resourceRef` that `reserve` and `rename` write. It holds whatever `bounds`
 * the caller passes. `release` and the queries do not apply it, so rows stored
 * by an older version with longer values stay readable and removable.
 */
const MAX_INPUT_LENGTH = 1024;

/**
 * Reject malformed arguments with `ConvexError({ code: "INVALID_ARGUMENT" })`.
 * Expected slug rejections stay typed `{ ok: false, reason }` results; this
 * covers input no correct client sends (empty scope/ref, non-integer bounds,
 * and on writes a scope or ref over {@link MAX_INPUT_LENGTH}).
 */
function assertArgs(args: {
  bounds?: { maxLength: number; minLength: number };
  resourceRef?: string;
  scope: string;
}): void {
  const { bounds, resourceRef, scope } = args;
  // `reserve` and `rename` alone pass `bounds`; they are the size-capped writes.
  const isWrite = bounds !== undefined;
  const badBounds =
    isWrite &&
    !(
      Number.isInteger(bounds.minLength) &&
      Number.isInteger(bounds.maxLength) &&
      bounds.minLength <= bounds.maxLength
    );
  const oversized =
    isWrite &&
    (scope.length > MAX_INPUT_LENGTH ||
      (resourceRef ?? "").length > MAX_INPUT_LENGTH);
  if (scope === "" || resourceRef === "" || badBounds || oversized) {
    throw new ConvexError({
      code: "INVALID_ARGUMENT",
      message: `scope and resourceRef must be non-empty, and at most ${String(MAX_INPUT_LENGTH)} UTF-16 code units on reserve and rename; bounds must be integers with min <= max`,
    });
  }
}

/** Whether a slug to be written is empty, outside `bounds`, or over the cap. */
function slugOutOfBounds(
  slug: string,
  bounds: { maxLength: number; minLength: number },
): boolean {
  return (
    slug.length < Math.max(1, bounds.minLength) ||
    slug.length > Math.min(bounds.maxLength, MAX_INPUT_LENGTH)
  );
}

/**
 * The row holding `slug` in `scope`: looked up as sent (rows stored by versions
 * up to 0.2.0), then by its NFC form.
 */
async function findSlug(
  ctx: MutationCtx,
  scope: string,
  slug: string,
): Promise<Doc<"slugs"> | null> {
  const rows = await Promise.all(
    lookupKeys(slug).map((key) =>
      ctx.db
        .query("slugs")
        .withIndex("by_scope_slug", (q) => q.eq("scope", scope).eq("slug", key))
        .first(),
    ),
  );
  return rows.find((row) => row !== null) ?? null;
}

/** Delete every redirect in `scope` whose `field` is one of `keys`. */
async function deleteRedirects(
  ctx: MutationCtx,
  where: { field: "fromSlug" | "toSlug"; keys: string[]; scope: string },
): Promise<void> {
  const { field, keys, scope } = where;
  const index = field === "fromSlug" ? "by_scope_from" : "by_scope_to";
  const rows = await Promise.all(
    keys.map((key) =>
      ctx.db
        .query("redirects")
        .withIndex(index, (q) => q.eq("scope", scope).eq(field, key))
        .collect(),
    ),
  );
  for (const row of rows.flat()) {
    await ctx.db.delete("redirects", row._id);
  }
}

/** A slug moving from `fromSlug` to `toSlug` within `scope`. */
type SlugMove = { fromSlug: string; scope: string; toSlug: string };

/** Point every redirect in `scope` that ends at `fromSlug` at `toSlug`. */
async function repointRedirects(
  ctx: MutationCtx,
  move: SlugMove,
): Promise<void> {
  const inbound = await ctx.db
    .query("redirects")
    .withIndex("by_scope_to", (q) =>
      q.eq("scope", move.scope).eq("toSlug", move.fromSlug),
    )
    .collect();
  for (const row of inbound) {
    await ctx.db.patch("redirects", row._id, { toSlug: move.toSlug });
  }
}

/**
 * Upsert the redirect a rename leaves at `fromSlug`, the key the renamed row
 * was stored under (the 0.2.0 form for an older row).
 */
async function recordRedirect(ctx: MutationCtx, move: SlugMove): Promise<void> {
  const { fromSlug, scope, toSlug } = move;
  // Moving a 0.2.0 row to its NFC form keeps the same name: no redirect.
  const nfcFrom = storedSlug(fromSlug);
  if (nfcFrom === toSlug) {
    return;
  }
  // Store the redirect under the NFC form, like every new row, so a later
  // `reserve` of the name in any spelling deletes it, and drop one left under
  // a 0.2.0 row's old form. If another row already holds the NFC form (a
  // 0.2.0 row and a newer one can coexist), keep the old form so no redirect
  // starts at a live slug.
  let redirectFrom = fromSlug;
  if (nfcFrom !== fromSlug && (await findSlug(ctx, scope, nfcFrom)) === null) {
    redirectFrom = nfcFrom;
    await deleteRedirects(ctx, { field: "fromSlug", keys: [fromSlug], scope });
  }
  const existing = await ctx.db
    .query("redirects")
    .withIndex("by_scope_from", (q) =>
      q.eq("scope", scope).eq("fromSlug", redirectFrom),
    )
    .first();
  await (existing === null
    ? ctx.db.insert("redirects", { fromSlug: redirectFrom, scope, toSlug })
    : ctx.db.patch("redirects", existing._id, { toSlug }));
}

/**
 * Reserve `slug` for `resourceRef` within `scope`. The slug arrives already
 * normalized by the client and is stored in its NFC form; `bounds` re-guards
 * empty/oversized input at the trust boundary. If the slug was a live redirect
 * target's source, that stale redirect row is removed (the slug is a live name
 * again).
 *
 * @returns `{ ok: true }`, or `{ ok: false, reason }` where reason is
 * `SLUG_INVALID` (empty, outside `bounds` or over {@link MAX_INPUT_LENGTH}) or
 * `SLUG_TAKEN` (already held in scope).
 * @throws `INVALID_ARGUMENT` for an empty, or over-cap, `scope` or `resourceRef`.
 */
export const reserve = mutation({
  args: {
    bounds: lengthBounds,
    resourceRef: v.string(),
    scope: v.string(),
    slug: v.string(),
  },
  handler: async (ctx, args) => {
    assertArgs(args);
    const slug = storedSlug(args.slug);
    if (slugOutOfBounds(slug, args.bounds)) {
      return { ok: false, reason: "SLUG_INVALID" as const };
    }
    if ((await findSlug(ctx, args.scope, args.slug)) !== null) {
      return { ok: false, reason: "SLUG_TAKEN" as const };
    }
    await deleteRedirects(ctx, {
      field: "fromSlug",
      keys: lookupKeys(args.slug),
      scope: args.scope,
    });
    await ctx.db.insert("slugs", {
      resourceRef: args.resourceRef,
      scope: args.scope,
      slug,
    });
    return { ok: true };
  },
  returns: reserveResult,
});

/**
 * Release `slug` from `scope`. Idempotent — releasing an unheld slug is a no-op.
 * Uses `.first()` so a stray duplicate row degrades to releasing one row instead
 * of throwing. Also deletes all `redirects` rows whose `toSlug` equals the
 * released slug so that `redirectFor(old)` returns `null` after release rather
 * than pointing at a now-dead target.
 *
 * @returns `null`.
 */
export const release = mutation({
  args: { scope: v.string(), slug: v.string() },
  handler: async (ctx, args) => {
    assertArgs(args);
    const existing = await findSlug(ctx, args.scope, args.slug);
    if (existing !== null) {
      await ctx.db.delete("slugs", existing._id);
    }
    const released =
      existing === null ? lookupKeys(args.slug) : [existing.slug];
    await deleteRedirects(ctx, {
      field: "toSlug",
      keys: released,
      scope: args.scope,
    });
    return null;
  },
  returns: v.null(),
});

/**
 * Rename `fromSlug` to `toSlug` within `scope` and record a redirect. `toSlug`
 * arrives normalized; `bounds` re-guards it. On success the slug row is patched,
 * existing redirects that pointed at `fromSlug` are repointed to `toSlug` (so a
 * chain A→B→C collapses to A→C), and a single redirect row per `(scope,
 * fromSlug)` is upserted (patched if present, else inserted) to bound growth.
 * The redirect is keyed by the NFC form of `fromSlug`, also for a row 0.2.0
 * stored in the old form, unless another row holds that NFC form.
 *
 * Any redirect leaving `toSlug` is removed (the name is live again), so no
 * redirect ever starts at a live slug.
 *
 * Self-rename (`fromSlug === toSlug`) is rejected with `SLUG_TAKEN` before any
 * DB read, preventing a self-loop redirect from being created.
 *
 * `fromSlug` is not size-capped: it serves as a lookup key, so a value over the
 * cap writes nothing unless an older version stored it, and renaming such a
 * legacy row to a short `toSlug` is the way to bring it under the cap.
 *
 * @returns `{ ok: true }`, or `{ ok: false, reason }` where reason is
 * `SLUG_INVALID` (empty, outside `bounds` or over {@link MAX_INPUT_LENGTH}
 * `toSlug`), `SLUG_NOT_FOUND` (`fromSlug` not held), or `SLUG_TAKEN` (`toSlug`
 * already held or equals `fromSlug`).
 * @throws `INVALID_ARGUMENT` for an empty, or over-cap, `scope`.
 */
export const rename = mutation({
  args: {
    bounds: lengthBounds,
    fromSlug: v.string(),
    scope: v.string(),
    toSlug: v.string(),
  },
  handler: async (ctx, args) => {
    assertArgs(args);
    if (args.fromSlug === args.toSlug) {
      return { ok: false, reason: "SLUG_TAKEN" as const };
    }
    const toSlug = storedSlug(args.toSlug);
    if (slugOutOfBounds(toSlug, args.bounds)) {
      return { ok: false, reason: "SLUG_INVALID" as const };
    }
    const from = await findSlug(ctx, args.scope, args.fromSlug);
    if (from === null) {
      return { ok: false, reason: "SLUG_NOT_FOUND" as const };
    }
    if ((await findSlug(ctx, args.scope, args.toSlug)) !== null) {
      return { ok: false, reason: "SLUG_TAKEN" as const };
    }
    // The key the row was stored under (the 0.2.0 form for an older row).
    const move = { fromSlug: from.slug, scope: args.scope, toSlug };
    await ctx.db.patch("slugs", from._id, { slug: toSlug });

    // `toSlug` is a live name again: drop its own redirect first, so renaming
    // back (A->B, B->A) cannot repoint it into a self-loop A->A below.
    await deleteRedirects(ctx, {
      field: "fromSlug",
      keys: lookupKeys(args.toSlug),
      scope: args.scope,
    });
    await repointRedirects(ctx, move);
    await recordRedirect(ctx, move);
    return { ok: true };
  },
  returns: reserveResult,
});

/** Default and largest page size of {@link normalizeStoredSlugs}. */
const NORMALIZE_BATCH = 100;
const MAX_NORMALIZE_BATCH = 500;

/**
 * A row {@link normalizeStoredSlugs} left as is because its NFC form is taken.
 * `slug` is the value as stored (not NFC); `nfcSlug` is the taken NFC form. For
 * a `slugs` row, `resourceRef` holds `slug` and `heldBy` holds `nfcSlug`. For a
 * `redirects` row, `slug` redirects to `toSlug` and `nfcSlug` to `otherToSlug`.
 */
type Conflict = {
  heldBy?: string;
  nfcSlug: string;
  otherToSlug?: string;
  resourceRef?: string;
  scope: string;
  slug: string;
  table: "redirects" | "slugs";
  toSlug?: string;
};

const conflictValidator = v.object({
  heldBy: v.optional(v.string()),
  nfcSlug: v.string(),
  otherToSlug: v.optional(v.string()),
  resourceRef: v.optional(v.string()),
  scope: v.string(),
  slug: v.string(),
  table: v.union(v.literal("slugs"), v.literal("redirects")),
  toSlug: v.optional(v.string()),
});

/**
 * Key order of a logged conflict. The log line is output, so its order is set
 * here and not by the order of the object's keys.
 */
const CONFLICT_LOG_KEYS: readonly (keyof Conflict)[] = [
  "table",
  "scope",
  "slug",
  "nfcSlug",
  "resourceRef",
  "heldBy",
  "toSlug",
  "otherToSlug",
];

/**
 * A conflict as JSON, keys in {@link CONFLICT_LOG_KEYS} order, with every
 * non-ASCII UTF-16 code unit escaped as `\uXXXX`, so an old form and its NFC
 * form differ visibly in the logs and the values can be pasted into
 * `npx convex run` arguments as is.
 */
function asciiJson(conflict: Conflict): string {
  return JSON.stringify(conflict, [...CONFLICT_LOG_KEYS]).replaceAll(
    // No `u` flag: each match is one UTF-16 code unit from U+007F up.
    /[\u007F-\uFFFF]/g,
    // eslint-disable-next-line unicorn/prefer-code-point -- each match is one UTF-16 code unit, which the escape needs; codePointAt would type it number | undefined
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Move one `slugs` row stored by 0.2.0 to its NFC form, with the redirects that
 * point at it. Returns the conflict, and changes nothing, when another row
 * already holds the NFC form.
 */
async function normalizeSlugRow(
  ctx: MutationCtx,
  row: Doc<"slugs">,
): Promise<Outcome> {
  const slug = storedSlug(row.slug);
  if (slug === row.slug) {
    return "unchanged";
  }
  const holder = await ctx.db
    .query("slugs")
    .withIndex("by_scope_slug", (q) =>
      q.eq("scope", row.scope).eq("slug", slug),
    )
    .first();
  if (holder !== null) {
    return {
      heldBy: holder.resourceRef,
      nfcSlug: slug,
      resourceRef: row.resourceRef,
      scope: row.scope,
      slug: row.slug,
      table: "slugs",
    };
  }
  await moveSlugRow(ctx, row, slug);
  return "fixed";
}

/**
 * Patch `row` to `slug`, point the redirects that end at its old value at
 * `slug`, and drop any redirect that starts at `slug`.
 */
async function moveSlugRow(
  ctx: MutationCtx,
  row: Doc<"slugs">,
  slug: string,
): Promise<void> {
  await ctx.db.patch("slugs", row._id, { slug });
  await repointRedirects(ctx, {
    fromSlug: row.slug,
    scope: row.scope,
    toSlug: slug,
  });
  // The NFC form is a live name now, so no redirect may start at it.
  await deleteRedirects(ctx, {
    field: "fromSlug",
    keys: [slug],
    scope: row.scope,
  });
}

/** The live `slugs` row and the redirect that start at `slug` in `scope`. */
async function usesOf(
  ctx: MutationCtx,
  scope: string,
  slug: string,
): Promise<[Doc<"slugs"> | null, Doc<"redirects"> | null]> {
  return Promise.all([
    ctx.db
      .query("slugs")
      .withIndex("by_scope_slug", (q) => q.eq("scope", scope).eq("slug", slug))
      .first(),
    ctx.db
      .query("redirects")
      .withIndex("by_scope_from", (q) =>
        q.eq("scope", scope).eq("fromSlug", slug),
      )
      .first(),
  ]);
}

/**
 * Move one `redirects` row whose old name 0.2.0 stored to the NFC form of that
 * name. A redirect from a name that is live again is deleted, as `reserve`
 * does. Returns the conflict, and changes nothing, when another redirect already
 * starts at the NFC form.
 */
async function normalizeRedirectRow(
  ctx: MutationCtx,
  row: Doc<"redirects">,
): Promise<Outcome> {
  const fromSlug = storedSlug(row.fromSlug);
  if (fromSlug === row.fromSlug) {
    return "unchanged";
  }
  const [live, other] = await usesOf(ctx, row.scope, fromSlug);
  if (live !== null) {
    await ctx.db.delete("redirects", row._id);
    return "fixed";
  }
  if (other !== null) {
    return {
      nfcSlug: fromSlug,
      otherToSlug: other.toSlug,
      scope: row.scope,
      slug: row.fromSlug,
      table: "redirects",
      toSlug: row.toSlug,
    };
  }
  await ctx.db.patch("redirects", row._id, { fromSlug });
  return "fixed";
}

/** What {@link normalizeStoredSlugs} did with one row. */
type Outcome = "fixed" | "unchanged" | Conflict;

/** Normalize one page of `table`, one row after the other, in page order. */
async function normalizePage(
  ctx: MutationCtx,
  table: "redirects" | "slugs",
  paginationOpts: { cursor: null | string; numItems: number },
): Promise<{ continueCursor: string; isDone: boolean; outcomes: Outcome[] }> {
  const outcomes: Outcome[] = [];
  if (table === "slugs") {
    const result = await ctx.db.query("slugs").paginate(paginationOpts);
    for (const row of result.page) {
      outcomes.push(await normalizeSlugRow(ctx, row));
    }
    return {
      continueCursor: result.continueCursor,
      isDone: result.isDone,
      outcomes,
    };
  }
  const result = await ctx.db.query("redirects").paginate(paginationOpts);
  for (const row of result.page) {
    outcomes.push(await normalizeRedirectRow(ctx, row));
  }
  return {
    continueCursor: result.continueCursor,
    isDone: result.isDone,
    outcomes,
  };
}

/**
 * `batch`, or {@link NORMALIZE_BATCH} when omitted.
 *
 * @throws `INVALID_ARGUMENT` when `batch` is not an integer from 1 to 500.
 */
function batchSize(batch = NORMALIZE_BATCH): number {
  if (!Number.isInteger(batch) || batch < 1 || batch > MAX_NORMALIZE_BATCH) {
    throw new ConvexError({
      code: "INVALID_ARGUMENT",
      message: `batch must be an integer from 1 to ${String(MAX_NORMALIZE_BATCH)}`,
    });
  }
  return batch;
}

/**
 * Where the next run of {@link normalizeStoredSlugs} starts after `page` of
 * `table`: the next page, then `redirects` from the start, then `null` (done).
 */
function nextPage(
  table: "redirects" | "slugs",
  page: { continueCursor: string; isDone: boolean },
): null | { cursor: null | string; table: "redirects" | "slugs" } {
  if (!page.isDone) {
    return { cursor: page.continueCursor, table };
  }
  return table === "slugs" ? { cursor: null, table: "redirects" } : null;
}

/**
 * One-off fix-up for rows stored by 0.2.0 and earlier, which could hold a slug
 * that is not in NFC form (a letter that composes only after lowercasing, such
 * as "h" + U+0331 for "H̱"). Pages through `slugs`, then `redirects`, and moves
 * each such slug or old name to its NFC form. A row whose NFC form another row
 * already holds is left as is and reported in `conflicts` (and logged), so the
 * host can decide which resource keeps the name. Idempotent: rows already in
 * NFC form are skipped. Schedules itself for the next page until both tables
 * are done, so one call from `npx convex run` fixes everything.
 *
 * @returns This page's counts: rows `fixed`, `conflicts` left, and whether this
 * was the last page of the last table.
 * @throws `INVALID_ARGUMENT` when `batch` is not an integer from 1 to 500.
 */
export const normalizeStoredSlugs = internalMutation({
  args: {
    batch: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
    table: v.optional(v.union(v.literal("slugs"), v.literal("redirects"))),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ conflicts: Conflict[]; fixed: number; isDone: boolean }> => {
    const table = args.table ?? "slugs";
    const batch = batchSize(args.batch);
    const page = await normalizePage(ctx, table, {
      cursor: args.cursor ?? null,
      numItems: batch,
    });
    const fixed = page.outcomes.filter((outcome) => outcome === "fixed").length;
    const conflicts = page.outcomes.filter(
      (outcome): outcome is Conflict => typeof outcome === "object",
    );
    for (const conflict of conflicts) {
      console.warn(
        `normalizeStoredSlugs: NFC form already taken ${asciiJson(conflict)}`,
      );
    }
    const next = nextPage(table, page);
    if (next !== null) {
      await ctx.scheduler.runAfter(0, internal.mutations.normalizeStoredSlugs, {
        ...next,
        batch,
      });
    }
    return { conflicts, fixed, isDone: next === null };
  },
  returns: v.object({
    conflicts: v.array(conflictValidator),
    fixed: v.number(),
    isDone: v.boolean(),
  }),
});

/**
 * Test/repair escape hatch: insert a `slugs` row with no uniqueness check.
 * `internalMutation`, so it never becomes part of the public client API. Used to
 * simulate a stray duplicate `(scope, slug)` row (Convex indexes are not unique
 * constraints) and verify reads degrade via `.first()` instead of throwing.
 *
 * @returns `null`.
 */
export const insertRaw = internalMutation({
  args: { resourceRef: v.string(), scope: v.string(), slug: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.insert("slugs", {
      resourceRef: args.resourceRef,
      scope: args.scope,
      slug: args.slug,
    });
    return null;
  },
  returns: v.null(),
});

/**
 * Test/repair escape hatch: insert a `redirects` row directly. `internalMutation`,
 * never part of the public client API. Used to seed a `(scope, fromSlug)`
 * redirect that coexists with a live slug so `rename`'s upsert-patch branch (one
 * row per source) is exercised.
 *
 * @returns `null`.
 */
export const insertRedirectRaw = internalMutation({
  args: { fromSlug: v.string(), scope: v.string(), toSlug: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.insert("redirects", {
      fromSlug: args.fromSlug,
      scope: args.scope,
      toSlug: args.toSlug,
    });
    return null;
  },
  returns: v.null(),
});
