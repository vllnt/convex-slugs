import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";

import { register } from "../../src/test";

import { api, components } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  const t = convexTest(schema, modules);
  register(t);
  return t;
}

describe("slugs — reserve / resolve", () => {
  test("reserve then resolve round-trips, case-folded (happy path)", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.reserve, {
      resourceRef: "user_1",
      slug: "My-Handle",
    });
    expect(r).toEqual({ ok: true });
    // default foldCase lowercases on store + lookup
    expect(await t.query(api.queries.resolve, { slug: "MY-HANDLE" })).toBe(
      "user_1",
    );
    expect(
      await t.query(api.queries.slugForResource, { resourceRef: "user_1" }),
    ).toBe("my-handle");
  });

  test("reserving a held slug is rejected", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, { resourceRef: "a", slug: "dup" });
    const r = await t.mutation(api.mutations.reserve, {
      resourceRef: "b",
      slug: "dup",
    });
    expect(r).toEqual({ ok: false, reason: "SLUG_TAKEN" });
  });

  test("scopes are isolated", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, {
      resourceRef: "g1",
      scope: "siteA",
      slug: "home",
    });
    // same slug free in another scope
    const r = await t.mutation(api.mutations.reserve, {
      resourceRef: "g2",
      scope: "siteB",
      slug: "home",
    });
    expect(r).toEqual({ ok: true });
    expect(
      await t.query(api.queries.resolve, { scope: "siteA", slug: "home" }),
    ).toBe("g1");
    expect(
      await t.query(api.queries.resolve, { scope: "siteB", slug: "home" }),
    ).toBe("g2");
    // unknown scope misses
    expect(
      await t.query(api.queries.resolve, { scope: "siteC", slug: "home" }),
    ).toBeNull();
  });

  test("resolve / slugForResource miss returns null", async () => {
    const t = setup();
    expect(await t.query(api.queries.resolve, { slug: "ghost" })).toBeNull();
    expect(
      await t.query(api.queries.slugForResource, { resourceRef: "ghost" }),
    ).toBeNull();
  });
});

describe("slugs — release", () => {
  test("release frees the slug; releasing an unheld slug is a no-op", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, { resourceRef: "x", slug: "temp" });
    expect(
      await t.mutation(api.mutations.release, { slug: "temp" }),
    ).toBeNull();
    expect(await t.query(api.queries.resolve, { slug: "temp" })).toBeNull();
    // idempotent — no throw when nothing to release
    expect(
      await t.mutation(api.mutations.release, { slug: "temp" }),
    ).toBeNull();
  });
});

describe("slugs — rename + redirect", () => {
  test("rename moves the slug and records a redirect (happy path)", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, {
      resourceRef: "doc_1",
      slug: "old",
    });
    const r = await t.mutation(api.mutations.rename, {
      fromSlug: "old",
      toSlug: "new",
    });
    expect(r).toEqual({ ok: true });
    expect(await t.query(api.queries.resolve, { slug: "new" })).toBe("doc_1");
    expect(await t.query(api.queries.resolve, { slug: "old" })).toBeNull();
    expect(await t.query(api.queries.redirectFor, { slug: "old" })).toBe("new");
    expect(
      await t.query(api.queries.slugForResource, { resourceRef: "doc_1" }),
    ).toBe("new");
  });

  test("rename of a missing slug is rejected", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.rename, {
      fromSlug: "nope",
      toSlug: "x",
    });
    expect(r).toEqual({ ok: false, reason: "SLUG_NOT_FOUND" });
  });

  test("rename onto a held slug is rejected", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, { resourceRef: "1", slug: "a" });
    await t.mutation(api.mutations.reserve, { resourceRef: "2", slug: "b" });
    const r = await t.mutation(api.mutations.rename, {
      fromSlug: "a",
      toSlug: "b",
    });
    expect(r).toEqual({ ok: false, reason: "SLUG_TAKEN" });
  });

  test("no redirect for a slug that was never renamed", async () => {
    const t = setup();
    expect(
      await t.query(api.queries.redirectFor, { slug: "fresh" }),
    ).toBeNull();
  });
});

describe("slugs — client options (case-sensitive, custom scope)", () => {
  test("foldCase:false preserves case and is case-sensitive on lookup", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.reserveRaw, {
      resourceRef: "k1",
      slug: "CaseKept",
    });
    expect(r).toEqual({ ok: true });
    expect(await t.query(api.queries.resolveRaw, { slug: "CaseKept" })).toBe(
      "k1",
    );
    // different case does not match under foldCase:false
    expect(
      await t.query(api.queries.resolveRaw, { slug: "casekept" }),
    ).toBeNull();
  });
});

