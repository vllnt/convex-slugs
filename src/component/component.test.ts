import type { FunctionArgs } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { SlugsComponent } from "../client/index.js";
import { Slugs } from "../client/index.js";

import { api, internal } from "./_generated/api.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");
const scope = "global";
const bounds = { maxLength: 256, minLength: 1 };

function setup() {
  return convexTest(schema, modules);
}

async function reserve(
  t: ReturnType<typeof setup>,
  slug: string,
  resourceRef: string,
) {
  return await t.mutation(api.mutations.reserve, {
    bounds,
    resourceRef,
    scope,
    slug,
  });
}

async function rename(
  t: ReturnType<typeof setup>,
  fromSlug: string,
  toSlug: string,
) {
  return await t.mutation(api.mutations.rename, {
    bounds,
    fromSlug,
    scope,
    toSlug,
  });
}

describe("slugs component — internal repair and inspection APIs", () => {
  test("counts collapsed redirect chains", async () => {
    const t = setup();
    await reserve(t, "a", "doc");
    await rename(t, "a", "b");
    await rename(t, "b", "c");
    expect(await t.query(internal.queries.countRedirects, { scope })).toBe(2);
  });

  test("rename patches a pre-existing redirect row in place", async () => {
    const t = setup();
    await reserve(t, "src", "r");
    await t.mutation(internal.mutations.insertRedirectRaw, {
      fromSlug: "src",
      scope,
      toSlug: "stale",
    });
    expect(await rename(t, "src", "dst")).toEqual({ ok: true });
    expect(await t.query(api.queries.redirectFor, { scope, slug: "src" })).toBe(
      "dst",
    );
    expect(await t.query(internal.queries.countRedirects, { scope })).toBe(1);
  });

  test("duplicate slug rows degrade instead of throwing", async () => {
    const t = setup();
    await reserve(t, "twin", "first");
    await t.mutation(internal.mutations.insertRaw, {
      resourceRef: "first-dup",
      scope,
      slug: "twin",
    });
    expect(await t.query(api.queries.resolve, { scope, slug: "twin" })).toBe(
      "first",
    );
    expect(
      await t.query(api.queries.slugForResource, {
        resourceRef: "first",
        scope,
      }),
    ).toBe("twin");
    expect(await rename(t, "twin", "twin3")).toEqual({ ok: true });
    expect(
      await t.mutation(api.mutations.release, { scope, slug: "twin" }),
    ).toBeNull();
  });

  test("repoints and then clears multiple inbound redirects", async () => {
    const t = setup();
    await reserve(t, "mb", "r1");
    await t.mutation(internal.mutations.insertRedirectRaw, {
      fromSlug: "ma",
      scope,
      toSlug: "mb",
    });
    await t.mutation(internal.mutations.insertRedirectRaw, {
      fromSlug: "mx",
      scope,
      toSlug: "mb",
    });
    await rename(t, "mb", "mc");
    expect(await t.query(api.queries.redirectFor, { scope, slug: "ma" })).toBe(
      "mc",
    );
    expect(await t.query(api.queries.redirectFor, { scope, slug: "mx" })).toBe(
      "mc",
    );
    await t.mutation(api.mutations.release, { scope, slug: "mc" });
    expect(
      await t.query(api.queries.redirectFor, { scope, slug: "ma" }),
    ).toBeNull();
    expect(
      await t.query(api.queries.redirectFor, { scope, slug: "mx" }),
    ).toBeNull();
  });
});

