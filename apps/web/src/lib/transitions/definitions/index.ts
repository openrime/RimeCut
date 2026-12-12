import { transitionsRegistry } from "../registry";
import { fadeTransitionDefinition } from "./fade";
import { wipeLeftTransitionDefinition } from "./wipe-left";
import { directionalWipeTransitionDefinition } from "./directional-wipe";
import { circleOpenTransitionDefinition } from "./circle-open";
import { crossZoomTransitionDefinition } from "./cross-zoom";
import { advancedMosaicTransitionDefinition } from "./advanced-mosaic";
import { angularTransitionDefinition } from "./angular";
import { blockDissolveTransitionDefinition } from "./block-dissolve";
import { bookFlipTransitionDefinition } from "./book-flip";
import { bounceTransitionDefinition } from "./bounce";
import { bowTieHorizontalTransitionDefinition } from "./bow-tie-horizontal";
import { bowTieVerticalTransitionDefinition } from "./bow-tie-vertical";
import { bowTieWithParameterTransitionDefinition } from "./bow-tie-with-parameter";
import { boxTransitionDefinition } from "./box";
import { burnTransitionDefinition } from "./burn";
import { burn0TransitionDefinition } from "./burn0";
import { butterflyWaveScrawlerTransitionDefinition } from "./butterfly-wave-scrawler";
import { cannabisleafTransitionDefinition } from "./cannabisleaf";
import { chessboardTransitionDefinition } from "./chessboard";
import { circleTransitionDefinition } from "./circle";
import { circleCropTransitionDefinition } from "./circle-crop";
import { colorphaseTransitionDefinition } from "./colorphase";
import { colourDistanceTransitionDefinition } from "./colour-distance";
import { crazyParametricFunTransitionDefinition } from "./crazy-parametric-fun";
import { crosshatchTransitionDefinition } from "./crosshatch";
import { crosswarpTransitionDefinition } from "./crosswarp";
import { cubeTransitionDefinition } from "./cube";
import { defocusBlurTransitionDefinition } from "./defocus-blur";
import { directionalTransitionDefinition } from "./directional";
import { directionalEasingTransitionDefinition } from "./directional-easing";
import { directionalScaledTransitionDefinition } from "./directional-scaled";
import { directionalwarpTransitionDefinition } from "./directionalwarp";
import { dissolveTransitionDefinition } from "./dissolve";
import { doomScreenTransitionTransitionDefinition } from "./doom-screen-transition";
import { dreamyTransitionDefinition } from "./dreamy";
import { dreamyZoomTransitionDefinition } from "./dreamy-zoom";
import { edgeTransitionTransitionDefinition } from "./edge-transition";
import { fadecolorTransitionDefinition } from "./fadecolor";
import { fadegrayscaleTransitionDefinition } from "./fadegrayscale";
import { filmBurnTransitionDefinition } from "./film-burn";
import { flyeyeTransitionDefinition } from "./flyeye";
import { foldTransitionDefinition } from "./fold";
import { fragmentTransitionDefinition } from "./fragment";
import { glitchDisplaceTransitionDefinition } from "./glitch-displace";
import { glitchMemoriesTransitionDefinition } from "./glitch-memories";
import { gridFlipTransitionDefinition } from "./grid-flip";
import { heartTransitionDefinition } from "./heart";
import { hexagonalizeTransitionDefinition } from "./hexagonalize";
import { horizontalCloseTransitionDefinition } from "./horizontal-close";
import { horizontalOpenTransitionDefinition } from "./horizontal-open";
import { hsVfadeTransitionDefinition } from "./hs-vfade";
import { kaleidoscopeTransitionDefinition } from "./kaleidoscope";
import { leftRightTransitionDefinition } from "./left-right";
import { linearBlurTransitionDefinition } from "./linear-blur";
import { luminanceMeltTransitionDefinition } from "./luminance-melt";
import { morphTransitionDefinition } from "./morph";
import { mosaicTransitionTransitionDefinition } from "./mosaic-transition";
import { multiplyBlendTransitionDefinition } from "./multiply-blend";
import { overexposureTransitionDefinition } from "./overexposure";
import { parametricGlitchTransitionDefinition } from "./parametric-glitch";
import { perlinTransitionDefinition } from "./perlin";
import { pinwheelTransitionDefinition } from "./pinwheel";
import { pixelizeTransitionDefinition } from "./pixelize";
import { polarFunctionTransitionDefinition } from "./polar-function";
import { polkaDotsCurtainTransitionDefinition } from "./polka-dots-curtain";
import { puzzleRightTransitionDefinition } from "./puzzle-right";
import { radialTransitionDefinition } from "./radial";
import { randomNoisexTransitionDefinition } from "./random-noisex";
import { randomsquaresTransitionDefinition } from "./randomsquares";
import { rectangleTransitionDefinition } from "./rectangle";
import { rectangleCropTransitionDefinition } from "./rectangle-crop";
import { rippleTransitionDefinition } from "./ripple";
import { rollsTransitionDefinition } from "./rolls";
import { rotateScaleFadeTransitionDefinition } from "./rotate-scale-fade";
import { rotateScaleVanishTransitionDefinition } from "./rotate-scale-vanish";
import { rotateTransitionTransitionDefinition } from "./rotate-transition";
import { scaleInTransitionDefinition } from "./scale-in";
import { simpleFlipTransitionDefinition } from "./simple-flip";
import { simpleZoomTransitionDefinition } from "./simple-zoom";
import { simpleZoomOutTransitionDefinition } from "./simple-zoom-out";
import { slidesTransitionDefinition } from "./slides";
import { splitSlideInHorizontalTransitionDefinition } from "./split-slide-in-horizontal";
import { splitSlideInOutHorizontalTransitionDefinition } from "./split-slide-in-out-horizontal";
import { splitSlideInOutVerticalTransitionDefinition } from "./split-slide-in-out-vertical";
import { splitSlideInVerticalTransitionDefinition } from "./split-slide-in-vertical";
import { splitSlideOutHorizontalTransitionDefinition } from "./split-slide-out-horizontal";
import { splitSlideOutVerticalTransitionDefinition } from "./split-slide-out-vertical";
import { squareswireTransitionDefinition } from "./squareswire";
import { squeezeTransitionDefinition } from "./squeeze";
import { starWipeTransitionDefinition } from "./star-wipe";
import { staticFadeTransitionDefinition } from "./static-fade";
import { staticWipeTransitionDefinition } from "./static-wipe";
import { stereoViewerTransitionDefinition } from "./stereo-viewer";
import { swapTransitionDefinition } from "./swap";
import { swirlTransitionDefinition } from "./swirl";
import { tilesWaveTransitionDefinition } from "./tiles-wave";
import { topBottomTransitionDefinition } from "./top-bottom";
import { tvStaticTransitionDefinition } from "./tv-static";
import { undulatingBurnOutTransitionDefinition } from "./undulating-burn-out";
import { verticalCloseTransitionDefinition } from "./vertical-close";
import { verticalOpenTransitionDefinition } from "./vertical-open";
import { waterDropTransitionDefinition } from "./water-drop";
import { windTransitionDefinition } from "./wind";
import { windowblindsTransitionDefinition } from "./windowblinds";
import { windowsliceTransitionDefinition } from "./windowslice";
import { wipeDownTransitionDefinition } from "./wipe-down";
import { wipeRightTransitionDefinition } from "./wipe-right";
import { wipeUpTransitionDefinition } from "./wipe-up";
import { xAxisTranslationTransitionDefinition } from "./x-axis-translation";
import { zoomInCirclesTransitionDefinition } from "./zoom-in-circles";
import { zoomInOutTransitionDefinition } from "./zoom-in-out";
import { zoomLeftWipeTransitionDefinition } from "./zoom-left-wipe";
import { zoomRightWipeTransitionDefinition } from "./zoom-right-wipe";

