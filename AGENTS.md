<!-- convex-ai-start -->
This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read `example/convex/_generated/ai/guidelines.md` first** for
important guidelines on how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running `npx convex ai-files install`.
<!-- convex-ai-end -->

That guidelines file is generated and gitignored, so a fresh clone lacks it: the
`npx convex ai-files install` command above creates it (no login needed). It also writes
`CLAUDE.md` and `.claude/skills/`, which this repo forbids, so delete those two afterwards, then
`.claude/` itself if that leaves it empty, because `pnpm lint` (`check:agents`) fails while
`.claude` exists. If you cannot run it, use the Convex docs at https://docs.convex.dev.

# @vllnt/convex-slugs

`@vllnt/convex-slugs` is a Convex component: unique slug and handle registry with rename redirects.
It follows the vllnt Component Standard (see the `oss-packages` hub
`AGENTS.md`).

## Agent instructions

`AGENTS.md` is the sole agent-instruction source for this repository. Do not add
`CLAUDE.md` or `.claude` content.

## Architecture

```
src/
├── shared.ts              # constants + normalizeSlug (pure)
├── test.ts                # convex-test register() helper
├── client/
│   ├── index.ts           # Slugs client class (consumer-facing API)
│   └── types.ts           # public TypeScript interfaces
├── react/
│   └── index.tsx          # optional useSlugAvailable + useResolve hooks
└── component/
    ├── schema.ts           # sandboxed tables: slugs + redirects
    ├── convex.config.ts    # defineComponent("slugs")
    ├── mutations.ts        # reserve, release, rename (+ internal normalizeStoredSlugs fix-up)
    ├── queries.ts          # resolve, redirectFor, slugForResource
    └── validators.ts       # shared validators
```

## Ownership boundary

| Concern | Owner |
|---------|-------|
| Uniqueness per `(scope, slug)` | **Component** — enforced in mutation transaction |
| Redirect chain (old → new on rename) | **Component** — `redirects` table, chains collapsed |
| Unicode NFC normalization + case-folding | **Component** (`shared.ts` `normalizeSlug`) |
| `resourceRef` meaning, shape, source | **Host** — opaque string; component never inspects it |
| Auth and authorization | **Host** — component is auth-agnostic |
| Scoping strategy (per-tenant, per-type, etc.) | **Host** — passes opaque `scope` string |
| Slug configuration (length, charset, reserved words) | **Host** — passed as `SlugsOptions` at construction |

## Key design decisions

- **Unique-per-`(scope, slug)` registry.** The `slugs` table has an index on `(scope, slug)`
  (Convex indexes are not unique constraints); Convex's transactional mutations prevent
  double-reserve without application-level locking.
- **Rename records a redirect and collapses chains.** `rename(A→B)` then `rename(B→C)` rewrites the
  A→B redirect to A→C so `redirectFor(A)` always returns the live slug in one row — no
  multi-hop traversal, at most one redirect row per `(scope, fromSlug)`.
- **`release` deletes inbound redirects.** Releasing a slug removes all `redirects` rows whose
  `toSlug` equals the released slug, preventing `redirectFor` from pointing at a dead target.
- **NFC normalization unifies canonically equivalent spellings.** `normalizeSlug` applies
  `String.prototype.normalize("NFC")` before trimming and case-folding and again after
  case-folding (a lowercased letter can compose with a following mark), so precomposed and
  combining-character forms of the same letter collide. The client sends `slugKey` (the form
  before the last NFC, which 0.2.0 stored); the component looks it up first, then its NFC form
  (`lookupKeys`), and stores the NFC form, so rows 0.2.0 stored keep matching. It does not merge look-alike
  characters (homoglyphs), compatibility forms (NFKC) or zero-width characters; hosts restrict
  the alphabet with `pattern`.
- **Explicit self-rename guard.** `rename(fromSlug, toSlug)` where `fromSlug === toSlug` is
  rejected with `SLUG_TAKEN` before any DB read — avoids a spurious `SLUG_NOT_FOUND` path.
- **Host owns `resourceRef`.** It is stored and returned as an opaque string; the component never
  de-references, validates, or FK-links it.

## Docs sync

| File | Updated when |
|------|-------------|
| `README.md` | API shape, features, install instructions, or peer dep range changes |
| `docs/API.md` | Any public method signature, return shape, or validation reason changes |
| `llms.txt` | `convex` peer dep range changes; new `## Optional` entries; run `pnpm generate:llms` to check its local links |
| `CHANGELOG.md` | Every release |

`pnpm lint` (`check:docs`) and `pnpm test:package` run the docs contract in
`scripts/check-documentation.mjs`: fixed README sections, every export and error
code documented, README examples type-checked against the built package.
`pnpm check:links` checks external links (not in CI).

## Conventions

- Mutations in `mutations.ts`, queries in `queries.ts` (enforced by `convexNode` from `@vllnt/eslint-config/convex-node`).
- Explicit `args` + `returns` on every Convex function.
- Host data via typed generics / host-supplied validator keyed by an opaque ref — never `v.any()` dumps.
- 100% test coverage is BLOCKING (`vitest.config.mts` thresholds).
- Runtime deps: only official `@convex-dev/*` + `@vllnt/*`.

## Generated code

- Every `**/_generated/**` file is owned exclusively by Convex CLI codegen.
- Never create, edit, lint, or format generated files manually.
- Run `pnpm codegen` to regenerate them and commit the generated output unchanged.

## Foundation

This package follows @vllnt/typescript and @vllnt/eslint-config strictly. Never
turn off a tsconfig flag, add a local rule override or ignore, or use an inline
eslint config to get green. A disable comment is for one line, names the rule
and gives a reason (`// eslint-disable-next-line <rule> -- <why>`). If a rule is
wrong, fix it in @vllnt/eslint-config. `pnpm lint` and `pnpm typecheck` pass
with zero warnings.