describe("slugs component — redirect and history integrity", () => {
  test("renaming back to a previous name leaves no redirect from a live slug", async () => {
    const t = setup();
    await reserve(t, "a", "doc");
    await rename(t, "a", "b");
    expect(await rename(t, "b", "a")).toEqual({ ok: true });
    expect(await t.query(api.queries.redirectFor, { scope, slug: "a" })).toBe(
      null,
    );
    expect(await t.query(api.queries.redirectFor, { scope, slug: "b" })).toBe(
      "a",
    );
    expect(await t.query(internal.queries.countRedirects, { scope })).toBe(1);
  });

  test("a longer rename cycle never yields a redirect that loops", async () => {
    const t = setup();
    await reserve(t, "a", "doc");
    for (const [from, to] of [
      ["a", "b"],
      ["b", "c"],
      ["c", "a"],
      ["a", "b"],
    ] as const) {
      expect(await rename(t, from, to)).toEqual({ ok: true });
    }
    expect(await t.query(api.queries.resolve, { scope, slug: "b" })).toBe(
      "doc",
    );
    for (const old of ["a", "c"]) {
      expect(await t.query(api.queries.redirectFor, { scope, slug: old })).toBe(
        "b",
      );
    }
    expect(await t.query(api.queries.redirectFor, { scope, slug: "b" })).toBe(
      null,
    );
  });
});

describe("slugs component — concurrent claims", () => {
  test("simultaneous reserves of one slug let exactly one win", async () => {
    const t = setup();
    const results = await Promise.all(
      ["r1", "r2", "r3", "r4"].map((ref) => reserve(t, "race", ref)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.reason === "SLUG_TAKEN")).toHaveLength(3);
  });

  test("simultaneous renames onto one target let exactly one win", async () => {
    const t = setup();
    await reserve(t, "x", "rx");
    await reserve(t, "y", "ry");
    const results = await Promise.all([
      rename(t, "x", "z"),
      rename(t, "y", "z"),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.reason === "SLUG_TAKEN")).toHaveLength(1);
  });
});

describe("slugs component — argument validation", () => {
  const invalid = { data: { code: "INVALID_ARGUMENT" } };

  test("empty scope or resourceRef is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.reserve, {
        bounds,
        resourceRef: "r",
        scope: "",
        slug: "s",
      }),
    ).rejects.toMatchObject(invalid);
    await expect(reserve(t, "s", "")).rejects.toMatchObject(invalid);
    await expect(
      t.mutation(api.mutations.release, { scope: "", slug: "s" }),
    ).rejects.toMatchObject(invalid);
    await expect(
      t.mutation(api.mutations.rename, {
        bounds,
        fromSlug: "a",
        scope: "",
        toSlug: "b",
      }),
    ).rejects.toMatchObject(invalid);
  });

  test("non-finite or inverted bounds are rejected", async () => {
    const t = setup();
    for (const b of [
      { maxLength: Number.NaN, minLength: 1 },
      { maxLength: 5, minLength: Number.NaN },
      { maxLength: Number.POSITIVE_INFINITY, minLength: 1 },
      { maxLength: 2, minLength: 3 },
      { maxLength: 2.5, minLength: 1 },
    ]) {
      await expect(
        t.mutation(api.mutations.reserve, {
          bounds: b,
          resourceRef: "r",
          scope,
          slug: "s",
        }),
      ).rejects.toMatchObject(invalid);
    }
    await expect(
      t.mutation(api.mutations.rename, {
        bounds: { maxLength: Number.NaN, minLength: 1 },
        fromSlug: "a",
        scope,
        toSlug: "b",
      }),
    ).rejects.toMatchObject(invalid);
  });

  test("a 0.1.0 row under scope '' can be read but not released or renamed", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("slugs", {
        resourceRef: "r",
        scope: "",
        slug: "old",
      });
    });
    expect(await t.query(api.queries.resolve, { scope: "", slug: "old" })).toBe(
      "r",
    );
    expect(
      await t.query(api.queries.slugForResource, {
        resourceRef: "r",
        scope: "",
      }),
    ).toBe("old");
    expect(
      await t.query(api.queries.redirectFor, { scope: "", slug: "old" }),
    ).toBeNull();
    await expect(
      t.mutation(api.mutations.release, { scope: "", slug: "old" }),
    ).rejects.toMatchObject(invalid);
    await expect(
      t.mutation(api.mutations.rename, {
        bounds,
        fromSlug: "old",
        scope: "",
        toSlug: "new",
      }),
    ).rejects.toMatchObject(invalid);
    expect(await t.query(api.queries.resolve, { scope: "", slug: "old" })).toBe(
      "r",
    );
  });
});

