/**
 * Command envelope applied to a `ProjectDocument`
 * (docs/rimecut-refactor.md §14.3.1, §14.3.2 "Revision/precondition").
 *
 * Commands are the ONLY way to mutate a `ProjectDocument`: hosts
 * never write to the document directly. The `expectedRevision` field
 * is the precondition — the session rejects with
 * `project-revision-stale` when the observed revision has moved on,
 * so multiple UI panels and CLI callers can safely race without
 * clobbering each other's edits.
 */
import type { EngineError } from "./engine-error";
import type { ProjectDocument, ProjectRevision } from "./project-document";
import type { ProjectHistoryState } from "./project-transaction";

export const PROJECT_COMMAND_KINDS = [
	"project.open",
	"project.close",
	"project.import-media",
	"project.remove-media",
	"project.set-provider",
	"project.set-providers",
	"project.clear-provider",
	"project.upsert-scene",
	"project.commit-timeline",
	"project.remove-scene",
	"project.reorder-scenes",
	"project.set-current-scene",
	"project.update-metadata",
	"project.update-settings",
	"project.migrate-schema",
	"project.transaction",
] as const;

export type ProjectCommandKind = (typeof PROJECT_COMMAND_KINDS)[number];

export interface ProjectCommand {
	readonly kind: ProjectCommandKind;
	/** Session-unique command id; hosts use it for idempotence + replay. */
	readonly commandId: string;
	/** Revision the caller believed the project was on when composing this command. */
	readonly expectedRevision: ProjectRevision["counter"];
	/**
	 * Each kind owns its payload validation. `project.transaction` uses the
	 * closed `ProjectTransactionPayload` contract and the shared native executor;
	 * legacy project handlers retain their existing per-kind validation.
	 * Payloads must contain portable JSON for Worker and native transports.
	 */
	readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * Diff applied to the project as a result of a `ProjectCommand`.
 * Hosts receive the patch alongside the new revision so they can
 * update their UI without re-parsing the whole document. `patch`
 * follows a subset of RFC 6902 (`add`/`replace`/`remove`); ordered
 * arrays use numeric indices, keyed objects use property names.
 */
export interface ProjectPatch {
	readonly ops: readonly (
		| {
				readonly op: "add" | "replace";
				readonly path: string;
				readonly value: unknown;
		  }
		| {
				readonly op: "remove";
				readonly path: string;
		  }
	)[];
}

export type ProjectCommandResult =
	| {
			readonly status: "applied";
			readonly commandId: string;
			readonly nextRevision: ProjectRevision;
			readonly patch: ProjectPatch;
			readonly document: ProjectDocument;
			readonly undoToken?: string;
			readonly history?: ProjectHistoryState;
	  }
	| {
			readonly status: "unchanged";
			readonly commandId: string;
			readonly revision: ProjectRevision;
			readonly document: ProjectDocument;
			readonly history?: ProjectHistoryState;
	  }
	| ProjectCommandFailure;

export interface ProjectCommandFailure {
	readonly status: "failed";
	readonly commandId: string;
	readonly error: EngineError;
}
