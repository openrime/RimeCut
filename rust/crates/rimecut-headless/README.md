# rimecut-headless

Portable `HeadlessEngine` / `HeadlessSession` contract for RimeCut
Phase 2 (docs/rimecut-refactor.md §14.3.4). This crate mirrors the
TypeScript contract in `@rimecut/api/headless` so Tauri, CLI and
community adapters share command semantics without going through
TypeScript.

- `EngineError` — closed enum matching the `EngineErrorCode`
  union in `@rimecut/api/headless`.
- `ProjectDocument`, `ProjectRevision`, `ProjectCommand`,
  `ProjectPatch` — serde-serialisable data model that
  structuredClones cleanly across IPC.
- `HeadlessEngine`, `HeadlessSession` — async traits every host
  implementation satisfies.
- `InMemoryHeadlessEngine` / `InMemoryHeadlessSession` —
  reference state machine, tested against the same 12 assertions
  the TS `InMemoryHeadlessEngine` passes.
- `create_timeline_engine(InMemoryEngineOptions)` — public production
  composition for desktop/mobile native clients and the same Rust core
  compiled to WASM. It installs `TimelineSdkExecutor`, dispatching typed
  edits through `rimecut_timeline::execute_edit_on_document`, while retaining
  configured providers, capability descriptors, and ID/hash factories.
  It deliberately replaces `options.edit_executor`; use the reference
  engine constructor when injecting a custom executor.
  Scene changes and optional first-visual project settings commit in one revision
  and patch event. Undo/redo records only touched render settings and frame-rate
  fields; grouped edits retain each field's earliest before and latest after value.
  `originalCanvasSize` is optional and omitted from serialized legacy documents.

```rust,no_run
use rimecut_headless::{create_timeline_engine, HeadlessEngine, InMemoryEngineOptions,
    ProjectDocument, SessionOpenOptions, TimelineEditCommand};

async fn edit(document: ProjectDocument, command: TimelineEditCommand)
    -> Result<(), rimecut_headless::EngineError>
{
    let engine = create_timeline_engine(InMemoryEngineOptions::default());
    let session = engine.open_session(SessionOpenOptions {
        document,
        user_providers: Default::default(),
    }).await?;
    session.begin_edit_group("gesture").await?;
    let result = session.execute_edit(command).await;
    session.end_edit_group().await?;
    match result? {
        rimecut_headless::TimelineEditResult::Applied { .. } => {}
        rimecut_headless::TimelineEditResult::Failed { error, .. } => return Err(error),
    }
    session.dispose().await?;
    Ok(())
}
```

Group acknowledgements are awaitable and serialized with edit/undo/redo.
Groups combine successful history entries, not atomic transactions:
failed commands leave earlier successful edits in the open group, and
callers close the group with `end_edit_group` on both success and failure.
Nested groups and edits targeting another scene after the first grouped
edit reject before mutation. Empty groups create no undo entry and do not
discard redo. Merge keys cannot join scenes or cross a completed group.

History snapshots store the complete scene entry payload, preserving its
portable wrapper and extension fields. Edit/undo/redo patches replace
`/scenes/{index}/payload` with that complete payload; consumers apply the
delta alongside `nextRevision`. History stack movement occurs only after
successful replay. Replay identity includes kind, scene ID, and payload,
but not `expectedRevision`, so a retry returns the original applied result.

License: MIT OR Apache-2.0.