describe("slugs component — 1024 UTF-16 code unit cap on writes", () => {
  const invalid = { data: { code: "INVALID_ARGUMENT" } };
  // Bounds wider than the cap: the cap holds whatever the caller passes.
  const wide = { maxLength: 1_000_000, minLength: 1 };
  const at = "s".repeat(1024);
  const over = "s".repeat(1025);

  function write(
    t: ReturnType<typeof setup>,
    args: { resourceRef?: string; scope?: string; slug?: string },
  ) {
    return t.mutation(api.mutations.reserve, {
      bounds: wide,
      resourceRef: args.resourceRef ?? "r",
      scope: args.scope ?? scope,
      slug: args.slug ?? "s",
    });
  }

  function move(
    t: ReturnType<typeof setup>,
    args: { fromSlug: string; scope?: string; toSlug: string },
  ) {
    return t.mutation(api.mutations.rename, {
      bounds: wide,
      fromSlug: args.fromSlug,
      scope: args.scope ?? scope,
      toSlug: args.toSlug,
    });
  }

  test("reserve: a 1024-unit slug passes, 1025 is SLUG_INVALID", async () => {
    const t = setup();
    expect(await write(t, { slug: over })).toEqual({
      ok: false,
      reason: "SLUG_INVALID",
    });
    expect(await write(t, { slug: at })).toEqual({ ok: true });
    expect(await t.query(api.queries.resolve, { scope, slug: at })).toBe("r");
  });

  test("rename: a 1024-unit toSlug passes, 1025 is SLUG_INVALID", async () => {
    const t = setup();
    await write(t, { slug: "a" });
    expect(await move(t, { fromSlug: "a", toSlug: over })).toEqual({
      ok: false,
      reason: "SLUG_INVALID",
    });
    expect(await t.query(api.queries.resolve, { scope, slug: "a" })).toBe("r");
    expect(await move(t, { fromSlug: "a", toSlug: at })).toEqual({ ok: true });
    expect(await t.query(api.queries.redirectFor, { scope, slug: "a" })).toBe(
      at,
    );
  });

  test("reserve and rename: a 1024-unit scope passes, 1025 throws INVALID_ARGUMENT", async () => {
    const t = setup();
    const atScope = "x".repeat(1024);
    const overScope = "x".repeat(1025);
    await expect(write(t, { scope: overScope })).rejects.toMatchObject(invalid);
    await expect(
      move(t, { fromSlug: "a", scope: overScope, toSlug: "b" }),
    ).rejects.toMatchObject(invalid);
    expect(await write(t, { scope: atScope, slug: "a" })).toEqual({ ok: true });
    expect(
      await move(t, { fromSlug: "a", scope: atScope, toSlug: "b" }),
    ).toEqual({ ok: true });
    expect(
      await t.query(api.queries.resolve, { scope: atScope, slug: "b" }),
    ).toBe("r");
  });

  test("reserve: a 1024-unit resourceRef passes, 1025 throws INVALID_ARGUMENT", async () => {
    const t = setup();
    await expect(
      write(t, { resourceRef: "r".repeat(1025) }),
    ).rejects.toMatchObject(invalid);
    expect(await write(t, { resourceRef: "r".repeat(1024) })).toEqual({
      ok: true,
    });
    expect(
      await t.query(api.queries.slugForResource, {
        resourceRef: "r".repeat(1024),
        scope,
      }),
    ).toBe("s");
  });

  test("the cap counts UTF-16 code units, not code points or UTF-8 bytes", async () => {
    const t = setup();
    // 😀 is 1 code point, 2 UTF-16 code units and 4 UTF-8 bytes.
    const emoji512 = "😀".repeat(512);
    const emoji513 = "😀".repeat(513);
    expect(emoji512.length).toBe(1024);
    expect(Array.from(emoji513)).toHaveLength(513); // well under 1024 code points
    expect(new TextEncoder().encode(emoji512)).toHaveLength(2048); // over 1024 bytes
    expect(await write(t, { slug: emoji513 })).toEqual({
      ok: false,
      reason: "SLUG_INVALID",
    });
    expect(await write(t, { slug: emoji512 })).toEqual({ ok: true });
    // The boundary falls inside a surrogate pair: 1023 + 2 = 1025 units.
    expect(await write(t, { slug: `${"a".repeat(1023)}😀` })).toEqual({
      ok: false,
      reason: "SLUG_INVALID",
    });
    expect(await write(t, { slug: `${"a".repeat(1022)}😀` })).toEqual({
      ok: true,
    });
    await expect(
      write(t, { resourceRef: emoji513, slug: "e" }),
    ).rejects.toMatchObject(invalid);
    expect(await write(t, { resourceRef: emoji512, slug: "e" })).toEqual({
      ok: true,
    });
  });

  test("the client accepts maxLength over 1024; the component still caps the slug", async () => {
    const t = setup();
    // Drive the real client against the convex-test component.
    const component = api as unknown as SlugsComponent;
    type Reserve = typeof api.mutations.reserve;
    const runner = {
      runMutation: (ref: unknown, args: unknown) =>
        t.mutation(ref as Reserve, args as FunctionArgs<Reserve>),
    } as unknown as Parameters<Slugs["reserve"]>[0];
    const slugs = new Slugs(component, { maxLength: 2048 });
    expect(await slugs.reserve(runner, over, "r")).toEqual({
      ok: false,
      reason: "SLUG_INVALID",
    });
    expect(await slugs.reserve(runner, at, "r")).toEqual({ ok: true });
  });
});

