import { useEffect, useRef } from "react";

export function useRafLoop(
	callback: ({ time, frameTime }: { time: number; frameTime: number }) => void,
) {
	const requestRef = useRef<number>(0);
	const previousTimeRef = useRef<number | null>(null);
	const callbackRef = useRef(callback);
	callbackRef.current = callback;

	useEffect(() => {
		const loop = ({ time }: { time: number }) => {
			const deltaTime =
				previousTimeRef.current !== null ? time - previousTimeRef.current : 0;
			callbackRef.current({ time: deltaTime, frameTime: time });
			previousTimeRef.current = time;
			requestRef.current = requestAnimationFrame((time) => loop({ time }));
		};

		requestRef.current = requestAnimationFrame((time) => loop({ time }));
		return () => cancelAnimationFrame(requestRef.current);
	}, []);
}