describe("slugs — redirect chains (hardening)", () => {
  test("chain A→B→C collapses: redirectFor(A) === C", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, { resourceRef: "doc", slug: "a" });
    await t.mutation(api.mutations.rename, { fromSlug: "a", toSlug: "b" });
    await t.mutation(api.mutations.rename, { fromSlug: "b", toSlug: "c" });
    // A repointed through the chain to the live slug
    expect(await t.query(api.queries.redirectFor, { slug: "a" })).toBe("c");
    expect(await t.query(api.queries.redirectFor, { slug: "b" })).toBe("c");
    expect(await t.query(api.queries.resolve, { slug: "c" })).toBe("doc");
  });

  test("renaming the same slug twice keeps one redirect row, latest target", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, { resourceRef: "r", slug: "p" });
    await t.mutation(api.mutations.rename, { fromSlug: "p", toSlug: "q1" });
    // reserve p again then rename again so the from=p redirect upserts
    await t.mutation(api.mutations.reserve, { resourceRef: "r2", slug: "p" });
    await t.mutation(api.mutations.rename, { fromSlug: "p", toSlug: "q2" });
    expect(await t.query(api.queries.redirectFor, { slug: "p" })).toBe("q2");
  });

  test("reserving a slug again clears its dangling redirect", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, {
      resourceRef: "1",
      slug: "alpha",
    });
    await t.mutation(api.mutations.rename, {
      fromSlug: "alpha",
      toSlug: "beta",
    });
    expect(await t.query(api.queries.redirectFor, { slug: "alpha" })).toBe(
      "beta",
    );
    // alpha becomes a live slug again — its redirect must be gone
    const r = await t.mutation(api.mutations.reserve, {
      resourceRef: "2",
      slug: "alpha",
    });
    expect(r).toEqual({ ok: true });
    expect(
      await t.query(api.queries.redirectFor, { slug: "alpha" }),
    ).toBeNull();
    expect(await t.query(api.queries.resolve, { slug: "alpha" })).toBe("2");
  });
});

describe("slugs — input validation (hardening)", () => {
  test("empty / whitespace slug is rejected SLUG_INVALID", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.reserve, { resourceRef: "x", slug: "" }),
    ).toEqual({
      ok: false,
      reason: "SLUG_INVALID",
    });
    expect(
      await t.mutation(api.mutations.reserve, {
        resourceRef: "x",
        slug: "   ",
      }),
    ).toEqual({ ok: false, reason: "SLUG_INVALID" });
  });

  test("slug below minLength is rejected SLUG_INVALID", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.reserveStrict, {
      resourceRef: "x",
      slug: "ab",
    });
    expect(r).toEqual({ ok: false, reason: "SLUG_INVALID" });
  });

  test("slug over maxLength is rejected SLUG_INVALID", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.reserveStrict, {
      resourceRef: "x",
      slug: "toolongslug",
    });
    expect(r).toEqual({ ok: false, reason: "SLUG_INVALID" });
  });

  test("slug failing the charset pattern is rejected SLUG_INVALID", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.reserveStrict, {
      resourceRef: "x",
      slug: "Bad_One",
    });
    expect(r).toEqual({ ok: false, reason: "SLUG_INVALID" });
  });

  test("reserved word is rejected SLUG_RESERVED", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.reserveStrict, {
      resourceRef: "x",
      slug: "admin",
    });
    expect(r).toEqual({ ok: false, reason: "SLUG_RESERVED" });
  });

  test("a valid constrained slug reserves", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.reserveStrict, {
      resourceRef: "x",
      slug: "ok-1",
    });
    expect(r).toEqual({ ok: true });
    expect(
      await t.query(api.queries.resolve, { scope: "strict", slug: "ok-1" }),
    ).toBe("x");
  });

  test("rename target is validated (invalid toSlug rejected)", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserveStrict, {
      resourceRef: "x",
      slug: "src",
    });
    const reserved = await t.mutation(api.mutations.renameStrict, {
      fromSlug: "src",
      toSlug: "root",
    });
    expect(reserved).toEqual({ ok: false, reason: "SLUG_RESERVED" });
    const tooShort = await t.mutation(api.mutations.renameStrict, {
      fromSlug: "src",
      toSlug: "no",
    });
    expect(tooShort).toEqual({ ok: false, reason: "SLUG_INVALID" });
    const ok = await t.mutation(api.mutations.renameStrict, {
      fromSlug: "src",
      toSlug: "dst",
    });
    expect(ok).toEqual({ ok: true });
  });
});