describe("slugs component — rows stored over the cap by an older version", () => {
  const invalid = { data: { code: "INVALID_ARGUMENT" } };
  const longSlug = "l".repeat(1025);
  const longScope = "x".repeat(1025);
  const longRef = "r".repeat(1025);

  async function seed(t: ReturnType<typeof setup>) {
    await t.run(async (ctx) => {
      await ctx.db.insert("slugs", { resourceRef: "a", scope, slug: longSlug });
      await ctx.db.insert("slugs", { resourceRef: longRef, scope, slug: "b" });
      await ctx.db.insert("slugs", {
        resourceRef: "c",
        scope: longScope,
        slug: "c",
      });
      await ctx.db.insert("redirects", {
        fromSlug: "old",
        scope,
        toSlug: longSlug,
      });
    });
  }

  test("resolve, redirectFor and slugForResource still return them", async () => {
    const t = setup();
    await seed(t);
    expect(await t.query(api.queries.resolve, { scope, slug: longSlug })).toBe(
      "a",
    );
    expect(
      await t.query(api.queries.slugForResource, { resourceRef: "a", scope }),
    ).toBe(longSlug);
    expect(
      await t.query(api.queries.slugForResource, {
        resourceRef: longRef,
        scope,
      }),
    ).toBe("b");
    expect(await t.query(api.queries.resolve, { scope, slug: "b" })).toBe(
      longRef,
    );
    expect(
      await t.query(api.queries.resolve, { scope: longScope, slug: "c" }),
    ).toBe("c");
    expect(await t.query(api.queries.redirectFor, { scope, slug: "old" })).toBe(
      longSlug,
    );
  });

  test("release removes them and the redirects that point at them", async () => {
    const t = setup();
    await seed(t);
    await t.mutation(api.mutations.release, { scope, slug: longSlug });
    await t.mutation(api.mutations.release, { scope, slug: "b" });
    await t.mutation(api.mutations.release, { scope: longScope, slug: "c" });
    expect(
      await t.query(api.queries.resolve, { scope, slug: longSlug }),
    ).toBeNull();
    expect(
      await t.query(api.queries.redirectFor, { scope, slug: "old" }),
    ).toBeNull();
    expect(
      await t.query(api.queries.slugForResource, {
        resourceRef: longRef,
        scope,
      }),
    ).toBeNull();
    expect(
      await t.query(api.queries.resolve, { scope: longScope, slug: "c" }),
    ).toBeNull();
  });

  test("rename from an over-cap slug to a short one works and repoints its redirects", async () => {
    const t = setup();
    await seed(t);
    expect(await rename(t, longSlug, "short")).toEqual({ ok: true });
    expect(await t.query(api.queries.resolve, { scope, slug: "short" })).toBe(
      "a",
    );
    expect(
      await t.query(api.queries.redirectFor, { scope, slug: longSlug }),
    ).toBe("short");
    expect(await t.query(api.queries.redirectFor, { scope, slug: "old" })).toBe(
      "short",
    );
  });

  test("a row with an over-cap resourceRef can be renamed and keeps its ref", async () => {
    const t = setup();
    await seed(t);
    expect(await rename(t, "b", "b2")).toEqual({ ok: true });
    expect(
      await t.query(api.queries.slugForResource, {
        resourceRef: longRef,
        scope,
      }),
    ).toBe("b2");
  });

  test("reserving or renaming onto an over-cap slug is SLUG_INVALID and leaves the row", async () => {
    const t = setup();
    await seed(t);
    const wide = { maxLength: 1_000_000, minLength: 1 };
    expect(
      await t.mutation(api.mutations.reserve, {
        bounds: wide,
        resourceRef: "z",
        scope,
        slug: longSlug,
      }),
    ).toEqual({ ok: false, reason: "SLUG_INVALID" });
    expect(
      await t.mutation(api.mutations.rename, {
        bounds: wide,
        fromSlug: "b",
        scope,
        toSlug: longSlug,
      }),
    ).toEqual({ ok: false, reason: "SLUG_INVALID" });
    expect(await t.query(api.queries.resolve, { scope, slug: longSlug })).toBe(
      "a",
    );
    expect(await t.query(api.queries.resolve, { scope, slug: "b" })).toBe(
      longRef,
    );
  });

  test("reserve and rename in an over-cap scope throw INVALID_ARGUMENT", async () => {
    const t = setup();
    await seed(t);
    await expect(
      t.mutation(api.mutations.reserve, {
        bounds,
        resourceRef: "d",
        scope: longScope,
        slug: "d",
      }),
    ).rejects.toMatchObject(invalid);
    await expect(
      t.mutation(api.mutations.rename, {
        bounds,
        fromSlug: "c",
        scope: longScope,
        toSlug: "c2",
      }),
    ).rejects.toMatchObject(invalid);
    expect(
      await t.query(api.queries.resolve, { scope: longScope, slug: "c" }),
    ).toBe("c");
  });
});