const defaultTransitions = [
	fadeTransitionDefinition,
	wipeLeftTransitionDefinition,
	directionalWipeTransitionDefinition,
	circleOpenTransitionDefinition,
	crossZoomTransitionDefinition,
	advancedMosaicTransitionDefinition,
	angularTransitionDefinition,
	blockDissolveTransitionDefinition,
	bookFlipTransitionDefinition,
	bounceTransitionDefinition,
	bowTieHorizontalTransitionDefinition,
	bowTieVerticalTransitionDefinition,
	bowTieWithParameterTransitionDefinition,
	boxTransitionDefinition,
	burnTransitionDefinition,
	burn0TransitionDefinition,
	butterflyWaveScrawlerTransitionDefinition,
	cannabisleafTransitionDefinition,
	chessboardTransitionDefinition,
	circleTransitionDefinition,
	circleCropTransitionDefinition,
	colorphaseTransitionDefinition,
	colourDistanceTransitionDefinition,
	crazyParametricFunTransitionDefinition,
	crosshatchTransitionDefinition,
	crosswarpTransitionDefinition,
	cubeTransitionDefinition,
	defocusBlurTransitionDefinition,
	directionalTransitionDefinition,
	directionalEasingTransitionDefinition,
	directionalScaledTransitionDefinition,
	directionalwarpTransitionDefinition,
	dissolveTransitionDefinition,
	doomScreenTransitionTransitionDefinition,
	dreamyTransitionDefinition,
	dreamyZoomTransitionDefinition,
	edgeTransitionTransitionDefinition,
	fadecolorTransitionDefinition,
	fadegrayscaleTransitionDefinition,
	filmBurnTransitionDefinition,
	flyeyeTransitionDefinition,
	foldTransitionDefinition,
	fragmentTransitionDefinition,
	glitchDisplaceTransitionDefinition,
	glitchMemoriesTransitionDefinition,
	gridFlipTransitionDefinition,
	heartTransitionDefinition,
	hexagonalizeTransitionDefinition,
	horizontalCloseTransitionDefinition,
	horizontalOpenTransitionDefinition,
	hsVfadeTransitionDefinition,
	kaleidoscopeTransitionDefinition,
	leftRightTransitionDefinition,
	linearBlurTransitionDefinition,
	luminanceMeltTransitionDefinition,
	morphTransitionDefinition,
	mosaicTransitionTransitionDefinition,
	multiplyBlendTransitionDefinition,
	overexposureTransitionDefinition,
	parametricGlitchTransitionDefinition,
	perlinTransitionDefinition,
	pinwheelTransitionDefinition,
	pixelizeTransitionDefinition,
	polarFunctionTransitionDefinition,
	polkaDotsCurtainTransitionDefinition,
	puzzleRightTransitionDefinition,
	radialTransitionDefinition,
	randomNoisexTransitionDefinition,
	randomsquaresTransitionDefinition,
	rectangleTransitionDefinition,
	rectangleCropTransitionDefinition,
	rippleTransitionDefinition,
	rollsTransitionDefinition,
	rotateScaleFadeTransitionDefinition,
	rotateScaleVanishTransitionDefinition,
	rotateTransitionTransitionDefinition,
	scaleInTransitionDefinition,
	simpleFlipTransitionDefinition,
	simpleZoomTransitionDefinition,
	simpleZoomOutTransitionDefinition,
	slidesTransitionDefinition,
	splitSlideInHorizontalTransitionDefinition,
	splitSlideInOutHorizontalTransitionDefinition,
	splitSlideInOutVerticalTransitionDefinition,
	splitSlideInVerticalTransitionDefinition,
	splitSlideOutHorizontalTransitionDefinition,
	splitSlideOutVerticalTransitionDefinition,
	squareswireTransitionDefinition,
	squeezeTransitionDefinition,
	starWipeTransitionDefinition,
	staticFadeTransitionDefinition,
	staticWipeTransitionDefinition,
	stereoViewerTransitionDefinition,
	swapTransitionDefinition,
	swirlTransitionDefinition,
	tilesWaveTransitionDefinition,
	topBottomTransitionDefinition,
	tvStaticTransitionDefinition,
	undulatingBurnOutTransitionDefinition,
	verticalCloseTransitionDefinition,
	verticalOpenTransitionDefinition,
	waterDropTransitionDefinition,
	windTransitionDefinition,
	windowblindsTransitionDefinition,
	windowsliceTransitionDefinition,
	wipeDownTransitionDefinition,
	wipeRightTransitionDefinition,
	wipeUpTransitionDefinition,
	xAxisTranslationTransitionDefinition,
	zoomInCirclesTransitionDefinition,
	zoomInOutTransitionDefinition,
	zoomLeftWipeTransitionDefinition,
	zoomRightWipeTransitionDefinition,
];

export function registerDefaultTransitions(): void {
	for (const definition of defaultTransitions) {
		if (transitionsRegistry.has(definition.type)) {
			continue;
		}
		transitionsRegistry.register(definition.type, definition);
	}
}
