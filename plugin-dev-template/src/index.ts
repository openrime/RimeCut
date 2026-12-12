import type { AnyInjectionHandler, RimeCutFeatureModule } from "@rimecut/api";

const exampleFeature: RimeCutFeatureModule = {
	id: "example",
	name: "Example Media Format",

	getHandlers(): readonly AnyInjectionHandler[] {
		return [
			{
				featureId: "example",
				point: "media.formatRegister",
				handle: () => ({
					extensions: [".example"],
					mimeTypes: ["video/mp4"],
					mediaType: "video",
					container: "mp4",
				}),
			},
			{
				featureId: "example",
				point: "media.typeDetect",
				handle: ({ fileName }) =>
					fileName.toLowerCase().endsWith(".example")
						? { mediaType: "video" }
						: undefined,
			},
		];
	},
};

export default exampleFeature;