function client(t: ReturnType<typeof setup>) {
  const runner = {
    runMutation: (ref: unknown, args: unknown) =>
      t.mutation(ref as typeof api.mutations.reserve, args as never),
    runQuery: (ref: unknown, args: unknown) =>
      t.query(ref as typeof api.queries.resolve, args as never),
  } as unknown as Parameters<Slugs["reserve"]>[0] &
    Parameters<Slugs["resolve"]>[0];
  return { runner, slugs: new Slugs(api as unknown as SlugsComponent) };
}

async function runAll(t: ReturnType<typeof setup>, batch?: number) {
  vi.useFakeTimers();
  const first = await t.mutation(
    internal.mutations.normalizeStoredSlugs,
    batch === undefined ? {} : { batch },
  );
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return first;
}

async function rows(t: ReturnType<typeof setup>) {
  return await t.run(async (ctx) => {
    const redirects = await ctx.db.query("redirects").collect();
    const slugs = await ctx.db.query("slugs").collect();
    return {
      redirects: redirects.map((r) => [r.fromSlug, r.toSlug]),
      slugs: slugs.map((r) => [r.slug, r.resourceRef]),
    };
  });
}

describe("slugs component — letters that compose only after lowercasing", () => {
  // "H" + U+0331 has no precomposed capital, so NFC leaves it as two code
  // points; lowercased it becomes "h" + U+0331, which NFC composes to U+1E96.
  const upper = "H̱";
  const decomposed = "ẖ";
  const composed = "ẖ";

  test("look-alike spellings are one slug", async () => {
    const t = setup();
    const { runner, slugs } = client(t);
    expect(await slugs.reserve(runner, composed, "alice")).toEqual({
      ok: true,
    });
    expect(await slugs.reserve(runner, upper, "mallory")).toEqual({
      ok: false,
      reason: "SLUG_TAKEN",
    });
    expect(await slugs.resolve(runner, upper)).toBe("alice");
  });

  test("the slug a resource holds resolves back to it", async () => {
    const t = setup();
    const { runner, slugs } = client(t);
    expect(await slugs.reserve(runner, upper, "bob")).toEqual({ ok: true });
    const held = await slugs.slugForResource(runner, "bob");
    expect(held).toBe(composed);
    expect(await slugs.resolve(runner, held ?? "")).toBe("bob");
    await slugs.release(runner, held ?? "");
    expect(await slugs.resolve(runner, upper)).toBeNull();
  });

  test("a row an earlier version stored in the old form keeps working", async () => {
    const t = setup();
    const { runner, slugs } = client(t);
    await t.mutation(internal.mutations.insertRaw, {
      resourceRef: "carol",
      scope,
      slug: decomposed,
    });
    // The same input that reserved it still finds it, and it still blocks it.
    expect(await slugs.resolve(runner, upper)).toBe("carol");
    expect(await slugs.reserve(runner, upper, "mallory")).toEqual({
      ok: false,
      reason: "SLUG_TAKEN",
    });
    // Renaming it away records a redirect from the name (stored in NFC form).
    expect(await slugs.rename(runner, upper, "carol-2")).toEqual({ ok: true });
    expect(await slugs.redirectFor(runner, upper)).toBe("carol-2");
    expect(await slugs.resolve(runner, "carol-2")).toBe("carol");
    // Renaming back stores the composed form, and the old redirect is gone.
    expect(await slugs.rename(runner, "carol-2", upper)).toEqual({ ok: true });
    expect(await slugs.slugForResource(runner, "carol")).toBe(composed);
    expect(await slugs.redirectFor(runner, upper)).toBeNull();
    expect(await slugs.resolve(runner, composed)).toBe("carol");
  });

  test("reserving the composed spelling after renaming an old row away removes its redirect", async () => {
    const t = setup();
    const { runner, slugs } = client(t);
    await t.mutation(internal.mutations.insertRaw, {
      resourceRef: "carol",
      scope,
      slug: decomposed,
    });
    expect(await slugs.rename(runner, upper, "carol-2")).toEqual({ ok: true });
    // The redirect is stored under the NFC form, like a new row.
    const redirects = await t.run((ctx) => ctx.db.query("redirects").collect());
    expect(redirects.map((row) => [row.fromSlug, row.toSlug])).toEqual([
      [composed, "carol-2"],
    ]);

    // Another resource takes the free name with the one-character spelling.
    expect(await slugs.reserve(runner, composed, "dave")).toEqual({ ok: true });
    expect(await slugs.resolve(runner, upper)).toBe("dave");
    // No redirect starts at a live slug.
    expect(await slugs.redirectFor(runner, upper)).toBeNull();
  });

  test("renaming an old row drops a redirect an earlier version stored under its old form", async () => {
    const t = setup();
    const { runner, slugs } = client(t);
    await t.mutation(internal.mutations.insertRaw, {
      resourceRef: "carol",
      scope,
      slug: decomposed,
    });
    await t.mutation(internal.mutations.insertRedirectRaw, {
      fromSlug: decomposed,
      scope,
      toSlug: "stale",
    });
    expect(await slugs.rename(runner, upper, "carol-2")).toEqual({ ok: true });
    const redirects = await t.run((ctx) => ctx.db.query("redirects").collect());
    expect(redirects.map((row) => [row.fromSlug, row.toSlug])).toEqual([
      [composed, "carol-2"],
    ]);
  });

  test("renaming an old row whose NFC form another row holds keeps the redirect off that live slug", async () => {
    const t = setup();
    const { runner, slugs } = client(t);
    await t.mutation(internal.mutations.insertRaw, {
      resourceRef: "carol",
      scope,
      slug: decomposed,
    });
    await t.mutation(internal.mutations.insertRaw, {
      resourceRef: "dave",
      scope,
      slug: composed,
    });
    expect(await slugs.rename(runner, upper, "carol-2")).toEqual({ ok: true });
    const redirects = await t.run((ctx) => ctx.db.query("redirects").collect());
    expect(redirects.map((row) => [row.fromSlug, row.toSlug])).toEqual([
      [decomposed, "carol-2"],
    ]);
    expect(await slugs.resolve(runner, composed)).toBe("dave");
  });

  test("release with the old input removes the old row and its redirects", async () => {
    const t = setup();
    const { runner, slugs } = client(t);
    await t.mutation(internal.mutations.insertRaw, {
      resourceRef: "dave",
      scope,
      slug: decomposed,
    });
    await t.mutation(internal.mutations.insertRedirectRaw, {
      fromSlug: "old",
      scope,
      toSlug: decomposed,
    });
    await slugs.release(runner, upper);
    expect(await slugs.resolve(runner, upper)).toBeNull();
    expect(await slugs.redirectFor(runner, "old")).toBeNull();
  });
});

