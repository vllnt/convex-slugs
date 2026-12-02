import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import { internalMutation, mutation } from "./_generated/server.js";
import type { MutationCtx } from "./_generated/server.js";
import { lengthBounds, reserveResult } from "./validators.js";
import { lookupKeys, storedSlug } from "../shared.js";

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
  scope: string;
  resourceRef?: string;
  bounds?: { minLength: number; maxLength: number };
}): void {
  const { scope, resourceRef, bounds } = args;
  // Only `reserve` and `rename` pass `bounds`; they are the size-capped writes.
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
  bounds: { minLength: number; maxLength: number },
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
  scope: string,
  field: "fromSlug" | "toSlug",
  keys: string[],
): Promise<void> {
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
    scope: v.string(),
    slug: v.string(),
    resourceRef: v.string(),
    bounds: lengthBounds,
  },
  returns: reserveResult,
  handler: async (ctx, args) => {
    assertArgs(args);
    const slug = storedSlug(args.slug);
    if (slugOutOfBounds(slug, args.bounds)) {
      return { ok: false, reason: "SLUG_INVALID" as const };
    }
    if ((await findSlug(ctx, args.scope, args.slug)) !== null) {
      return { ok: false, reason: "SLUG_TAKEN" as const };
    }
    await deleteRedirects(ctx, args.scope, "fromSlug", lookupKeys(args.slug));
    await ctx.db.insert("slugs", {
      scope: args.scope,
      slug,
      resourceRef: args.resourceRef,
    });
    return { ok: true };
  },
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
  returns: v.null(),
  handler: async (ctx, args) => {
    assertArgs(args);
    const existing = await findSlug(ctx, args.scope, args.slug);
    if (existing !== null) {
      await ctx.db.delete("slugs", existing._id);
    }
    const released =
      existing === null ? lookupKeys(args.slug) : [existing.slug];
    await deleteRedirects(ctx, args.scope, "toSlug", released);
    return null;
  },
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
 * Any redirect leaving `toSlug` is removed (it is a live name again), so no
 * redirect ever starts at a live slug.
 *
 * Self-rename (`fromSlug === toSlug`) is rejected with `SLUG_TAKEN` before any
 * DB read, preventing a self-loop redirect from being created.
 *
 * `fromSlug` is not size-capped: it is only a lookup key, so a value over the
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
    scope: v.string(),
    fromSlug: v.string(),
    toSlug: v.string(),
    bounds: lengthBounds,
  },
  returns: reserveResult,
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
    const fromSlug = from.slug;
    await ctx.db.patch("slugs", from._id, { slug: toSlug });

    // `toSlug` is a live name again: drop its own redirect first, so renaming
    // back (A->B, B->A) cannot repoint it into a self-loop A->A below.
    await deleteRedirects(ctx, args.scope, "fromSlug", lookupKeys(args.toSlug));

    const inbound = await ctx.db
      .query("redirects")
      .withIndex("by_scope_to", (q) =>
        q.eq("scope", args.scope).eq("toSlug", fromSlug),
      )
      .collect();
    for (const row of inbound) {
      await ctx.db.patch("redirects", row._id, { toSlug });
    }

    // Moving a 0.2.0 row to its NFC form keeps the same name: no redirect.
    const nfcFrom = storedSlug(fromSlug);
    if (nfcFrom === toSlug) {
      return { ok: true };
    }
    // Store the redirect under the NFC form, like every new row, so a later
    // `reserve` of the name in any spelling deletes it, and drop one left under
    // a 0.2.0 row's old form. If another row already holds the NFC form (a
    // 0.2.0 row and a newer one can coexist), keep the old form so no redirect
    // starts at a live slug.
    let redirectFrom = fromSlug;
    if (nfcFrom !== fromSlug && (await findSlug(ctx, args.scope, nfcFrom)) === null) {
      redirectFrom = nfcFrom;
      await deleteRedirects(ctx, args.scope, "fromSlug", [fromSlug]);
    }
    const existing = await ctx.db
      .query("redirects")
      .withIndex("by_scope_from", (q) =>
        q.eq("scope", args.scope).eq("fromSlug", redirectFrom),
      )
      .first();
    if (existing !== null) {
      await ctx.db.patch("redirects", existing._id, { toSlug });
    } else {
      await ctx.db.insert("redirects", {
        scope: args.scope,
        fromSlug: redirectFrom,
        toSlug,
      });
    }
    return { ok: true };
  },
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
interface Conflict {
  table: "slugs" | "redirects";
  scope: string;
  slug: string;
  nfcSlug: string;
  resourceRef?: string;
  heldBy?: string;
  toSlug?: string;
  otherToSlug?: string;
}

const conflictValidator = v.object({
  table: v.union(v.literal("slugs"), v.literal("redirects")),
  scope: v.string(),
  slug: v.string(),
  nfcSlug: v.string(),
  resourceRef: v.optional(v.string()),
  heldBy: v.optional(v.string()),
  toSlug: v.optional(v.string()),
  otherToSlug: v.optional(v.string()),
});

/**
 * JSON with every non-ASCII UTF-16 code unit escaped as `\uXXXX`, so an old
 * form and its NFC form differ visibly in the logs and the values can be
 * pasted into `npx convex run` arguments as is.
 */
function asciiJson(value: unknown): string {
  let out = "";
  for (const unit of JSON.stringify(value).split("")) {
    const code = unit.charCodeAt(0);
    out += code < 0x7f ? unit : `\\u${code.toString(16).padStart(4, "0")}`;
  }
  return out;
}

