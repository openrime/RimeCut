import type {
	DecodeStrategy,
	MediaPipelineService,
	MediaProbeContext,
	MediaSource,
} from "@rimecut/api";
import { injectionDispatcher, type InjectionDispatcher } from "./dispatcher";

export class DispatchingMediaPipeline implements MediaPipelineService {
	constructor(
		readonly platform: "web" | "native",
		private readonly dispatcher: InjectionDispatcher,
	) {}

	async probe(ctx: MediaProbeContext): Promise<Record<string, unknown>> {
		const contributions = await this.dispatcher.dispatchAsync(
			"media.probe",
			ctx,
		);
		return Object.assign({}, ...contributions);
	}

	async open(args: {
		readonly mediaId: string;
		readonly source: MediaSource;
		readonly metadata: Readonly<Record<string, unknown>>;
		readonly videoTrackCount?: number;
	}): Promise<readonly DecodeStrategy[]> {
		const strategies = await this.dispatcher.dispatchAsync(
			"media.decodeOpen",
			args,
		);
		return strategies.filter(
			(strategy): strategy is DecodeStrategy => strategy != null,
		);
	}
}

export const webMediaPipeline = new DispatchingMediaPipeline(
	"web",
	injectionDispatcher,
);
