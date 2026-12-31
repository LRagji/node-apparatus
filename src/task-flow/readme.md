# Task Flow

A framework for invoking abortable/cancellable coordinated tasks using explicit state machines + cancellable execution + serializable checkpoints.

## Why we may need this?

1. Pause and Resumable execution(Durable Execution).
    1. Time-bound execution
    2. Cancellable execution.
2. Stateless distributed execution, where a function a starts in one process on a node and then it has continue on another process or node.

## Registered tasks

Declare the task types for the registry on the engine, then register each task under its key:

```typescript
import { TaskFlowExecutionEngine, type ITaskWithCheckpoints } from "node-apparatus";

type CounterTask = ITaskWithCheckpoints<number, { count: number }, number>;
const counter: CounterTask = {
    type: "counter",
    version: 1,
    initialize: async (count) => ({ count }),
    async step(state) {
        return { state, done: true, result: state.count };
    }
};

const engine = new TaskFlowExecutionEngine<{ counter: CounterTask }>();
engine.register("counter", counter);
const outcome = await engine.registeredExecute(
    "counter", { type: "input", input: 5 }, new AbortController().signal
);
engine.unregister("counter");
```

`registeredExecute` also accepts checkpoints and the optional diagnostics flag, just like `execute`. Both methods take an `AbortSignal`, such as a controller's signal or `AbortSignal.timeout(...)`. Duplicate registrations and missing keys throw. Unregistering a task does not stop executions already in progress.

Both execution methods return either `TCompletedExecutionOutcome<TResult>` or `TSuspendedExecutionOutcome<TState>`, which are exported from the task-flow entry point.

Their request parameter accepts `TInputExecutionRequest<TInput>` or `TCheckpointExecutionRequest<TState>`, both of which are exported separately.

Every task must implement `initialize`. For a task without state, use `undefined` as its state type and return `undefined` from `initialize`. Initialization runs for input requests, but not when resuming from a checkpoint.

IMPORTANT:
1. The framework can guarantee/control the cancellation between steps, but only the consumer can control how much work happens inside a single step.
2. Input Serializable state cannot be mutated.

## Checkpoint ownership

The engine passes checkpoint state by reference; it does not clone or freeze it. `Readonly<TState>` is shallow, so TypeScript does not prevent mutation of nested values. Steps and callers must treat the entire state as immutable, including nested objects, and return new state rather than mutating it.

Concurrent executions that resume from the same checkpoint share its state. If any participant may mutate state, provide an independent deep copy to each execution and do not mutate a checkpoint while it is in use. The copy must preserve the state values and types required by the task.

## Diagnostics

Diagnostics are optional. To enable them, inject an `IPerformanceMetrics` provider into the engine and pass `true` as the fourth argument to `execute`. The provider supplies monotonic time in milliseconds, CPU usage in microseconds, and heap usage in bytes. CPU usage must return a delta when given a previous reading.

For a Node.js provider and a time-bound execution, see [time-bound-abort.ts](./examples/time-bound-abort.ts). A task can read the resulting records from `context.diagnosticRecords` in `finalize`.

When diagnostics are enabled, each `step` receives a fresh `IDiagnostic` as its third argument. The step can add values to `diagnostic.metric` (`Map<string, number>`) and messages to `diagnostic.logs` (`string[]`); the same object is retained in that step's diagnostic record. The argument is `undefined` when diagnostics are disabled.