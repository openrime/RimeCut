import type { AgentSkill } from "rimeagent";

export const packagingDesignSkill: AgentSkill = {
	id: "packaging-design",
	name: "Packaging Design",
	description:
		"Design rules and best practices for creating video intros, outros, lower thirds, title cards, and motion graphics",
	toolRefs: [
		"add_graphic",
		"add_mask",
		"search_templates",
		"apply_template",
		"modify_template_params",
		"save_as_template",
		"list_replaceable_media",
		"replace_template_media",
	],
	promptLayers: [
		{
			id: "skill-packaging-design-rules",
			priority: 40,
			content: `## Packaging Design Rules

### Element Layering (bottom → top)
1. Background (solid color / gradient / animated shapes)
2. Decoration (lines, shapes, particles)
3. Content (text, logos, images)
4. Effects (glow, shadow, blur overlays)

### Animation Timing Guidelines
| Phase     | Duration  | Easing          |
|-----------|-----------|-----------------|
| Entrance  | 0.3–0.5s  | ease-out / pop  |
| Hold      | 2–4s      | —               |
| Exit      | 0.2–0.3s  | ease-in         |
| Stagger   | +0.1–0.2s | per element     |

### Easing Recommendations
- **Entrance**: ease-out [0,0,0.2,1] or pop [0.175,0.885,0.32,1.275]
- **Exit**: ease-in [0.8,0,1,1]
- **Continuous motion**: smooth [0.25,0.1,0.25,1]
- **Overshoot/bounce**: spring-gentle [0.34,1.56,0.64,1]
- **Elastic**: spring-bouncy [0.68,-0.55,0.27,1.55]

### Common Patterns by Category

**Intro (5–8s)**
- Logo/title entrance with scale-up or slide-in
- Background animation starts at t=0
- Main text appears at 0.5–1s
- Subtitle/tagline at 1–1.5s

**Outro (5–8s)**
- Subscribe CTA / social links / credits
- Elements enter from sides or fade in
- Call-to-action holds 3–4s for readability

**Lower Third (4–6s)**
- Thin bar or accent line animates in first (0.2s)
- Name text slides in (0.3s delay)
- Title/role text slides in (0.5s delay)
- Exit: reverse order or uniform fade

**Title Card (3–5s)**
- Full-screen, bold typography
- Scale from 1.1→1.0 for subtle zoom effect
- Fade out after hold period

### Typography Rules
- Max 2 font weights per design
- Contrast ratio ≥ 4.5:1 for readability
- Line height 1.2–1.5 for body, 1.0–1.2 for headings
- Letter spacing +2–5% for ALL CAPS text

### Color Palette Strategy
- Primary: brand/accent color
- Secondary: lighter/darker variant (±20% lightness)
- Neutral: near-black or near-white for text
- Background: high contrast with text layer

### Graphic Shapes
Available: rectangle, ellipse, polygon, star, gradient-rectangle
- Use gradient-rectangle for modern backgrounds
- Ellipse for spotlight/vignette masks
- Rectangle + low opacity for text backing plates

### Masks for Creative Effects
Available: rectangle, ellipse, heart, diamond, star, cinematic-bars, split, text
- cinematic-bars: letterbox effect for cinematic feel
- split: reveal transitions
- text: text-shaped cutouts

### Effects on Elements
Use add_element_effect for per-element effects (blur, glow, color shift).
Use add_effect for full-frame standalone effects on the effect track.

### batch_keyframes for Efficiency
Always use batch_keyframes instead of multiple upsert_keyframe calls.
Group all keyframes for a motion sequence in a single batch call.`,
		},
	],
};
