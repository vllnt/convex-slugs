import { v } from "convex/values";

import { query } from "./_generated/server";
import { maybeString, slugs, tenantSlugs } from "./shared";

export const resolve = query({
  args: { scope: v.optional(v.string()), slug: v.string() },
  handler: (ctx, a) => slugs.resolve(ctx, a.slug, a.scope),
  returns: maybeString,
});

export const redirectFor = query({
  args: { scope: v.optional(v.string()), slug: v.string() },
  handler: (ctx, a) => slugs.redirectFor(ctx, a.slug, a.scope),
  returns: maybeString,
});

export const slugForResource = query({
  args: { resourceRef: v.string(), scope: v.optional(v.string()) },
  handler: (ctx, a) => slugs.slugForResource(ctx, a.resourceRef, a.scope),
  returns: maybeString,
});

/** Case-sensitive, tenant-scoped variant — exercises the client's option branches. */
export const resolveRaw = query({
  args: { slug: v.string() },
  handler: (ctx, a) => tenantSlugs.resolve(ctx, a.slug),
  returns: maybeString,
});