/**
 * Move one `slugs` row stored by 0.2.0 to its NFC form, with the redirects that
 * point at it. Returns the conflict, and changes nothing, when another row
 * already holds the NFC form.
 */
async function normalizeSlugRow(
  ctx: MutationCtx,
  row: Doc<"slugs">,
): Promise<"unchanged" | "fixed" | Conflict> {
  const slug = storedSlug(row.slug);
  if (slug === row.slug) {
    return "unchanged";
  }
  const holder = await ctx.db
    .query("slugs")
    .withIndex("by_scope_slug", (q) => q.eq("scope", row.scope).eq("slug", slug))
    .first();
  if (holder !== null) {
    return {
      table: "slugs",
      scope: row.scope,
      slug: row.slug,
      nfcSlug: slug,
      resourceRef: row.resourceRef,
      heldBy: holder.resourceRef,
    };
  }
  await ctx.db.patch("slugs", row._id, { slug });
  const inbound = await ctx.db
    .query("redirects")
    .withIndex("by_scope_to", (q) =>
      q.eq("scope", row.scope).eq("toSlug", row.slug),
    )
    .collect();
  for (const redirect of inbound) {
    await ctx.db.patch("redirects", redirect._id, { toSlug: slug });
  }
  // The NFC form is a live name now, so no redirect may start at it.
  await deleteRedirects(ctx, row.scope, "fromSlug", [slug]);
  return "fixed";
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
): Promise<"unchanged" | "fixed" | Conflict> {
  const fromSlug = storedSlug(row.fromSlug);
  if (fromSlug === row.fromSlug) {
    return "unchanged";
  }
  const [live, other] = await Promise.all([
    ctx.db
      .query("slugs")
      .withIndex("by_scope_slug", (q) =>
        q.eq("scope", row.scope).eq("slug", fromSlug),
      )
      .first(),
    ctx.db
      .query("redirects")
      .withIndex("by_scope_from", (q) =>
        q.eq("scope", row.scope).eq("fromSlug", fromSlug),
      )
      .first(),
  ]);
  if (live !== null) {
    await ctx.db.delete("redirects", row._id);
    return "fixed";
  }
  if (other !== null) {
    return {
      table: "redirects",
      scope: row.scope,
      slug: row.fromSlug,
      nfcSlug: fromSlug,
      toSlug: row.toSlug,
      otherToSlug: other.toSlug,
    };
  }
  await ctx.db.patch("redirects", row._id, { fromSlug });
  return "fixed";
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
    table: v.optional(v.union(v.literal("slugs"), v.literal("redirects"))),
    cursor: v.optional(v.union(v.string(), v.null())),
    batch: v.optional(v.number()),
  },
  returns: v.object({
    fixed: v.number(),
    conflicts: v.array(conflictValidator),
    isDone: v.boolean(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{ fixed: number; conflicts: Conflict[]; isDone: boolean }> => {
    const table = args.table ?? "slugs";
    const batch = args.batch ?? NORMALIZE_BATCH;
    if (!Number.isInteger(batch) || batch < 1 || batch > MAX_NORMALIZE_BATCH) {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: `batch must be an integer from 1 to ${String(MAX_NORMALIZE_BATCH)}`,
      });
    }
    const paginationOpts = { cursor: args.cursor ?? null, numItems: batch };
    const outcomes: ("unchanged" | "fixed" | Conflict)[] = [];
    let page: { isDone: boolean; continueCursor: string };
    if (table === "slugs") {
      const result = await ctx.db.query("slugs").paginate(paginationOpts);
      for (const row of result.page) {
        outcomes.push(await normalizeSlugRow(ctx, row));
      }
      page = result;
    } else {
      const result = await ctx.db.query("redirects").paginate(paginationOpts);
      for (const row of result.page) {
        outcomes.push(await normalizeRedirectRow(ctx, row));
      }
      page = result;
    }
    const fixed = outcomes.filter((outcome) => outcome === "fixed").length;
    const conflicts = outcomes.filter(
      (outcome): outcome is Conflict => typeof outcome === "object",
    );
    for (const conflict of conflicts) {
      console.warn(
        `normalizeStoredSlugs: NFC form already taken ${asciiJson(conflict)}`,
      );
    }
    const next = page.isDone
      ? table === "slugs"
        ? { table: "redirects" as const, cursor: null }
        : null
      : { table, cursor: page.continueCursor };
    if (next !== null) {
      await ctx.scheduler.runAfter(0, internal.mutations.normalizeStoredSlugs, {
        ...next,
        batch,
      });
    }
    return { fixed, conflicts, isDone: next === null };
  },
});

/**
 * Test/repair escape hatch: insert a `slugs` row with no uniqueness check.
 * `internalMutation`, so it is never part of the public client API. Used to
 * simulate a stray duplicate `(scope, slug)` row (Convex indexes are not unique
 * constraints) and verify reads degrade via `.first()` instead of throwing.
 *
 * @returns `null`.
 */
export const insertRaw = internalMutation({
  args: { scope: v.string(), slug: v.string(), resourceRef: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.insert("slugs", {
      scope: args.scope,
      slug: args.slug,
      resourceRef: args.resourceRef,
    });
    return null;
  },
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
  args: { scope: v.string(), fromSlug: v.string(), toSlug: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.insert("redirects", {
      scope: args.scope,
      fromSlug: args.fromSlug,
      toSlug: args.toSlug,
    });
    return null;
  },
});