describe("slugs — component length backstop (hardening)", () => {
  test("component reserve re-guards length even when the client is bypassed", async () => {
    const t = setup();
    // empty after the host bypasses client validation → SLUG_INVALID
    expect(
      await t.mutation(api.mutations.reserveDirect, {
        maxLength: 10,
        minLength: 1,
        resourceRef: "x",
        slug: "",
      }),
    ).toEqual({ ok: false, reason: "SLUG_INVALID" });
    // over maxLength → SLUG_INVALID
    expect(
      await t.mutation(api.mutations.reserveDirect, {
        maxLength: 4,
        minLength: 1,
        resourceRef: "x",
        slug: "way-too-long",
      }),
    ).toEqual({ ok: false, reason: "SLUG_INVALID" });
  });

  test("component rename re-guards toSlug length when the client is bypassed", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserveDirect, {
      maxLength: 10,
      minLength: 1,
      resourceRef: "x",
      slug: "live",
    });
    // below minLength
    expect(
      await t.mutation(api.mutations.renameDirect, {
        fromSlug: "live",
        maxLength: 10,
        minLength: 3,
        toSlug: "ab",
      }),
    ).toEqual({ ok: false, reason: "SLUG_INVALID" });
    // over maxLength
    expect(
      await t.mutation(api.mutations.renameDirect, {
        fromSlug: "live",
        maxLength: 4,
        minLength: 1,
        toSlug: "way-too-long",
      }),
    ).toEqual({ ok: false, reason: "SLUG_INVALID" });
  });
});

describe("slugs — release cleans up inbound redirects (fix)", () => {
  test("stale redirect: reserve→rename→release removes the inbound redirect", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, { resourceRef: "r1", slug: "foo" });
    await t.mutation(api.mutations.rename, { fromSlug: "foo", toSlug: "bar" });
    // "foo" now redirects to "bar"
    expect(await t.query(api.queries.redirectFor, { slug: "foo" })).toBe("bar");
    // release "bar" — should also clear the foo→bar redirect
    await t.mutation(api.mutations.release, { slug: "bar" });
    // redirectFor("foo") must return null, not the dead "bar"
    expect(await t.query(api.queries.redirectFor, { slug: "foo" })).toBeNull();
  });

  test("release with no inbound redirects is a no-op (idempotent)", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, {
      resourceRef: "s1",
      slug: "solo",
    });
    // no redirects point at "solo"
    await t.mutation(api.mutations.release, { slug: "solo" });
    expect(await t.query(api.queries.resolve, { slug: "solo" })).toBeNull();
  });
});

describe("slugs — self-rename guard (fix)", () => {
  test("rename slug to itself returns SLUG_TAKEN", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, {
      resourceRef: "r1",
      slug: "same",
    });
    const r = await t.mutation(api.mutations.rename, {
      fromSlug: "same",
      toSlug: "same",
    });
    expect(r).toEqual({ ok: false, reason: "SLUG_TAKEN" });
    // the slug must still be held after the rejected self-rename
    expect(await t.query(api.queries.resolve, { slug: "same" })).toBe("r1");
    // no redirect row created
    expect(await t.query(api.queries.redirectFor, { slug: "same" })).toBeNull();
  });

  test("rename slug to a different target succeeds (guard only blocks self)", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, {
      resourceRef: "r2",
      slug: "from2",
    });
    const r = await t.mutation(api.mutations.rename, {
      fromSlug: "from2",
      toSlug: "to2",
    });
    expect(r).toEqual({ ok: true });
  });
});

describe("slugs — NFC normalization (fix)", () => {
  test("NFD and NFC forms of the same slug collide (SLUG_TAKEN)", async () => {
    const t = setup();
    // U+0065 + U+0301 (NFD: 'e' + combining acute) — visually identical to U+00E9
    const nfdSlug = "é-handle";
    // U+00E9 (NFC precomposed: 'é') — the composed form
    const nfcSlug = "é-handle";
    // reserve the NFD form — after NFC normalization it becomes the precomposed form
    const r1 = await t.mutation(api.mutations.reserve, {
      resourceRef: "r1",
      slug: nfdSlug,
    });
    expect(r1).toEqual({ ok: true });
    // reserving the same slug in NFC form must be rejected as SLUG_TAKEN
    const r2 = await t.mutation(api.mutations.reserve, {
      resourceRef: "r2",
      slug: nfcSlug,
    });
    expect(r2).toEqual({ ok: false, reason: "SLUG_TAKEN" });
  });
});

