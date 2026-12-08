// @vitest-environment node

/**
 * Unit tests for the optional React front-tooling hooks. `convex/react`'s
 * `useQuery` is mocked so the hooks are exercised in isolation — no live Convex
 * client. Each hook runs inside a real React render (`react-dom/server`), so no
 * DOM is needed; the global vitest env stays edge-runtime for the backend suite.
 */

import { createElement } from "react";

import { useQuery } from "convex/react";
import type { FunctionReference } from "convex/server";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useResolve, useSlugAvailable } from "./index.js";

vi.mock("convex/react", () => ({
  useQuery: vi.fn(),
}));

const mockedUseQuery = vi.mocked(useQuery);

// eslint-disable-next-line unicorn/no-null -- the resolve query returns null for a free slug, so the mocked useQuery must too
const FREE = null;

/** Renders `hook` once inside a React component and returns its value. */
function renderHook<T>(hook: () => T): { result: { current: T } } {
  const rendered: { result?: { current: T } } = {};
  function Probe(): undefined {
    rendered.result = { current: hook() };
  }
  renderToStaticMarkup(createElement(Probe));
  if (rendered.result === undefined) throw new Error("the hook did not run");
  return { result: rendered.result };
}

// A stand-in for the host's re-exported `resolve` query reference. The hooks
// forward it to `useQuery` and nothing else, so an opaque cast is enough here.
const resolveRef = "resolveRef" as unknown as FunctionReference<
  "query",
  "public",
  { scope?: string; slug: string },
  null | string
>;

beforeEach(() => {
  mockedUseQuery.mockReset();
});

describe("useResolve", () => {
  it("forwards (ref, args) to useQuery and returns the held resourceRef", () => {
    mockedUseQuery.mockReturnValue("user_1");
    const args = { scope: "users", slug: "my-handle" };

    const { result } = renderHook(() => useResolve(resolveRef, args));

    expect(mockedUseQuery).toHaveBeenCalledWith(resolveRef, args);
    expect(result.current).toBe("user_1");
  });

  it("returns undefined while the query is loading", () => {
    // After mockReset, useQuery returns undefined: the loading state.

    const { result } = renderHook(() =>
      useResolve(resolveRef, { slug: "loading" }),
    );

    expect(result.current).toBeUndefined();
  });

  it("returns null when the slug is free", () => {
    mockedUseQuery.mockReturnValue(FREE);

    const { result } = renderHook(() =>
      useResolve(resolveRef, { slug: "free" }),
    );

    expect(result.current).toBeNull();
  });
});

describe("useSlugAvailable", () => {
  it("forwards (ref, args) to useQuery", () => {
    mockedUseQuery.mockReturnValue(FREE);
    const args = { scope: "users", slug: "candidate" };

    renderHook(() => useSlugAvailable(resolveRef, args));

    expect(mockedUseQuery).toHaveBeenCalledWith(resolveRef, args);
  });

  it("loading: useQuery undefined -> available undefined, resourceRef null", () => {
    // After mockReset, useQuery returns undefined: the loading state.

    const { result } = renderHook(() =>
      useSlugAvailable(resolveRef, { slug: "loading" }),
    );

    expect(result.current.available).toBeUndefined();
    expect(result.current.resourceRef).toBeNull();
  });

  it("free: useQuery null -> available true, resourceRef null", () => {
    mockedUseQuery.mockReturnValue(FREE);

    const { result } = renderHook(() =>
      useSlugAvailable(resolveRef, { slug: "free" }),
    );

    expect(result.current.available).toBe(true);
    expect(result.current.resourceRef).toBeNull();
  });

  it("taken: useQuery string -> available false, resourceRef the holder", () => {
    mockedUseQuery.mockReturnValue("user_42");

    const { result } = renderHook(() =>
      useSlugAvailable(resolveRef, { slug: "taken" }),
    );

    expect(result.current.available).toBe(false);
    expect(result.current.resourceRef).toBe("user_42");
  });
});
