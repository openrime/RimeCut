/**
 * Tracking runtime helpers exposed by the framework and consumed by
 * `provider-tracking-yolov8n` and Premium native tracking providers;
 * framework owns the actual status-bar sampler; provider packages ping it
 * through this DI.
 */

let onnxFrameNotifier: (() => void) | null = null;

export function setTrackingOnnxFrameNotifier(next: (() => void) | null): void {
	onnxFrameNotifier = next;
}

export function notifyTrackingOnnxFrame(): void {
	onnxFrameNotifier?.();
}
