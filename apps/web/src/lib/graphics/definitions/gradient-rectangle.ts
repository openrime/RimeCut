import type { ParamDefinition } from "@/lib/params";
import { applyAlignedStroke } from "../stroke";
import { STROKE_ALIGN_PARAM, type GraphicStrokeAlign } from "./shared";
import type { GraphicDefinition } from "../types";

interface GradientRectangleParams {
	colorStart: string;
	colorEnd: string;
	angle: number;
	gradientType: string;
	stroke: string;
	strokeWidth: number;
	strokeAlign: GraphicStrokeAlign;
	cornerRadius: number;
}

const GRADIENT_RECTANGLE_PARAMS: ParamDefinition<
	keyof GradientRectangleParams & string
>[] = [
	{
		key: "colorStart",
		label: "Start color",
		type: "color",
		default: "#FF6B6B",
	},
	{
		key: "colorEnd",
		label: "End color",
		type: "color",
		default: "#4ECDC4",
	},
	{
		key: "angle",
		label: "Angle",
		type: "number",
		default: 45,
		min: 0,
		max: 360,
		step: 1,
	},
	{
		key: "gradientType",
		label: "Type",
		type: "select",
		default: "linear",
		options: [
			{ value: "linear", label: "Linear" },
			{ value: "radial", label: "Radial" },
		],
	},
	{
		key: "stroke",
		label: "Color",
		type: "color",
		default: "#000000",
		group: "stroke",
	},
	{
		key: "strokeWidth",
		label: "Width",
		type: "number",
		default: 0,
		min: 0,
		max: 64,
		step: 1,
		shortLabel: "W",
		group: "stroke",
	},
	STROKE_ALIGN_PARAM,
	{
		key: "cornerRadius",
		label: "Corner radius",
		type: "number",
		default: 0,
		min: 0,
		max: 50,
		step: 1,
		shortLabel: "R",
	},
];

function createLinearGradient(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	width: number,
	height: number,
	angleDeg: number,
	colorStart: string,
	colorEnd: string,
): CanvasGradient {
	const angleRad = (angleDeg * Math.PI) / 180;
	const cx = width / 2;
	const cy = height / 2;
	const diagLen = Math.sqrt(width * width + height * height) / 2;
	const dx = Math.cos(angleRad) * diagLen;
	const dy = Math.sin(angleRad) * diagLen;
	const gradient = ctx.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
	gradient.addColorStop(0, colorStart);
	gradient.addColorStop(1, colorEnd);
	return gradient;
}

function createRadialGradient(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	width: number,
	height: number,
	colorStart: string,
	colorEnd: string,
): CanvasGradient {
	const cx = width / 2;
	const cy = height / 2;
	const radius = Math.sqrt(width * width + height * height) / 2;
	const gradient = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
	gradient.addColorStop(0, colorStart);
	gradient.addColorStop(1, colorEnd);
	return gradient;
}

export const gradientRectangleGraphicDefinition: GraphicDefinition = {
	id: "gradient-rectangle",
	name: "Gradient Rectangle",
	keywords: ["gradient", "rectangle", "background", "color"],
	params: GRADIENT_RECTANGLE_PARAMS,
	render({ ctx, params, width, height }) {
		const colorStart = String(params.colorStart ?? "#FF6B6B");
		const colorEnd = String(params.colorEnd ?? "#4ECDC4");
		const angle = Number(params.angle ?? 45);
		const gradientType = String(params.gradientType ?? "linear");
		const stroke = String(params.stroke ?? "#000000");
		const strokeWidth = Math.max(0, Number(params.strokeWidth ?? 0));
		const strokeAlign = (params.strokeAlign ?? "center") as GraphicStrokeAlign;
		const inset = strokeAlign === "center" ? strokeWidth / 2 : 0;
		const drawWidth = Math.max(1, width - inset * 2);
		const drawHeight = Math.max(1, height - inset * 2);
		const radiusPercent = Math.max(0, Number(params.cornerRadius ?? 0));
		const radius =
			((Math.min(drawWidth, drawHeight) / 2) * Math.min(radiusPercent, 50)) /
			50;

		ctx.clearRect(0, 0, width, height);
		const path = new Path2D();
		path.roundRect(inset, inset, drawWidth, drawHeight, radius);

		const gradient =
			gradientType === "radial"
				? createRadialGradient(ctx, width, height, colorStart, colorEnd)
				: createLinearGradient(ctx, width, height, angle, colorStart, colorEnd);

		ctx.fillStyle = gradient;
		ctx.fill(path);

		if (strokeWidth > 0) {
			applyAlignedStroke({
				ctx,
				path,
				strokeWidth,
				strokeAlign,
				strokeColor: stroke,
			});
		}
	},
};
