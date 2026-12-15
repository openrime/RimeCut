let channel;
let channelWorker;
const width = 1824;
const eyeHeight = 128;
const gap = 8;
const plane = width * eyeHeight;

const panel = document.createElement("section");
panel.dataset.testid = "issue78-live-lines-panel";
panel.setAttribute("aria-label", "同帧直线对照");
panel.style.cssText =
	"position:fixed;top:96px;right:14px;z-index:10000;width:min(1320px,calc(100vw - 28px));min-width:320px;max-width:calc(100vw - 16px);resize:horizontal;overflow:hidden;border:1px solid #596371;border-radius:8px;background:#131a24;color:#f3f6fb;box-shadow:0 6px 24px #0008;font:12px system-ui";
panel.hidden = true;

const head = document.createElement("header");
head.style.cssText =
	"display:flex;gap:8px;align-items:center;min-height:31px;padding:0 8px 0 10px;background:#222d3a;cursor:move;touch-action:none";
const title = document.createElement("strong");
title.textContent = "同帧直线对照";
const status = document.createElement("span");
status.textContent = "等待播放帧";
status.style.cssText =
	"margin-left:auto;font-variant-numeric:tabular-nums;color:#d4dce8";
const closeButton = document.createElement("button");
closeButton.type = "button";
closeButton.textContent = "×";
closeButton.setAttribute("aria-label", "关闭直线调试");
closeButton.style.cssText =
	"border:0;background:none;color:inherit;cursor:pointer;font-size:19px;line-height:22px";
head.append(title, status, closeButton);

const grid = document.createElement("div");
grid.style.cssText =
	"display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,440px),1fr));gap:1px;background:#323f4d";

function createView(label) {
	const region = document.createElement("section");
	region.style.cssText = "min-width:0;background:#131a24";
	const heading = document.createElement("header");
	heading.style.cssText =
		"padding:7px 9px;display:flex;justify-content:space-between;gap:6px";
	const name = document.createElement("strong");
	name.textContent = label;
	const counts = document.createElement("span");
	counts.style.color = "#b9c6d4";
	heading.append(name, counts);
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = 2 * eyeHeight + gap;
	canvas.style.cssText =
		"display:block;width:100%;height:auto;background:#10151b";
	const context = canvas.getContext("2d", { alpha: false });
	region.append(heading, canvas);
	grid.append(region);
	return { canvas, context, counts };
}

const legacyView = createView("原 LSD + LBD · NCC 0.90");
const gpuView = createView("M-LSD + LBD · NCC 0.60");
const topImage = legacyView.context.createImageData(width, eyeHeight);
const bottomImage = legacyView.context.createImageData(width, eyeHeight);
const footer = document.createElement("footer");
footer.style.cssText =
	"display:flex;justify-content:space-between;padding:5px 10px;color:#d4dce8";
footer.innerHTML =
	'<span>上：前眼　下：后眼</span><span><b style="color:#43d5f3">合并线段</b>　<b style="color:#ff9b3d">LBD 保留</b>　<b style="color:#fff291">控制点</b></span>';
panel.append(head, grid, footer);
document.body.append(panel);

let token;
let ready = false;
let analyzing = false;
let stalled = false;
let queued;
let lastIndex = -1;
let listening;
let seekCleanup;
let request;
let gpuWorker;
let gpuJob;
let nextJob = 0;
const announce = () =>
	window.dispatchEvent(new Event("rimecut:line-comparison-debug-change"));
const placePanel = () =>
	(document.fullscreenElement ?? document.body).append(panel);

function stopGpuWorker() {
	gpuWorker?.terminate();
	gpuWorker = undefined;
	gpuJob?.finish(new Error("Comparison closed"));
}

async function analyzeGpu(gray) {
	gpuWorker ??= new Worker("/__issue78_line_gpu/worker.mjs", {
		type: "module",
		name: "Issue 78 M-LSD line comparison",
	});
	const id = ++nextJob;
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(
			() => finish(new Error("M-LSD 响应超时")),
			20000,
		);
		function finish(error, result) {
			clearTimeout(timeout);
			gpuJob = undefined;
			if (error) {
				gpuWorker?.terminate();
				gpuWorker = undefined;
				reject(error);
			} else resolve(result);
		}
		gpuJob = { finish };
		gpuWorker.onmessage = ({ data }) => {
			if (data.id === id)
				finish(data.error ? new Error(data.error) : null, data.result);
		};
		gpuWorker.onerror = (event) =>
			finish(new Error(event.message || "M-LSD Worker 启动失败"));
		try {
			gpuWorker.postMessage({ kind: "live-line-frame", id, gray });
		} catch (error) {
			finish(error);
		}
	});
}

