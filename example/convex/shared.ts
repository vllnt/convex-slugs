import { v } from "convex/values";

import { Slugs } from "../../src/client";

import { components } from "./_generated/api";

/**
 * Host-app wrappers. The host owns auth: resolve identity here, then pass an
 * opaque `resourceRef` (and optional `scope`) into the slugs client.
 */
export const slugs = new Slugs(components.slugs);

/** A second client with non-default options (custom scope + case-sensitive). */
export const tenantSlugs = new Slugs(components.slugs, {
  defaultScope: "tenant",
  foldCase: false,
});

/** A constrained client — exercises length / pattern / reserved-word rejection. */
export const strictSlugs = new Slugs(components.slugs, {
  defaultScope: "strict",
  maxLength: 8,
  minLength: 3,
  pattern: /^[a-z0-9-]+$/,
  reservedWords: ["admin", "root"],
});

export const writeResult = v.object({
  ok: v.boolean(),
  reason: v.optional(
    v.union(
      v.literal("SLUG_TAKEN"),
      v.literal("SLUG_NOT_FOUND"),
      v.literal("SLUG_INVALID"),
      v.literal("SLUG_RESERVED"),
    ),
  ),
});
export const maybeString = v.union(v.null(), v.string());
