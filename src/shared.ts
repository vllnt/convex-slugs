/** Shared constants + pure utilities used by both `client/` and `component/`. */

export const COMPONENT_NAME = "slugs";

/** Default namespace when the host does not scope a slug. */
export const DEFAULT_SCOPE = "global";

// eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
/** Default minimum slug length (after normalization). */
export const DEFAULT_MIN_LENGTH = 1;

// eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
/** Default maximum slug length (after normalization). */
export const DEFAULT_MAX_LENGTH = 256;

/** Opaque host-supplied resource reference. Never assume its shape or source. */
export type ResourceRef = string;

/** Stable code-tag for a rejected slug write. */
export type SlugReason =
  "SLUG_INVALID" | "SLUG_NOT_FOUND" | "SLUG_RESERVED" | "SLUG_TAKEN";

/**
 * Resolved validation config (no optionals) — what {@link validateSlug} checks
 * a normalized slug against.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface SlugConstraints {
  maxLength: number;
  minLength: number;
  pattern?: RegExp | undefined;
  // eslint-disable-next-line @typescript-eslint/array-type -- ReadonlyArray<string> ships in dist/shared.d.ts; this change keeps it
  reservedWords: ReadonlyArray<string>;
}

// eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
/**
 * The lookup key the client sends: NFC, then `trim()`, then lowercase when
 * `foldCase` is `true`. Versions up to 0.2.0 stored this key as is. It is not
 * always NFC: lowercasing can make a sequence that NFC composes further
 * ("H" + U+0331 becomes "h" + U+0331, whose NFC form is U+1E96). The component
 * looks the key up as sent first, so rows stored that way keep matching, and
 * stores its NFC form ({@link storedSlug}).
 *
 * @param slug - Raw, host-supplied slug.
 * @param foldCase - Lowercase when `true`.
 * @returns The lookup key.
 */
export function slugKey(slug: string, foldCase: boolean): string {
  const normalized = slug.normalize("NFC").trim();
  return foldCase ? normalized.toLowerCase() : normalized;
}

/**
 * The form a slug key is stored in: its NFC form, so spellings that look the
 * same are one slug.
 *
 * @param key - A lookup key (output of {@link slugKey}).
 * @returns The NFC form of `key`.
 */
export function storedSlug(key: string): string {
  return key.normalize("NFC");
}

/**
 * The keys to look a slug up by, in order: the key as sent (rows stored by
 * versions up to 0.2.0), then its stored form when that differs.
 *
 * @param key - A lookup key (output of {@link slugKey}).
 * @returns One or two keys.
 */
export function lookupKeys(key: string): string[] {
  const stored = storedSlug(key);
  return stored === key ? [key] : [key, stored];
}

// eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
/**
 * Normalize a slug to the form it is validated and stored in: {@link slugKey},
 * then NFC again. `foldCase` lowercases (the default — handles are
 * case-insensitive); when false the raw case is preserved.
 *
 * @param slug - Raw, host-supplied slug.
 * @param foldCase - Lowercase before comparison when `true`.
 * @returns The NFC-normalized, trimmed (and optionally lowercased) slug.
 */
export function normalizeSlug(slug: string, foldCase: boolean): string {
  return storedSlug(slugKey(slug, foldCase));
}

// eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
/**
 * Validate an already-normalized slug against {@link SlugConstraints}. Returns a
 * {@link SlugReason} when the slug is rejected, or `null` when it is acceptable.
 *
 * Order: empty/length first (`SLUG_INVALID`), then charset (`SLUG_INVALID`),
 * then reserved words (`SLUG_RESERVED`). Reserved-word matching is exact on the
 * normalized form.
 *
 * @param slug - The normalized slug (output of {@link normalizeSlug}).
 * @param c - Resolved validation constraints.
 * @returns A rejection reason, or `null` when valid.
 */
export function validateSlug(
  slug: string,
  c: SlugConstraints,
): null | SlugReason {
  if (slug.length < Math.max(1, c.minLength)) {
    return "SLUG_INVALID";
  }
  if (slug.length > c.maxLength) {
    return "SLUG_INVALID";
  }
  if (c.pattern !== undefined) {
    // A global/sticky RegExp keeps `lastIndex` between calls; reset it so the
    // same slug always gets the same verdict.
    c.pattern.lastIndex = 0;
  }
  if (c.pattern !== undefined && !c.pattern.test(slug)) {
    return "SLUG_INVALID";
  }
  if (c.reservedWords.includes(slug)) {
    return "SLUG_RESERVED";
  }
  // eslint-disable-next-line unicorn/no-null -- validateSlug's null | SlugReason return type ships in dist/shared.d.ts; this change keeps it
  return null;
}