function restart() {
	if (token) channel?.postMessage({ kind: "unsubscribe", token });
	token = crypto.randomUUID();
	ready = false;
	stalled = false;
	queued = undefined;
	request?.abort();
	lastIndex = -1;
	panel.dataset.frameCount = "0";
	delete panel.dataset.ptsUs;
	delete panel.dataset.rearPtsUs;
	delete panel.dataset.sourceBackend;
	delete panel.dataset.legacyPairs;
	delete panel.dataset.gpuPairs;
	status.textContent = "等待当前帧";
	for (const view of [legacyView, gpuView]) {
		view.context.clearRect(0, 0, view.canvas.width, view.canvas.height);
		view.counts.textContent = "";
	}
	channel?.postMessage({ kind: "subscribe", token });
}

function connect() {
	const worker = globalThis.issue78LinePreviewWorker;
	if (!token || !worker || channelWorker === worker) return;
	if (channel) channel.postMessage({ kind: "unsubscribe", token });
	channel?.close();
	const ports = new MessageChannel();
	channel = ports.port1;
	channelWorker = worker;
	channel.onmessage = receive;
	worker.postMessage({ kind: "issue78-line-debug-port" }, [ports.port2]);
	channel.postMessage({ kind: "subscribe", token });
}
window.addEventListener("issue78-line-worker", connect);

function open() {
	const projectPath = location.pathname;
	if (!panel.hidden || !projectPath.includes("/editor/")) return;
	placePanel();
	panel.hidden = false;
	document.addEventListener("fullscreenchange", placePanel);
	restart();
	connect();
	seekCleanup = window.__rimecutEditor?.playback.onSeek(restart);
	window.__rimecutEditor?.renderer.invalidate();
	listening = setInterval(() => {
		if (location.pathname !== projectPath) close();
		else if (token && !ready && !channel) connect();
	}, 600);
	announce();
}

function close() {
	if (panel.hidden) return;
	panel.hidden = true;
	document.removeEventListener("fullscreenchange", placePanel);
	clearInterval(listening);
	seekCleanup?.();
	seekCleanup = undefined;
	if (token) channel?.postMessage({ kind: "unsubscribe", token });
	token = undefined;
	queued = undefined;
	request?.abort();
	stopGpuWorker();
	announce();
}

closeButton.addEventListener("click", close);
const debug = {
	isEnabled: () => !panel.hidden,
	setEnabled: (enabled) => (enabled ? open() : close()),
};
globalThis.rimecutLineComparisonDebug = debug;
announce();

let drag;
head.addEventListener("pointerdown", (event) => {
	if (event.button !== 0 || event.target === closeButton) return;
	const box = panel.getBoundingClientRect();
	drag = {
		id: event.pointerId,
		x: event.clientX - box.left,
		y: event.clientY - box.top,
	};
	head.setPointerCapture(event.pointerId);
});
head.addEventListener("pointermove", (event) => {
	if (drag?.id !== event.pointerId) return;
	panel.style.right = "auto";
	panel.style.left = `${Math.max(0, Math.min(innerWidth - panel.offsetWidth, event.clientX - drag.x))}px`;
	panel.style.top = `${Math.max(0, Math.min(innerHeight - panel.offsetHeight, event.clientY - drag.y))}px`;
});
head.addEventListener("lostpointercapture", () => {
	drag = undefined;
});

function drawGray(gray, offset, target) {
	const pixels = new Uint32Array(target.data.buffer);
	for (let i = 0; i < plane; i++)
		pixels[i] = 0xff000000 | (gray[offset + i] * 0x010101);
}

function drawLines(ctx, lines, y, color, thickness) {
	ctx.beginPath();
	for (const line of lines) {
		ctx.moveTo(line.x1, line.y1 + y);
		ctx.lineTo(line.x2, line.y2 + y);
	}
	ctx.lineWidth = thickness;
	ctx.strokeStyle = color;
	ctx.stroke();
}

