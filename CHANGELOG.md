# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Internal: code meets @vllnt/eslint-config 2.4.0 and @vllnt/typescript with no
  loosening; no API change.

## [0.2.1] - 2026-12-02

### Fixed

- Slugs are normalized with NFC again after lowercasing, so look-alike spellings such as `"H̱"`
  and `"ẖ"` are one slug, and the slug `slugForResource` returns resolves back to its resource.
  Rows stored by 0.2.0 in the old form keep resolving with the input that reserved them.
  Rollback limit: 0.2.0 looks up only the old form, so after rows are stored or moved to the new
  form, rolling back to 0.2.0 makes them miss for input that lowercases into the old form (`"H̱"`);
  the one-character spelling (`"ẖ"`) still matches.
- New internal mutation `normalizeStoredSlugs` moves those old rows to the new form in one run
  (`npx convex run --component slugs mutations:normalizeStoredSlugs '{}'`). Its optional `batch`
  (rows per page, default 100) must be an integer from 1 to 500, or it throws `INVALID_ARGUMENT`.
  It leaves and reports a
  row whose new form another resource already holds, with both resources and both forms, in its
  result and in the deployment logs. A redirect from an old name whose new form is a live slug is
  deleted, as `reserve` does, so links to that name now reach the live slug instead of
  redirecting. Run it once after upgrading: until then a row stored by 0.2.0 is found only by the
  input that reserved it (not by `"ẖ"` or by the value `slugForResource` returns), so another
  resource can reserve that look-alike, and a redirect 0.2.0 stored from the old form is not
  deleted when the name is reserved or renamed onto as `"ẖ"` (one character), so
  `redirectFor("H̱")` can still return it.
- Renaming an old-form row to its new form no longer records a redirect to itself.
- Length, pattern and reserved-word checks in `reserve` and `rename` see the composed form. For
  these letters the slug can be shorter than the input: with `minLength: 2`, `"H̱"` (2 characters
  typed, 1 once composed) is now `SLUG_INVALID`, and a `pattern` that only allowed the decomposed
  spelling now rejects it.
- The docs now say that `rename` and `release` update every redirect into the slug in one
  mutation, so a resource renamed many thousands of times can hit Convex limits.
- Docs: in `docs/API.md`, the step that settles a `normalizeStoredSlugs` conflict by renaming now
  ends with running `normalizeStoredSlugs` again, which deletes the leftover redirect from the old
  name.
- Renaming an old-form row away now records its redirect under the new form. Before, the redirect
  kept the old form, so when another resource then reserved the name as `"ẖ"`, `reserve` did not
  find it: `redirectFor("H̱")` still sent visitors to the renamed resource while `resolve("H̱")`
  returned the new holder. A redirect left under the old form of that name is dropped too. When
  another resource already holds the new form, the redirect keeps the old form, as before.

### Changed

- Internal: the privacy check gives the same result on macOS as on Linux (unsupported pattern
  forms are refused instead of silently missing), its scripts run on macOS bash 3.2, and CI fails
  red on an invalid private-pattern secret line. No effect on the published package.
- Internal: the dev-only minimatch override moves to 11.0.9 (fixes GHSA-cf2h-pxjq-68xw in dev
  tooling; the published package is unchanged).

## [0.2.0] - 2026-11-28

### Fixed

- `rename` no longer leaves a self-redirect when a slug is renamed back to an
  earlier name (A→B, then B→A left `redirectFor(A) === A` on a live slug). A
  redirect starting at the new live name is now removed. Rows 0.1.0 already
  wrote stay until that slug is renamed again or released: call `resolve`
  before `redirectFor`, as the README's `profileBySlug` example does.
- A `pattern` with the `g` or `y` flag gives the same verdict on every call
  instead of alternating.
- `@vllnt/convex-slugs/test` type-checks for consumers under `nodenext` and
  `bundler` resolution (`vite/client` reference, `.js` suffixes on relative
  imports).
- `register` from `@vllnt/convex-slugs/test` accepts a `convex-test` instance
  built from the host app's schema, as the README shows; it used to require the
  component's own schema type.

### Added

- The npm package ships `docs/API.md`, `CHANGELOG.md` and `llms.txt`, so the
  docs in `node_modules/@vllnt/convex-slugs/` match the installed version.
  `llms.txt` links to the shipped files with relative paths. `docs/API.md` lists
  every entry point, the React hooks and the `register` test helper.

### Changed

The first four entries reject input that 0.1.0 accepted; each says what to do:

