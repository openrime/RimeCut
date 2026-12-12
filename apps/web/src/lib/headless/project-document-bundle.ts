import type {
	ProjectDocument,
	ProjectDocumentBundle,
	ProjectForkIdentity,
	ProjectTransactionOutcome,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import {
	executeProjectTransactionJson,
	forkProjectDocumentJson,
} from "rimecut-wasm";
import type { TProject } from "@/lib/project/types";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { projectProviderLocks } from "@/lib/project/provider-migration";
import { projectToHeadlessDocument } from "./project-document-adapter";

/** Edit a stored canonical checkpoint without constructing a worker or editor UI. */
export async function renameStoredProjectDocument(
	project: TProject,
	title: string,
	updatedAtMs: number,
): Promise<TProject> {
	const document = await projectToHeadlessDocument(
		project,
		getCurrentPlatform(),
	);
	const session = await createInMemoryEngine({
		projectTransactionExecutor: async (draft, payload) =>
			JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(draft),
					JSON.stringify(payload),
				),
			) as ProjectTransactionOutcome,
	}).openSession({ document });
	try {
		const result = await session.apply({
			kind: "project.transaction",
			commandId: `stored-title-${updatedAtMs}`,
			expectedRevision: document.revision.counter,
			payload: {
				payloadVersion: 1,
				history: "none",
				operations: [
					{ op: "project.update-metadata", updates: { title, updatedAtMs } },
				],
			},
		});
		if (result.status === "failed") throw new Error(result.error.message);
		const canonical = await session.snapshot();
		return {
			...project,
			metadata: {
				...project.metadata,
				name: canonical.metadata.title,
				updatedAt: new Date(canonical.metadata.updatedAtMs),
			},
			providers: projectProviderLocks(canonical.providers),
			headlessDocumentBundle: { bundleVersion: 1, document: canonical },
			commandHistory: undefined,
		};
	} finally {
		await session.dispose();
	}
}

/** Assign a new durable project identity while retaining every canonical envelope. */
export async function forkStoredProjectDocument(
	project: TProject,
	identity: ProjectForkIdentity,
): Promise<TProject> {
	const source = await projectToHeadlessDocument(project, getCurrentPlatform());
	const document = JSON.parse(
		forkProjectDocumentJson(JSON.stringify(source), JSON.stringify(identity)),
	) as ProjectDocument;
	if (
		document.projectId !== identity.projectId ||
		document.revision.counter !== 0
	)
		throw new Error("Invalid canonical project fork result");
	const bundle: ProjectDocumentBundle = { bundleVersion: 1, document };
	return {
		...project,
		metadata: {
			...project.metadata,
			id: document.projectId,
			name: document.metadata.title,
			createdAt: new Date(document.metadata.createdAtMs),
			updatedAt: new Date(document.metadata.updatedAtMs),
		},
		providers: projectProviderLocks(document.providers),
		headlessDocumentBundle: bundle,
		commandHistory: undefined,
	};
}
