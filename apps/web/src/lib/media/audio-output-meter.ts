export type OutputMeterStatus = "idle" | "loading" | "ready" | "unavailable";

/** Silent observation branch. Never changes the existing audible connection. */
export class AudioOutputMeter {
	readonly peaks = new Float32Array(2);
	status: OutputMeterStatus = "idle";
	generation = 0;
	reportSequence = 0;
	private epoch = 0;
	private node: AudioWorkletNode | null = null;
	private source: AudioNode | null = null;
	private context: AudioContext | null = null;
	private consumers = 0;
	private attempt = 0;
	private modules = new WeakMap<AudioContext, Promise<void>>();

	acquire(): () => void {
		this.consumers++;
		this.ensureNode();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--this.consumers === 0) this.detach();
		};
	}

	bind(context: AudioContext, source: AudioNode): void {
		this.detach();
		this.context = context;
		this.source = source;
		this.ensureNode();
	}

	reset(): void {
		this.epoch++;
		this.generation++;
		this.peaks.fill(0);
		this.reportSequence++;
		this.node?.port.postMessage({ epoch: this.epoch });
	}

	dispose(): void {
		this.detach();
		this.context = null;
		this.source = null;
	}

	private detach(): void {
		this.attempt++;
		if (this.node) {
			this.node.port.onmessage = null;
			this.node.onprocessorerror = null;
			try {
				this.source?.disconnect(this.node);
			} catch {
				/* Already detached. */
			}
			this.node.disconnect();
			this.node.port.close();
			this.node = null;
		}
		this.status = "idle";
		this.reset();
	}

	private ensureNode(): void {
		const context = this.context;
		const source = this.source;
		if (
			!this.consumers ||
			!context ||
			!source ||
			this.node ||
			this.status === "loading"
		)
			return;
		const attempt = ++this.attempt;
		this.status = "loading";
		void (async () => {
			try {
				if (!context.audioWorklet) throw new Error("AudioWorklet unavailable");
				let modulePromise = this.modules.get(context);
				if (!modulePromise) {
					modulePromise = context.audioWorklet.addModule(
						"/audio/sample-peak-processor.js",
					);
					this.modules.set(context, modulePromise);
				}
				await modulePromise;
				if (attempt !== this.attempt || !this.consumers) return;
				const node = new AudioWorkletNode(context, "rimecut-sample-peak", {
					numberOfInputs: 1,
					numberOfOutputs: 1,
					outputChannelCount: [2],
					channelCount: 2,
					channelCountMode: "explicit",
					channelInterpretation: "speakers",
				});
				this.node = node;
				node.port.onmessage = ({
					data,
				}: MessageEvent<{ epoch: number; peaks: number[] }>) => {
					if (attempt !== this.attempt || data.epoch !== this.epoch) return;
					this.reportSequence++;
					for (let c = 0; c < 2; c++)
						this.peaks[c] = Math.max(this.peaks[c], data.peaks[c] ?? 0);
				};
				node.onprocessorerror = () => {
					this.detach();
					this.status = "unavailable";
				};
				this.reset();
				source.connect(node);
				// Worklet emits only silence; destination keeps it pulled by the graph.
				node.connect(context.destination);
				this.status = "ready";
			} catch (error) {
				if (attempt !== this.attempt) return;
				this.detach();
				this.status = "unavailable";
				console.warn(
					"[AudioOutputMeter] Meter unavailable; playback unchanged",
					error,
				);
			}
		})();
	}
}
