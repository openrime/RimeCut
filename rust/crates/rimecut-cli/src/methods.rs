//! Versioned method table — the Phase 0 frozen vocabulary surfaced to
//! agents (`rimecut-cli methods`, docs/rimecut-cli-for-agent.md §8).
//!
//! Serve-mode methods (§8.2) shipped in v1.1 (Phase 2); `session.open`
//! and `session.close` are lifecycle, not table entries.
//!
//! v1.7.0: `element.trim` is now a pure transport over the
//! TimelineEditCommand protocol (TIMELINE_COMMAND_PROTOCOL_VERSION
//! 1.0.0) — responses carry commandId/status/revision.

use serde::Serialize;

pub const METHOD_TABLE_VERSION: &str = "1.9.0";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MethodEntry {
    pub name: &'static str,
    /// One-shot subcommand or serve-mode JSON-RPC method.
    pub kind: MethodKind,
    pub summary: &'static str,
    /// Exit code class on failure (one-shot mode).
    pub exit_codes: &'static [(&'static str, i32)],
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MethodKind {
    OneShot,
    Serve,
}

/// The frozen v1 vocabulary. Additions are additive minor bumps;
/// renames/removals are forbidden within a major.
pub const METHOD_TABLE: &[MethodEntry] = &[
    MethodEntry {
        name: "methods",
        kind: MethodKind::OneShot,
        summary: "Print this versioned method table as JSON",
        exit_codes: &[],
    },
    MethodEntry {
        name: "inspect",
        kind: MethodKind::OneShot,
        summary: "Report scenes, tracks, elements, media refs of a project document",
        exit_codes: &[
            ("project-io", 2),
            ("project-invalid", 3),
            ("timeline-invalid", 4),
        ],
    },
    MethodEntry {
        name: "render",
        kind: MethodKind::OneShot,
        summary: "Render one frame of the current scene to a PNG file",
        exit_codes: &[
            ("project-io", 2),
            ("project-invalid", 3),
            ("timeline-invalid", 4),
            ("gpu-unavailable", 5),
            ("render-failed", 6),
            ("output-write", 7),
        ],
    },
    MethodEntry {
        name: "project.info",
        kind: MethodKind::Serve,
        summary: "Report project metadata, revision, scenes",
        exit_codes: &[],
    },
    MethodEntry {
        name: "project.apply",
        kind: MethodKind::Serve,
        summary: "Apply a native project command transaction",
        exit_codes: &[],
    },
    MethodEntry {
        name: "timeline.get",
        kind: MethodKind::Serve,
        summary: "Report the current scene's tracks, elements, bookmarks",
        exit_codes: &[],
    },
    MethodEntry {
        name: "edit.execute",
        kind: MethodKind::Serve,
        summary: "Execute a timeline edit command",
        exit_codes: &[],
    },
    MethodEntry {
        name: "edit.undo",
        kind: MethodKind::Serve,
        summary: "Undo the latest timeline edit",
        exit_codes: &[],
    },
    MethodEntry {
        name: "edit.redo",
        kind: MethodKind::Serve,
        summary: "Redo the latest timeline edit",
        exit_codes: &[],
    },
    MethodEntry {
        name: "edit.begin-group",
        kind: MethodKind::Serve,
        summary: "Begin a grouped edit",
        exit_codes: &[],
    },
    MethodEntry {
        name: "edit.end-group",
        kind: MethodKind::Serve,
        summary: "End a grouped edit",
        exit_codes: &[],
    },
    MethodEntry {
        name: "scene.new",
        kind: MethodKind::Serve,
        summary: "Create a fresh scene and make it current",
        exit_codes: &[],
    },
    MethodEntry {
        name: "element.add",
        kind: MethodKind::Serve,
        summary: "Insert an element into a track (anchor before another)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "element.remove",
        kind: MethodKind::Serve,
        summary: "Remove an element by id",
        exit_codes: &[],
    },
    MethodEntry {
        name: "element.move",
        kind: MethodKind::Serve,
        summary: "Move an element to a track position",
        exit_codes: &[],
    },
    MethodEntry {
        name: "element.trim",
        kind: MethodKind::Serve,
        summary: "Adjust start/duration/trim in ticks",
        exit_codes: &[],
    },
    MethodEntry {
        name: "element.split",
        kind: MethodKind::Serve,
        summary: "Split an element at an absolute timeline tick (protocol)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "element.set-param",
        kind: MethodKind::Serve,
        summary: "Merge a params patch into an element",
        exit_codes: &[],
    },
    MethodEntry {
        name: "transition.set",
        kind: MethodKind::Serve,
        summary: "Set a transition between two elements",
        exit_codes: &[],
    },
    MethodEntry {
        name: "transition.remove",
        kind: MethodKind::Serve,
        summary: "Remove a transition between two elements",
        exit_codes: &[],
    },
    MethodEntry {
        name: "bookmark.add",
        kind: MethodKind::Serve,
        summary: "Add a bookmark to the current scene",
        exit_codes: &[],
    },
    MethodEntry {
        name: "track.add",
        kind: MethodKind::Serve,
        summary: "Add a track to the current scene",
        exit_codes: &[],
    },
    MethodEntry {
        name: "track.remove",
        kind: MethodKind::Serve,
        summary: "Remove a non-main track by id (protocol)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "project.checkpoint",
        kind: MethodKind::Serve,
        summary: "Checkpoint the document into history",
        exit_codes: &[],
    },
    MethodEntry {
        name: "project.restore",
        kind: MethodKind::Serve,
        summary: "Restore the document from a checkpoint",
        exit_codes: &[],
    },
    MethodEntry {
        name: "project.log",
        kind: MethodKind::Serve,
        summary: "List history entries, newest first",
        exit_codes: &[],
    },
    MethodEntry {
        name: "project.save",
        kind: MethodKind::Serve,
        summary: "Persist the document to a project JSON file",
        exit_codes: &[],
    },
    MethodEntry {
        name: "render.frame",
        kind: MethodKind::Serve,
        summary: "Render one frame of the current scene to PNG",
        exit_codes: &[],
    },
    MethodEntry {
        name: "media.open",
        kind: MethodKind::Serve,
        summary: "Register an image media file for rendering (validated, idempotent)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "media.close",
        kind: MethodKind::Serve,
        summary: "Unregister a media file (refused while an element references it)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "project.diff",
        kind: MethodKind::Serve,
        summary: "RFC-6902-style ops between two revisions (0 = as loaded)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "cli.methods",
        kind: MethodKind::Serve,
        summary: "The versioned method table (works without a session)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "probe",
        kind: MethodKind::OneShot,
        summary: "Report media file kind, dimensions, and container (JSON)",
        exit_codes: &[("project-io", 2)],
    },
    MethodEntry {
        name: "export",
        kind: MethodKind::OneShot,
        summary: "Export the project to a video file via the browser-engine worker",
        exit_codes: &[
            ("project-io", 2),
            ("project-invalid", 3),
            ("timeline-invalid", 4),
            ("gpu-unavailable", 5),
            ("render-failed", 6),
        ],
    },
    MethodEntry {
        name: "mask.set",
        kind: MethodKind::Serve,
        summary: "Set (replace-or-append) a mask on an element (protocol)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "mask.remove",
        kind: MethodKind::Serve,
        summary: "Remove a mask from an element by id (protocol)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "animation.set",
        kind: MethodKind::Serve,
        summary: "Replace an element animation channel's keyframes (protocol)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "animation.remove",
        kind: MethodKind::Serve,
        summary: "Remove an element animation channel by propertyPath (protocol)",
        exit_codes: &[],
    },
    MethodEntry {
        name: "export.start",
        kind: MethodKind::Serve,
        summary: "Run an export job of the current session to a video file",
        exit_codes: &[],
    },
    MethodEntry {
        name: "export.cancel",
        kind: MethodKind::Serve,
        summary: "Cancel a running export job by id",
        exit_codes: &[],
    },
];

