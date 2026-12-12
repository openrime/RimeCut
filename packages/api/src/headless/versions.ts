/**
 * Versioning anchors for the headless contract
 * (docs/rimecut-refactor.md §14.3.1).
 *
 * Rules:
 *   - `HEADLESS_API_VERSION` moves in lockstep with the shipped
 *     `@rimecut/api` package version and follows semver. Any
 *     breaking change to `HeadlessEngine`, `HeadlessSession`,
 *     `ProjectCommand`, `PortableMediaSource`, `ExportJob` or the
 *     `EngineError` union bumps the major.
 *   - `PROJECT_SCHEMA_VERSION` is the schema id embedded in every
 *     saved `ProjectDocument`. Old saves migrate through
 *     `apps/web/src/lib/project/provider-migration.ts`; the schema
 *     number only advances when the on-disk shape genuinely changes.
 *   - Capability ids stay tied to their `/vN` suffix; a headless
 *     bump does NOT retroactively renumber capability ids.
 *
 * A regression test in `packages/api/__tests__/headless-versions.test.ts`
 * asserts both constants stay parseable by `parseVersion` (major.minor.patch
 * with unsigned integer components).
 */

export const HEADLESS_API_VERSION = "0.5.0" as const;

export const PROJECT_SCHEMA_VERSION = 2 as const;

/**
 * Version anchor for the TimelineEditCommand wire protocol
 * (`timeline-command.ts`). Semver rules (frozen with v1.0.0, Task 0.2
 * of the timeline edit command protocol plan): additive new command
 * kinds / optional payload fields bump the minor; breaking envelope or
 * payload changes bump the major. Must stay in lockstep with the Rust
 * `TIMELINE_COMMAND_PROTOCOL_VERSION` mirror
 * (`rust/crates/rimecut-headless/src/timeline_command.rs`); the shared
 * golden fixture pins both.
 */
export const TIMELINE_COMMAND_PROTOCOL_VERSION = "1.21.0" as const;
