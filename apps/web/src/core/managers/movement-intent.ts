import type { TimelineMovementAction } from "@rimecut/api/headless";

/** UI target qualification plus the portable native movement authoring intent. */
export type MovementIntent = {
	trackId: string;
	elementId: string;
} & TimelineMovementAction;
