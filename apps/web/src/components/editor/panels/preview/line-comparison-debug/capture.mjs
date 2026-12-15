let channel;
const planeBytes = 1824 * 128;
const frames = new Map();
const cpuReadbacks = new Map();
let subscribed;
let previousPair;
let pendingMaps = 0;

function retain(map, key, value) {
	map.set(key, value);
	if (map.size > 12) map.delete(map.keys().next().value);
}

const forPreview = (frame) =>
	frame.surfaceId == null ||
	frame.surfaceId === "preview" ||
	/^__scene:\d+:$/.test(frame.surfaceId);
const keyForFrame = (frame) => `${frame.instanceKey}/${frame.surfaceId ?? ""}`;
const keyForPair = (pair) =>
	`${keyForFrame(pair)}/${pair.frontPtsUs}/${pair.rearPtsUs}`;

function send(pair, backend, capture) {
	const token = subscribed;
	if (!token || pair.rearPtsUs === undefined) return;
	const identity = keyForPair(pair);
	if (previousPair === identity) return;
	previousPair = identity;
	const metadata = { ...pair, token, backend };
	void capture()
		.then((gray) => {
			if (token === subscribed && gray)
				channel?.postMessage({ kind: "gray", ...metadata, gray }, [
					gray.buffer,
				]);
		})
		.catch(() => {
			if (token === subscribed)
				channel?.postMessage({ kind: "capture-error", ...metadata });
		});
}

async function mapGray(device, buffer) {
	if (!buffer || buffer.size !== planeBytes * 2 || pendingMaps >= 2)
		return null;
	const stage = device.createBuffer({
		size: buffer.size,
		usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
	});
	pendingMaps++;
	try {
		const encoder = device.createCommandEncoder();
		encoder.copyBufferToBuffer(buffer, 0, stage, 0, buffer.size);
		device.queue.submit([encoder.finish()]);
		await stage.mapAsync(GPUMapMode.READ);
		return new Uint8Array(stage.getMappedRange().slice(0));
	} finally {
		pendingMaps--;
		stage.destroy();
	}
}

function subscribe(token) {
	if (token === subscribed) return;
	stop();
	subscribed = token;
	self.issue78LineCpuGray = (session, payload, top, rear) => {
		if (
			!forPreview(session) ||
			top.length !== planeBytes ||
			rear.length !== planeBytes
		)
			return;
		const gray = new Uint8Array(2 * planeBytes);
		gray.set(top);
		gray.set(rear, planeBytes);
		retain(
			cpuReadbacks,
			keyForPair({
				...payload,
				instanceKey: session.instanceKey,
				surfaceId: session.surfaceId,
			}),
			gray,
		);
	};
	self.issue78LinePrepare = (context) => {
		if (!forPreview(context)) return;
		retain(frames, `${keyForFrame(context)}/${context.frameIndex}`, {
			index: context.frameIndex,
			instanceKey: context.instanceKey,
			surfaceId: context.surfaceId,
			frontPtsUs: context.sourcePtsUs,
			rearPtsUs: context.frame?.rearPtsUs,
		});
	};
	self.issue78LineCpuPresented = (frame) => {
		if (!frame.presented || !forPreview(frame)) return;
		const pair = frames.get(`${keyForFrame(frame)}/${frame.frameIndex}`);
		if (pair?.frontPtsUs !== frame.sourcePtsUs) return;
		const gray = cpuReadbacks.get(keyForPair(pair));
		if (gray) send(pair, "cpu", async () => gray);
	};
	self.issue78LineGpuPresented = (frame, payload, device, buffer) => {
		if (!forPreview(frame)) return;
		send(
			{
				index: frame.frameIndex,
				instanceKey: frame.instanceKey,
				surfaceId: frame.surfaceId,
				frontPtsUs: payload.frontPtsUs,
				rearPtsUs: payload.rearPtsUs,
			},
			"gpu",
			() => mapGray(device, buffer()),
		);
	};
	channel?.postMessage({ kind: "ready", token });
}

function stop() {
	subscribed = undefined;
	previousPair = undefined;
	delete self.issue78LineCpuGray;
	delete self.issue78LinePrepare;
	delete self.issue78LineCpuPresented;
	delete self.issue78LineGpuPresented;
	frames.clear();
	cpuReadbacks.clear();
}

self.addEventListener(
	"message",
	(event) => {
		if (event.data?.kind !== "issue78-line-debug-port" || !event.ports[0])
			return;
		event.stopImmediatePropagation();
		stop();
		channel?.close();
		channel = event.ports[0];
		channel.onmessage = ({ data }) => {
			if (data.kind === "subscribe") subscribe(data.token);
			if (data.kind === "unsubscribe" && data.token === subscribed) stop();
		};
	},
	true,
);