function drawView({ canvas, context: ctx, counts }, result) {
	const rearY = eyeHeight + gap;
	const size = Math.max(1.3, width / (canvas.clientWidth || 960));
	ctx.clearRect(0, 0, width, canvas.height);
	ctx.putImageData(topImage, 0, 0);
	ctx.putImageData(bottomImage, 0, rearY);
	for (const [eye, y] of [
		[0, 0],
		[1, rearY],
	]) {
		ctx.save();
		ctx.beginPath();
		ctx.rect(0, y, width, eyeHeight);
		ctx.clip();
		drawLines(ctx, result.merged[eye], y, "#43d5f3", size);
		drawLines(
			ctx,
			result.pairs.map((pair) => result.merged[eye][pair[eye]]),
			y,
			"#ff9b3d",
			size * 1.7,
		);
		ctx.beginPath();
		for (const point of result.points) {
			const x = point[eye * 2];
			const py = point[eye * 2 + 1] + y;
			const radius = size * 2;
			ctx.moveTo(x + radius, py);
			ctx.arc(x, py, radius, 0, 2 * Math.PI);
		}
		ctx.lineWidth = size;
		ctx.strokeStyle = "#fff291";
		ctx.stroke();
		ctx.restore();
	}
	counts.textContent = `${result.pairs.length} 对线 · ${result.points.length} 点`;
}

function draw(frame, legacy, gpu) {
	drawGray(frame.gray, 0, topImage);
	drawGray(frame.gray, plane, bottomImage);
	drawView(legacyView, legacy);
	drawView(gpuView, gpu);
	const pts = [frame.frontPtsUs, frame.rearPtsUs].map((time) =>
		(time / 1e6).toFixed(6),
	);
	status.textContent = `双眼 PTS ${pts[0] === pts[1] ? pts[0] : pts.join(" / ")} s`;
	panel.dataset.frameCount = String(Number(panel.dataset.frameCount) + 1);
	panel.dataset.ptsUs = String(frame.frontPtsUs);
	panel.dataset.rearPtsUs = String(frame.rearPtsUs);
	panel.dataset.sourceBackend = frame.backend;
	panel.dataset.legacyPairs = String(legacy.pairs.length);
	panel.dataset.gpuPairs = String(gpu.pairs.length);
}

async function analyzeLegacy(gray, signal) {
	const reply = await fetch("/__issue78_live_lines", {
		method: "POST",
		body: gray,
		signal,
	});
	const result = await reply.json();
	if (!reply.ok || result.error)
		throw new Error(result.error ?? reply.statusText);
	return result;
}

async function analyze(frame) {
	analyzing = true;
	request = new AbortController();
	if (lastIndex < 0) status.textContent = "等待同帧检测和匹配";
	try {
		const [legacy, gpu] = await Promise.allSettled([
			analyzeLegacy(frame.gray, request.signal),
			analyzeGpu(frame.gray),
		]);
		if (frame.token !== token || frame.index <= lastIndex) return;
		if (legacy.status === "rejected") throw legacy.reason;
		if (gpu.status === "rejected") throw gpu.reason;
		lastIndex = frame.index;
		draw(frame, legacy.value, gpu.value);
	} catch (error) {
		if (frame.token === token && frame.index > lastIndex) {
			stalled = true;
			status.textContent = `诊断失败 · ${error.message}`;
		}
	} finally {
		analyzing = false;
		request = undefined;
		if (queued) {
			const next = queued;
			queued = undefined;
			if (next.token === token && !stalled) void analyze(next);
		}
	}
}

function receive({ data }) {
	if (!token || data.token !== token) return;
	if (data.kind === "ready") ready = true;
	if (data.kind === "gray") {
		if (stalled) return;
		if (!analyzing) void analyze(data);
		else queued = data;
	}
	if (data.kind === "capture-error") status.textContent = "等待可用分析灰度";
}

if (import.meta.hot)
	import.meta.hot.dispose(() => {
		close();
		channel?.close();
		window.removeEventListener("issue78-line-worker", connect);
		panel.remove();
		if (globalThis.rimecutLineComparisonDebug === debug) {
			delete globalThis.rimecutLineComparisonDebug;
			announce();
		}
	});
