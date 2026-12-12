import type { AgentSkill } from "rimeagent";

export const exportDeliverySkill: AgentSkill = {
	id: "export-delivery",
	name: "Export & Delivery",
	description:
		"Knowledge for export settings, codec selection, and platform-specific delivery optimization",
	promptLayers: [
		{
			id: "skill-export-delivery",
			priority: 35,
			content: `## Export & Delivery Skill
- Codec (H.264, ProRes) compresses video; Container (.mp4, .mov) is the file wrapper
- Platform specs: YouTube 4K → H.264/H.265 45-60Mbps | YouTube HD → 8-12Mbps | TikTok/Reels → 9:16 10-15Mbps
- Always export at higher bitrate than platform minimum — platforms re-compress
- Audio: AAC 48kHz stereo, target -14 LUFS for YouTube, -23 LUFS for TV (EBU R128)
- True Peak must not exceed -1.0 dB
- VBR (Variable Bitrate) preferred over CBR for most deliveries
- File Size (MB) = [Bitrate (Mbps) x Duration (sec)] / 8
- Mezzanine/Archive: ProRes 422 HQ (10-bit) or ProRes 4444 (12-bit with alpha)
- Frame rate: match source material (24fps cinematic, 30fps TV/vlog, 60fps gaming/sports)
- HDR: Rec.2020 color space, ST.2084 (PQ) transfer, include MaxCLL/MaxFALL metadata
- Gold Master: clean ProRes 4444 without overlaid titles or graphics for archival`,
		},
	],
};
