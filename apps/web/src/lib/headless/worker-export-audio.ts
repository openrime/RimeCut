import type {
	ExportAudioFactory,
	ExportAudioInput,
	ExportAudioSamples,
	ExportAudioSource,
} from "./export-audio";

type AudioOperation =
	| { readonly operation: "open"; readonly input: ExportAudioInput }
	| {
			readonly operation: "render";
			readonly startSample: number;
			readonly sampleCount: number;
	  }
	| { readonly operation: "close" };

export type ExportAudioHostRequest = AudioOperation & {
	readonly kind: "export-audio";
	readonly id: number;
	readonly jobId: string;
};

type AudioResponse = {
	readonly kind: "export-audio-response";
	readonly id: number;
	readonly value?: ExportAudioSamples;
	readonly error?: string;
};

/** Only Web Audio crosses to the page. Rendering, encoding and the Rust job stay in the Worker. */
export function createWorkerExportAudioFactory(scope: {
	addEventListener(
		type: "message",
		listener: (event: MessageEvent) => void,
	): void;
	postMessage(message: ExportAudioHostRequest): void;
}): ExportAudioFactory {
	let nextId = 1;
	const pending = new Map<
		number,
		{
			resolve: (value: ExportAudioSamples | undefined) => void;
			reject: (error: Error) => void;
		}
	>();
	scope.addEventListener("message", (event: MessageEvent) => {
		const response = event.data as AudioResponse;
		if (response.kind !== "export-audio-response") return;
		const entry = pending.get(response.id);
		if (!entry) return;
		pending.delete(response.id);
		if (response.error !== undefined) entry.reject(new Error(response.error));
		else entry.resolve(response.value);
	});
	const call = (
		jobId: string,
		operation: AudioOperation,
	): Promise<ExportAudioSamples | undefined> => {
		const id = nextId++;
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject });
			try {
				scope.postMessage({
					kind: "export-audio",
					id,
					jobId,
					...operation,
				} satisfies ExportAudioHostRequest);
			} catch (error) {
				pending.delete(id);
				reject(error);
			}
		});
	};
	return async (input) => {
		await call(input.jobId, { operation: "open", input });
		let disposal: Promise<void> | null = null;
		return {
			sampleRate: input.sampleRate,
			async renderSamples(startSample, sampleCount) {
				const value = await call(input.jobId, {
					operation: "render",
					startSample,
					sampleCount,
				});
				if (!value)
					throw new Error("Page audio host returned no scheduled samples");
				return value;
			},
			dispose() {
				disposal ??= call(input.jobId, { operation: "close" }).then(() => {});
				return disposal;
			},
		};
	};
}

export function createExportAudioHost(
	post: (response: AudioResponse, transfer: Transferable[]) => void,
) {
	const sources = new Map<string, Promise<ExportAudioSource>>();
	let disposed = false;
	return {
		async handle(request: ExportAudioHostRequest): Promise<void> {
			try {
				if (disposed) throw new Error("Export audio host is disposed");
				let value: ExportAudioSamples | undefined;
				switch (request.operation) {
					case "open": {
						if (sources.has(request.jobId))
							throw new Error(
								`Export audio source already exists: ${request.jobId}`,
							);
						const source = import("./export-audio").then(
							({ createPageExportAudioSource }) =>
								createPageExportAudioSource(request.input),
						);
						sources.set(request.jobId, source);
						try {
							await source;
						} catch (error) {
							sources.delete(request.jobId);
							throw error;
						}
						break;
					}
					case "render": {
						const source = await sources.get(request.jobId);
						if (!source)
							throw new Error(`Unknown export audio source: ${request.jobId}`);
						value = await source.renderSamples(
							request.startSample,
							request.sampleCount,
						);
						break;
					}
					case "close": {
						const source = sources.get(request.jobId);
						sources.delete(request.jobId);
						await (await source)?.dispose();
						break;
					}
				}
				post(
					{ kind: "export-audio-response", id: request.id, value },
					value ? [value.samples.buffer] : [],
				);
			} catch (error) {
				post(
					{
						kind: "export-audio-response",
						id: request.id,
						error: error instanceof Error ? error.message : String(error),
					},
					[],
				);
			}
		},
		async dispose(): Promise<void> {
			if (disposed) return;
			disposed = true;
			const owned = [...sources.values()];
			sources.clear();
			await Promise.allSettled(
				owned.map(async (source) => (await source).dispose()),
			);
		},
	};
}