describe("slugs — length boundary (exact)", () => {
  test("slug at exactly minLength succeeds", async () => {
    const t = setup();
    // strictSlugs has minLength:3, maxLength:8, scope:"strict"
    const r = await t.mutation(api.mutations.reserveStrict, {
      resourceRef: "x",
      slug: "abc",
    });
    expect(r).toEqual({ ok: true });
  });

  test("slug at exactly maxLength succeeds", async () => {
    const t = setup();
    // strictSlugs maxLength:8 — a slug of 8 chars
    const r = await t.mutation(api.mutations.reserveStrict, {
      resourceRef: "y",
      slug: "abcd-efg",
    });
    expect(r).toEqual({ ok: true });
  });
});

describe("slugs — redirect scope isolation", () => {
  test("same fromSlug in two scopes resolves independently", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, {
      resourceRef: "r1",
      scope: "scopeA",
      slug: "handle",
    });
    await t.mutation(api.mutations.reserve, {
      resourceRef: "r2",
      scope: "scopeB",
      slug: "handle",
    });
    await t.mutation(api.mutations.rename, {
      fromSlug: "handle",
      scope: "scopeA",
      toSlug: "handle-v2",
    });
    await t.mutation(api.mutations.rename, {
      fromSlug: "handle",
      scope: "scopeB",
      toSlug: "handle-v3",
    });
    expect(
      await t.query(api.queries.redirectFor, {
        scope: "scopeA",
        slug: "handle",
      }),
    ).toBe("handle-v2");
    expect(
      await t.query(api.queries.redirectFor, {
        scope: "scopeB",
        slug: "handle",
      }),
    ).toBe("handle-v3");
  });
});

describe("slugs — behaviour the README documents", () => {
  test("a host sees the component's ConvexError code", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.release, { scope: "", slug: "a" }),
    ).rejects.toMatchObject({ data: { code: "INVALID_ARGUMENT" } });
  });

  test("a slug failing the client checks returns SLUG_INVALID before the empty scope is seen", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.reserve, {
        resourceRef: "r",
        scope: "",
        slug: " ",
      }),
    ).toEqual({ ok: false, reason: "SLUG_INVALID" });
    await expect(
      t.mutation(api.mutations.reserve, {
        resourceRef: "r",
        scope: "",
        slug: "ok",
      }),
    ).rejects.toMatchObject({ data: { code: "INVALID_ARGUMENT" } });
  });

  test("queries with an empty scope or slug return null instead of throwing", async () => {
    const t = setup();
    expect(
      await t.query(api.queries.resolve, { scope: "", slug: "a" }),
    ).toBeNull();
    expect(await t.query(api.queries.resolve, { slug: "" })).toBeNull();
  });

  test("the same resourceRef reserving its own slug again gets SLUG_TAKEN", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, {
      resourceRef: "r1",
      slug: "mine",
    });
    expect(
      await t.mutation(api.mutations.reserve, {
        resourceRef: "r1",
        slug: "mine",
      }),
    ).toEqual({ ok: false, reason: "SLUG_TAKEN" });
  });
});

describe("slugs — documented defaults", () => {
  test("default options: minLength 1, maxLength 256, scope global, case folded", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.reserve, {
        resourceRef: "max",
        slug: "a".repeat(256),
      }),
    ).toEqual({ ok: true });
    expect(
      await t.mutation(api.mutations.reserve, {
        resourceRef: "over",
        slug: "b".repeat(257),
      }),
    ).toEqual({ ok: false, reason: "SLUG_INVALID" });
    expect(
      await t.mutation(api.mutations.reserve, {
        resourceRef: "one",
        slug: "B",
      }),
    ).toEqual({ ok: true });
    expect(
      await t.query(components.slugs.queries.resolve, {
        scope: "global",
        slug: "b",
      }),
    ).toBe("one");
  });

  test("one resourceRef may hold several slugs; slugForResource returns one of them", async () => {
    const t = setup();
    await t.mutation(api.mutations.reserve, {
      resourceRef: "multi",
      slug: "first",
    });
    await t.mutation(api.mutations.reserve, {
      resourceRef: "multi",
      slug: "second",
    });
    expect(await t.query(api.queries.resolve, { slug: "first" })).toBe("multi");
    expect(await t.query(api.queries.resolve, { slug: "second" })).toBe(
      "multi",
    );
    expect(["first", "second"]).toContain(
      await t.query(api.queries.slugForResource, { resourceRef: "multi" }),
    );
  });
});