describe("slugs component — normalizeStoredSlugs fix-up for 0.2.0 rows", () => {
  const decomposed = "h\u0331"; // stored by 0.2.0 for "H̱"
  const composed = "\u1E96";

  afterEach(() => {
    vi.useRealTimers();
  });

  test("moves old rows and their redirects to the NFC form", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("slugs", {
        resourceRef: "carol",
        scope,
        slug: decomposed,
      });
      await ctx.db.insert("slugs", {
        resourceRef: "erin",
        scope,
        slug: "plain",
      });
      await ctx.db.insert("redirects", {
        fromSlug: "old",
        scope,
        toSlug: decomposed,
      });
      await ctx.db.insert("redirects", {
        fromSlug: "j\u030C",
        scope,
        toSlug: "plain",
      });
    });
    await runAll(t, 1);
    expect(await rows(t)).toEqual({
      redirects: [
        ["old", composed],
        ["\u01F0", "plain"],
      ],
      slugs: [
        [composed, "carol"],
        ["plain", "erin"],
      ],
    });
    // The value slugForResource returns now resolves, and the look-alike is taken.
    expect(await t.query(api.queries.resolve, { scope, slug: composed })).toBe(
      "carol",
    );
    expect(await reserve(t, composed, "mallory")).toEqual({
      ok: false,
      reason: "SLUG_TAKEN",
    });
  });

  test("leaves and reports a row whose NFC form another resource holds", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("slugs", {
        resourceRef: "carol",
        scope,
        slug: decomposed,
      });
      await ctx.db.insert("slugs", {
        resourceRef: "mallory",
        scope,
        slug: composed,
      });
      await ctx.db.insert("redirects", {
        fromSlug: "j\u030C",
        scope,
        toSlug: "a",
      });
      await ctx.db.insert("redirects", {
        fromSlug: "\u01F0",
        scope,
        toSlug: "b",
      });
    });
    const first = await runAll(t);
    expect(first).toEqual({
      conflicts: [
        {
          heldBy: "mallory",
          nfcSlug: composed,
          resourceRef: "carol",
          scope,
          slug: decomposed,
          table: "slugs",
        },
      ],
      fixed: 0,
      isDone: false,
    });
    const after = await rows(t);
    expect(after.slugs).toEqual([
      [decomposed, "carol"],
      [composed, "mallory"],
    ]);
    // The redirect whose NFC old name already has a redirect is left too.
    expect(after.redirects).toContainEqual(["j\u030C", "a"]);
    expect(
      await t.mutation(internal.mutations.normalizeStoredSlugs, {
        table: "redirects",
      }),
    ).toEqual({
      conflicts: [
        {
          nfcSlug: "\u01F0",
          otherToSlug: "b",
          scope,
          slug: "j\u030C",
          table: "redirects",
          toSlug: "a",
        },
      ],
      fixed: 0,
      isDone: true,
    });
  });

  test("logs each conflict with non-ASCII escaped", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("slugs", {
        resourceRef: "carol",
        scope,
        slug: decomposed,
      });
      await ctx.db.insert("slugs", {
        resourceRef: "mallory",
        scope,
        slug: composed,
      });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      // Keep the expected warning out of the test output.
    });
    await t.mutation(internal.mutations.normalizeStoredSlugs, {
      table: "slugs",
    });
    expect(warn).toHaveBeenCalledWith(
      'normalizeStoredSlugs: NFC form already taken {"table":"slugs","scope":"global","slug":"h\\u0331","nfcSlug":"\\u1e96","resourceRef":"carol","heldBy":"mallory"}',
    );
    warn.mockRestore();
  });

  test("logs a redirect conflict with its keys in a fixed order", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("redirects", {
        fromSlug: "j\u030C",
        scope,
        toSlug: "a",
      });
      await ctx.db.insert("redirects", {
        fromSlug: "\u01F0",
        scope,
        toSlug: "b",
      });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      // Keep the expected warning out of the test output.
    });
    await t.mutation(internal.mutations.normalizeStoredSlugs, {
      table: "redirects",
    });
    expect(warn).toHaveBeenCalledWith(
      'normalizeStoredSlugs: NFC form already taken {"table":"redirects","scope":"global","slug":"j\\u030c","nfcSlug":"\\u01f0","toSlug":"a","otherToSlug":"b"}',
    );
    warn.mockRestore();
  });

  test("a conflict is settled through the component's release", async () => {
    const t = setup();
    const seed = async () => {
      await t.run(async (ctx) => {
        for (const document of await ctx.db.query("slugs").collect()) {
          await ctx.db.delete("slugs", document._id);
        }
        await ctx.db.insert("slugs", {
          resourceRef: "carol",
          scope,
          slug: decomposed,
        });
        await ctx.db.insert("slugs", {
          resourceRef: "mallory",
          scope,
          slug: composed,
        });
      });
    };
    // Keep the NFC holder: release the reported value as stored.
    await seed();
    await t.mutation(api.mutations.release, { scope, slug: decomposed });
    const keptNfc = await rows(t);
    expect(keptNfc.slugs).toEqual([[composed, "mallory"]]);
    // Keep the old row instead: release the NFC form, then run the fix-up again.
    await seed();
    await t.mutation(api.mutations.release, { scope, slug: composed });
    const rerun = await runAll(t);
    expect(rerun.fixed).toBe(1);
    const keptOld = await rows(t);
    expect(keptOld.slugs).toEqual([[composed, "carol"]]);
  });

  test("deletes an old-name redirect whose NFC form is a live slug", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("slugs", {
        resourceRef: "carol",
        scope,
        slug: composed,
      });
      await ctx.db.insert("redirects", {
        fromSlug: decomposed,
        scope,
        toSlug: "gone",
      });
    });
    await runAll(t);
    const after = await rows(t);
    expect(after.redirects).toEqual([]);
  });

  test("is idempotent and changes nothing on a second run", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("slugs", {
        resourceRef: "carol",
        scope,
        slug: decomposed,
      });
    });
    const first = await runAll(t);
    expect(first.fixed).toBe(1);
    const before = await rows(t);
    expect(await runAll(t)).toEqual({ conflicts: [], fixed: 0, isDone: false });
    expect(await rows(t)).toEqual(before);
    expect(
      await t.mutation(internal.mutations.normalizeStoredSlugs, {
        table: "redirects",
      }),
    ).toEqual({ conflicts: [], fixed: 0, isDone: true });
  });

  test.each([0, 501, 1.5])("rejects batch %s", async (batch) => {
    const t = setup();
    await expect(
      t.mutation(internal.mutations.normalizeStoredSlugs, { batch }),
    ).rejects.toMatchObject({ data: { code: "INVALID_ARGUMENT" } });
  });

  test("rename from an old row to its NFC form records no redirect", async () => {
    const t = setup();
    await t.mutation(internal.mutations.insertRaw, {
      resourceRef: "carol",
      scope,
      slug: decomposed,
    });
    expect(await rename(t, decomposed, composed)).toEqual({ ok: true });
    expect(await rows(t)).toEqual({
      redirects: [],
      slugs: [[composed, "carol"]],
    });
  });
});
