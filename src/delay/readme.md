# Delay

`delay(milliseconds, signal?)` waits for the specified number of milliseconds.
`boundedRandomDelay(minMilliseconds, maxMilliseconds, signal?)` waits for a uniformly
selected integer number of milliseconds between the bounds, inclusive.
Both return `Promise<void>`.

The optional `AbortSignal` cancels a pending delay, clears its timer, and
rejects the promise with an `AbortError`. An already-aborted signal rejects
without waiting.

Values must be integers between 0 and 2,147,483,647 milliseconds, and the
minimum must not exceed the maximum. Invalid values reject with `RangeError`.
Timers are subject to Node.js scheduling; a zero delay runs on a later timer
turn, and actual waits may be longer than requested.

```typescript
import { delay, boundedRandomDelay } from "node-apparatus";

await delay(100);
await boundedRandomDelay(500, 1500);
await delay(100, AbortSignal.timeout(1000));
```
