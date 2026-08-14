// Delays fn until `ms` have passed with no new calls; each call restarts the wait.
export function debounce<T extends (...args: never[]) => void>(
	fn: T,
	ms: number,
): T {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return ((...args: Parameters<T>) => {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		timer = setTimeout(() => fn(...args), ms);
	}) as T;
}

// Runs fn at most once per `ms`; calls made during the cooldown are dropped, not queued.
export function throttle<T extends (...args: never[]) => void>(
	fn: T,
	ms: number,
): T {
	let lastRunAt = 0;
	return ((...args: Parameters<T>) => {
		const now = Date.now();
		if (now - lastRunAt < ms) {
			return;
		}
		lastRunAt = now;
		fn(...args);
	}) as T;
}
