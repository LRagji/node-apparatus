import { setTimeout as promiseDelay } from "node:timers/promises";

const MAX_TIMEOUT = 2_147_483_647;

function validateMilliseconds(milliseconds: number): void {
    if (!Number.isInteger(milliseconds) || milliseconds < 0 || milliseconds > MAX_TIMEOUT) {
        throw new RangeError(`Delay must be an integer between 0 and ${MAX_TIMEOUT} milliseconds`);
    }
}

export async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
    validateMilliseconds(milliseconds);
    await promiseDelay(milliseconds, undefined, { signal });
}

export async function boundedRandomDelay(minMilliseconds: number, maxMilliseconds: number, signal?: AbortSignal): Promise<void> {
    validateMilliseconds(minMilliseconds);
    validateMilliseconds(maxMilliseconds);
    if (minMilliseconds > maxMilliseconds) {
        throw new RangeError("Minimum delay must not exceed maximum delay");
    }

    await delay(Math.floor(Math.random() * (maxMilliseconds - minMilliseconds + 1)) + minMilliseconds, signal);
}
