/*
 * Peak scan adapted from web-audio-peak-meter/src/peak-sample.ts
 * source blob 23661139e276e172cfecd2cce00da357f91f9f36
 * https://github.com/esonderegger/web-audio-peak-meter
 * The MIT License (MIT)
 * Copyright (c) 2016 Evan Sonderegger
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
class SamplePeakProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this.peaks = [0, 0];
		this.blocks = 0;
		this.epoch = 0;
		this.port.onmessage = ({ data }) => {
			this.epoch = data.epoch;
			this.peaks.fill(0);
			this.blocks = 0;
		};
	}

	process(inputs) {
		const input = inputs[0];
		for (let c = 0; c < 2; c++) {
			const channel = input?.[c];
			if (!channel) continue;
			for (let s = 0; s < channel.length; s++) {
				const magnitude = Math.abs(channel[s]);
				if (magnitude > this.peaks[c]) this.peaks[c] = magnitude;
			}
		}
		// Aggregate every quantum, report ~23 Hz at 48kHz. Output stays silent.
		if (++this.blocks >= 16) {
			this.port.postMessage({ epoch: this.epoch, peaks: this.peaks });
			this.peaks.fill(0);
			this.blocks = 0;
		}
		return true;
	}
}
registerProcessor("rimecut-sample-peak", SamplePeakProcessor);