- `new Slugs(...)` throws a `ConvexError` with code `INVALID_OPTIONS` for an
  empty `defaultScope`, a `minLength` or `maxLength` that is not an integer
  (for example `1.5`, `NaN` or `Infinity`), a negative `minLength`,
  `minLength > maxLength`, or `maxLength < 1`. A `NaN` or `Infinity`
  `maxLength` used to disable the length cap. A `new Slugs` at module top level
  throws when Convex loads that file, so every function in it fails. Fix the
  options; for "no client limit" use `maxLength: 1024`, the component's cap.
- The component mutations `reserve`, `release` and `rename` throw a
  `ConvexError` with code `INVALID_ARGUMENT` for an empty `scope`, an empty
  `resourceRef` (`reserve`), or `bounds` that are not integers or have
  `minLength > maxLength`. Rows that 0.1.0 stored under scope `""` can no longer
  be released or renamed. Pass a non-empty `scope` (or omit it for
  `defaultScope`) and a non-empty `resourceRef`.
- `reserve` and `rename` cap what they write at 1024 UTF-16 code units
  (`string.length`), whatever `maxLength` or `bounds` say. A longer slug or
  `toSlug` returns `{ ok: false, reason: "SLUG_INVALID" }`; a longer `scope`
  (`reserve`, `rename`) or `resourceRef` (`reserve`) throws `INVALID_ARGUMENT`.
  Shorten such values; `new Slugs` still accepts a `maxLength` over 1024, but
  the component rejects the longer slugs. Rows stored over the cap before 0.2.0
  stay readable, and `release` still removes them. Updating such a row: `rename`
  from an over-cap slug to a shorter one works; `reserve` or `rename` onto an
  over-cap slug returns `SLUG_INVALID` and leaves the row; `reserve` and
  `rename` in an over-cap scope throw `INVALID_ARGUMENT`; a row with an over-cap
  `resourceRef` keeps it when renamed.
- Reserved words are normalized like slugs (NFC, `trim()`, and lowercase unless
  `foldCase: false`), so `reservedWords: ["Admin"]` now blocks `admin` with
  `SLUG_RESERVED` (0.1.0 never matched it while `foldCase` was on). Remove a
  word from `reservedWords` if it must stay claimable.
- `engines.node` is now `>=20` (was `>=18`): the lowest supported `convex`,
  1.45, needs Node.js 20, and convex 1.49 and newer need Node.js 22. Use
  Node.js 20 or later. The peer range stays `convex@^1.45.0`.
- Release flow: `@latest` now comes only from a pushed `vX.Y.Z` tag on `main`
  (was a manual workflow run with a version-bump input). A `canary` now
  publishes on every push to `main` (was only pushes touching `src/`,
  `package.json`, the lockfile or the publish workflow, and only while a
  repository variable enabled it).
- Docs: README, `docs/API.md` and `llms.txt` rewritten to cover every export,
  reason and error code, limit and gotcha; TSDoc on every public export.
- `package.json`: `description` is now "Convex component for unique slugs,
  handles and usernames per scope, with rename redirects, a TypeScript client
  and React hooks.", `keywords` list 11 search terms, and `homepage` points to
  https://oss.vllnt.com/packages/convex-slugs.
- Internal: CI, release and docs checks, tooling and more tests.

### Removed

- Test files are no longer included in the published package.

## [0.1.0] - 2026-09-01

### Added

- First release of `@vllnt/convex-slugs`.

### Hardened (in-place review fixes, 0.1.0)

- Configurable input rules on the client: `minLength` (1), `maxLength` (256),
  `pattern?` (charset), and `reservedWords` ([]); empty/whitespace slugs are
  rejected. The component re-guards length at the trust boundary.
- Typed rejection reasons as a string-literal union — `SLUG_TAKEN`,
  `SLUG_NOT_FOUND`, `SLUG_INVALID`, `SLUG_RESERVED` — on both the Convex
  validator and the client `SlugWriteResult`.
- Redirect chains collapse: `rename` repoints existing redirects to the live
  slug (A→B→C ⇒ `redirectFor(A) === C`), keeping one row per `(scope, fromSlug)`
  via a new `by_scope_to` index. Reserving a renamed-away slug clears its
  dangling redirect.
- Registry reads use `.first()` instead of `.unique()` so a stray duplicate row
  degrades to a value rather than throwing.

### Changed

- Treat Convex `_generated` output as CLI-owned, exclude it from formatting, and
  expose a dedicated codegen script.
- Require `convex@^1.45.0` and update `convex-test` to `^0.0.56`.

### Fixed

- `release` deletes all `redirects` rows whose `toSlug` equals the released
  slug, so `redirectFor(old)` returns `null` instead of a dead target after
  release.
- `rename` rejects a self-rename (`fromSlug === toSlug`) with `SLUG_TAKEN`
  before any DB read.
- `normalizeSlug` applies Unicode NFC before trimming, so visually-identical
  slugs with different compositions collide as expected.
- `redirectFor` no longer carries a dead `.order("desc")` call.
