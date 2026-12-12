import type { AgentSkill } from "rimeagent";

export const keyframeAnimationSkill: AgentSkill = {
	id: "keyframe-animation",
	name: "Keyframe Animation",
	description:
		"Knowledge for creating keyframe animations on element properties",
	toolRefs: [
		"list_animatable_properties",
		"get_keyframes",
		"upsert_keyframe",
		"remove_keyframe",
		"batch_keyframes",
		"move_keyframe",
		"update_keyframe_curve",
	],
	promptLayers: [
		{
			id: "skill-keyframe-animation",
			priority: 35,
			content: `## Keyframe Animation Skill
- Keyframe time is LOCAL to element (0 = element start), NOT timeline time
- Discover supported paths, target IDs, native units and components with list_animatable_properties; never guess mask/effect IDs or plugin parameters
- Position uses canvas-center pixel offsets (center0): X=0/Y=0 is centered, not normalized 0-1. Scale 1 = 100%
- Color values use CSS strings; curve values are linear RGBA components
- Query get_keyframes for actual IDs, local-second times, interpolation and component curves. Writes return persisted IDs; use those IDs for move_keyframe and remove_keyframe
- update_keyframe_curve requires an actual scalar component key/ID. Handle dt is signed LOCAL seconds (left <= 0, right >= 0); dv uses native scalar units, null clears a handle. Ordinary non-null handles require an adjacent key on that side
- Ordinary move_keyframe rejects occupied destination times; remove the destination key explicitly or choose another time
- retime.speed is supported only for video/audio. Speed commands preserve the existing source-domain contract, can change duration/projected local times, and translate local-second curve handles through the retime mapping. Re-read after edits
- In batch_keyframes, retime.speed must be the only valid write for that element. Multiple speed keys or speed mixed with other keys reject all writes for that element; other elements remain independent. Write speed separately, re-query the new duration, then batch remaining keys
- Need at least 2 keyframes to create animation
- Interpolation: linear (default), hold, bezier
- Keyframe time must be between 0 and element duration`,
		},
	],
};
