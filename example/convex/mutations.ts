import { v } from "convex/values";

import { components } from "./_generated/api";
import { mutation } from "./_generated/server";
import { slugs, strictSlugs, tenantSlugs, writeResult } from "./shared";

export const reserve = mutation({
  args: {
    resourceRef: v.string(),
    scope: v.optional(v.string()),
    slug: v.string(),
  },
  handler: (ctx, a) => slugs.reserve(ctx, a.slug, a.resourceRef, a.scope),
  returns: writeResult,
});

export const release = mutation({
  args: { scope: v.optional(v.string()), slug: v.string() },
  handler: (ctx, a) => slugs.release(ctx, a.slug, a.scope),
  returns: v.null(),
});

export const rename = mutation({
  args: {
    fromSlug: v.string(),
    scope: v.optional(v.string()),
    toSlug: v.string(),
  },
  handler: (ctx, a) => slugs.rename(ctx, a.fromSlug, a.toSlug, a.scope),
  returns: writeResult,
});

/** Case-sensitive, tenant-scoped variants — exercise the client's option branches. */
export const reserveRaw = mutation({
  args: { resourceRef: v.string(), slug: v.string() },
  handler: (ctx, a) => tenantSlugs.reserve(ctx, a.slug, a.resourceRef),
  returns: writeResult,
});

/** Constrained variants — exercise length / pattern / reserved-word validation. */
export const reserveStrict = mutation({
  args: { resourceRef: v.string(), slug: v.string() },
  handler: (ctx, a) => strictSlugs.reserve(ctx, a.slug, a.resourceRef),
  returns: writeResult,
});

export const renameStrict = mutation({
  args: { fromSlug: v.string(), toSlug: v.string() },
  handler: (ctx, a) => strictSlugs.rename(ctx, a.fromSlug, a.toSlug),
  returns: writeResult,
});

/**
 * Test-only: call the component `reserve` directly with explicit bounds, bypassing
 * the client's pre-validation, to exercise the component's own length backstop.
 */
export const reserveDirect = mutation({
  args: {
    maxLength: v.number(),
    minLength: v.number(),
    resourceRef: v.string(),
    slug: v.string(),
  },
  handler: (ctx, a) =>
    ctx.runMutation(components.slugs.mutations.reserve, {
      bounds: { maxLength: a.maxLength, minLength: a.minLength },
      resourceRef: a.resourceRef,
      scope: "global",
      slug: a.slug,
    }),
  returns: writeResult,
});

/**
 * Test-only: call the component `rename` directly with explicit bounds, bypassing
 * the client's pre-validation, to exercise the component's own length backstop.
 */
export const renameDirect = mutation({
  args: {
    fromSlug: v.string(),
    maxLength: v.number(),
    minLength: v.number(),
    toSlug: v.string(),
  },
  handler: (ctx, a) =>
    ctx.runMutation(components.slugs.mutations.rename, {
      bounds: { maxLength: a.maxLength, minLength: a.minLength },
      fromSlug: a.fromSlug,
      scope: "global",
      toSlug: a.toSlug,
    }),
  returns: writeResult,
});