pub fn print_methods() -> Result<(), crate::CliError> {
    let table = serde_json::json!({
        "version": METHOD_TABLE_VERSION,
        "methods": METHOD_TABLE,
    });
    println!(
        "{}",
        serde_json::to_string_pretty(&table)
            .map_err(|e| crate::CliError::Internal(e.to_string()))?
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn method_table_serialises_every_entry() {
        let json = serde_json::to_value(METHOD_TABLE).expect("serialise");
        let methods = json.as_array().expect("array");
        let expected = [
            "methods",
            "inspect",
            "render",
            "project.info",
            "project.apply",
            "timeline.get",
            "edit.execute",
            "edit.undo",
            "edit.redo",
            "edit.begin-group",
            "edit.end-group",
            "scene.new",
            "element.add",
            "element.remove",
            "element.move",
            "element.trim",
            "element.split",
            "element.set-param",
            "transition.set",
            "transition.remove",
            "bookmark.add",
            "track.add",
            "track.remove",
            "project.checkpoint",
            "project.restore",
            "project.log",
            "project.save",
            "render.frame",
            "media.open",
            "media.close",
            "project.diff",
            "cli.methods",
            "probe",
            "export",
            "mask.set",
            "mask.remove",
            "animation.set",
            "animation.remove",
            "export.start",
            "export.cancel",
        ];
        let actual: Vec<&str> = METHOD_TABLE.iter().map(|entry| entry.name).collect();
        assert_eq!(actual, expected);
        assert_eq!(methods.len(), expected.len());
        for entry in methods {
            assert!(entry["name"].is_string());
            assert!(entry["kind"].is_string());
            assert!(entry["summary"].is_string());
        }
    }

    #[test]
    fn method_names_are_unique() {
        let mut names: Vec<&str> = METHOD_TABLE.iter().map(|m| m.name).collect();
        names.sort_unstable();
        let count = names.len();
        names.dedup();
        assert_eq!(names.len(), count, "duplicate method names in table");
    }
}
