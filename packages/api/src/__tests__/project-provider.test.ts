import { describe, expect, test } from "bun:test";
import {
	parseProjectProviderState,
	updateProviderLock,
	type ProjectProviderState,
} from "../project-provider";

const EMPTY_STATE: ProjectProviderState = {
	projectSchemaVersion: 2,
	providers: {},
	providerConfig: {},
};

describe("project provider state", () => {
	test("stores structured capability locks without changing unrelated locks", () => {
		const next = updateProviderLock(EMPTY_STATE, "compute.gyro.fusion/v1", {
			providerId: "org.rimecut.gyro",
			capabilityVersion: "v1",
		});
		expect(next.providers).toEqual({
			"compute.gyro.fusion/v1": {
				providerId: "org.rimecut.gyro",
				capabilityVersion: "v1",
			},
		});
	});

	test("canonicalizes a legacy lock without mutating the supplied selection", () => {
		const selection = {
			providerId: "com.rimecut.tracking-yolov8n",
			capabilityVersion: "v1" as const,
		};
		const result = updateProviderLock(
			EMPTY_STATE,
			"compute.tracking.track/v1",
			selection,
		);
		expect(result.providers["compute.tracking.track/v1"]?.providerId).toBe(
			"org.rimecut.tracking-yolov8n",
		);
		expect(selection.providerId).toBe("com.rimecut.tracking-yolov8n");
	});

	test("rejects non-data provider configuration", () => {
		expect(
			parseProjectProviderState({
				projectSchemaVersion: 2,
				providers: {},
				providerConfig: {
					"org.example.provider": {
						schemaVersion: 1,
						data: { callback: () => undefined },
					},
				},
			}),
		).toBeNull();
	});
});
