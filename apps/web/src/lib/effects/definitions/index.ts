import { effectsRegistry } from "../registry";
import { asciiArtEffectDefinition } from "./ascii-art";
import { bilateralDenoiseEffectDefinition } from "./bilateral-denoise";
import { blurEffectDefinition } from "./blur";
import { badTvEffectDefinition } from "./bad-tv";
import { bleachBypassEffectDefinition } from "./bleach-bypass";
import { brightnessEffectDefinition } from "./brightness";
import { bulgeEffectDefinition } from "./bulge";
import { bumpDistortionEffectDefinition } from "./bump-distortion";
import { channelSlideEffectDefinition } from "./channel-slide";
import { chromaticAberrationEffectDefinition } from "./chromatic-aberration";
import { cmykHalftoneEffectDefinition } from "./cmyk-halftone";
import { colorAdjustEffectDefinition } from "./color-adjust";
import { colorControlsEffectDefinition } from "./color-controls";
import { colorInvertEffectDefinition } from "./color-invert";
import { colorMonochromeEffectDefinition } from "./color-monochrome";
import { colorPosterizeEffectDefinition } from "./color-posterize";
import { convergenceEffectDefinition } from "./convergence";
import { crosshatchEffectDefinition } from "./crosshatch";
import { crtMaskEffectDefinition } from "./crt-mask";
import { dataGlitchEffectDefinition } from "./data-glitch";
import { directionalBlurEffectDefinition } from "./directional-blur";
import { ditherBayerEffectDefinition } from "./dither-bayer";
import { dotScreenEffectDefinition } from "./dot-screen";
import { doubleVisionEffectDefinition } from "./double-vision";
import { embossEffectDefinition } from "./emboss";
import { exposureAdjustEffectDefinition } from "./exposure-adjust";
import { falseColorEffectDefinition } from "./false-color";
import { fibonacciBokehEffectDefinition } from "./fibonacci-bokeh";
import { filmGrainEffectDefinition } from "./film-grain";
import { frostedGlassEffectDefinition } from "./frosted-glass";
import { gammaCorrectionEffectDefinition } from "./gamma-correction";
import { glitchAnalogEffectDefinition } from "./glitch-analog";
import { halftoneEffectDefinition } from "./halftone";
import { hatchBlurEffectDefinition } from "./hatch-blur";
import { hueSaturationEffectDefinition } from "./hue-saturation";
import { kaleidoscopeEffectDefinition } from "./kaleidoscope";
import { kuwaharaEffectDefinition } from "./kuwahara";
import { levelsEffectDefinition } from "./levels";
import { lineScreenEffectDefinition } from "./line-screen";
import { lutEffectDefinition } from "./lut";
import { mirrorEffectDefinition } from "./mirror";
import { pinchEffectDefinition } from "./pinch";
import { pixellateEffectDefinition } from "./pixellate";
import { posterizeEffectDefinition } from "./posterize";
import { rgbHalftoneEffectDefinition } from "./rgb-halftone";
import { rgbShiftEffectDefinition } from "./rgb-shift";
import { ripplesEffectDefinition } from "./ripples";
import { sepiaEffectDefinition } from "./sepia";
import { sharpenEffectDefinition } from "./sharpen";
import { shockwaveEffectDefinition } from "./shockwave";
import { smartDenoiseEffectDefinition } from "./smart-denoise";
import { solarizeEffectDefinition } from "./solarize";
import { technicolorEffectDefinition } from "./technicolor";
import { toonEffectDefinition } from "./toon";
import { tonemapAcesEffectDefinition } from "./tonemap-aces";
import { tonemapReinhardEffectDefinition } from "./tonemap-reinhard";
import { twirlEffectDefinition } from "./twirl";
import { unsharpMaskEffectDefinition } from "./unsharp-mask";
import { vhsGlitchEffectDefinition } from "./vhs-glitch";
import { vibranceEffectDefinition } from "./vibrance";
import { vignetteEffectDefinition } from "./vignette";
import { zoomBlurEffectDefinition } from "./zoom-blur";

const defaultEffects = [
	asciiArtEffectDefinition,
	bilateralDenoiseEffectDefinition,
	blurEffectDefinition,
	badTvEffectDefinition,
	bleachBypassEffectDefinition,
	brightnessEffectDefinition,
	bulgeEffectDefinition,
	bumpDistortionEffectDefinition,
	channelSlideEffectDefinition,
	chromaticAberrationEffectDefinition,
	cmykHalftoneEffectDefinition,
	colorAdjustEffectDefinition,
	colorControlsEffectDefinition,
	colorInvertEffectDefinition,
	colorMonochromeEffectDefinition,
	colorPosterizeEffectDefinition,
	convergenceEffectDefinition,
	crosshatchEffectDefinition,
	crtMaskEffectDefinition,
	dataGlitchEffectDefinition,
	directionalBlurEffectDefinition,
	ditherBayerEffectDefinition,
	dotScreenEffectDefinition,
	doubleVisionEffectDefinition,
	embossEffectDefinition,
	exposureAdjustEffectDefinition,
	falseColorEffectDefinition,
	fibonacciBokehEffectDefinition,
	filmGrainEffectDefinition,
	frostedGlassEffectDefinition,
	gammaCorrectionEffectDefinition,
	glitchAnalogEffectDefinition,
	halftoneEffectDefinition,
	hatchBlurEffectDefinition,
	hueSaturationEffectDefinition,
	kaleidoscopeEffectDefinition,
	kuwaharaEffectDefinition,
	levelsEffectDefinition,
	lineScreenEffectDefinition,
	lutEffectDefinition,
	mirrorEffectDefinition,
	pinchEffectDefinition,
	pixellateEffectDefinition,
	posterizeEffectDefinition,
	rgbHalftoneEffectDefinition,
	rgbShiftEffectDefinition,
	ripplesEffectDefinition,
	sepiaEffectDefinition,
	sharpenEffectDefinition,
	shockwaveEffectDefinition,
	smartDenoiseEffectDefinition,
	solarizeEffectDefinition,
	technicolorEffectDefinition,
	toonEffectDefinition,
	tonemapAcesEffectDefinition,
	tonemapReinhardEffectDefinition,
	twirlEffectDefinition,
	unsharpMaskEffectDefinition,
	vhsGlitchEffectDefinition,
	vibranceEffectDefinition,
	vignetteEffectDefinition,
	zoomBlurEffectDefinition,
];

export function registerDefaultEffects(): void {
	for (const definition of defaultEffects) {
		if (effectsRegistry.has(definition.type)) {
			continue;
		}
		effectsRegistry.register(definition.type, definition);
	}
}
