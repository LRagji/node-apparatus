import assert from "node:assert";
import { describe, it } from "node:test";

import {
    TaskFlowExecutionEngine,
    type IDiagnostic,
    type IDiagnosticRecord,
    type IPerformanceMetrics,
    type ITaskWithCheckpoints,
    type IExecutionContext,
    type TCompletedExecutionOutcome,
    type TSuspendedExecutionOutcome,
    type TInputExecutionRequest,
    type TCheckpointExecutionRequest
} from "../../src/task-flow/index.js";

// @ts-expect-error The request union is internal to the engine.
import type { TExecutionRequest } from "../../src/task-flow/index.js";
// @ts-expect-error The outcome union is internal to the engine.
import type { TExecutionOutcome } from "../../src/task-flow/index.js";

const metrics: IPerformanceMetrics = {
    now: () => performance.now(),
    cpuUsage: (previous) => process.cpuUsage(previous),
    memoryUsage: () => process.memoryUsage()
};

describe("TaskFlowExecutionEngine", () => {
    it("passes the caller's abort signal to task steps", async () => {
        const controller = new AbortController();
        let receivedSignal: AbortSignal | undefined;
        let receivedExecutions: IDiagnosticRecord[] | undefined;
        let receivedDiagnostic: IDiagnostic | undefined;
        const task: ITaskWithCheckpoints<string, { input: string; stepCount: number }, string> = {
            type: "test-task",
            version: 1,
            initialize: async (input) => ({ input, stepCount: 0 }),
            async step(state, context: IExecutionContext, diagnostic) {
                receivedSignal = context.signal;
                receivedExecutions = context.diagnosticRecords;
                receivedDiagnostic = diagnostic;
                return {
                    state: { input: state.input, stepCount: state.stepCount + 1 },
                    done: true,
                    result: state.input
                };
            }
        };

        const unusedMetrics: IPerformanceMetrics = {
            now: () => { throw new Error("unexpected clock probe"); },
            cpuUsage: () => { throw new Error("unexpected CPU probe"); },
            memoryUsage: () => { throw new Error("unexpected memory probe"); }
        };
        const request: TInputExecutionRequest<string> = { type: "input", input: "done" };
        const outcome = await new TaskFlowExecutionEngine("no-diagnostics", unusedMetrics).execute(
            task,
            request,
            controller.signal
        );

        assert.strictEqual(receivedSignal, controller.signal);
        assert.strictEqual(receivedExecutions, undefined);
        assert.strictEqual(receivedDiagnostic, undefined);
        assert.strictEqual(outcome.status, "completed");
        const completed: TCompletedExecutionOutcome<string> = outcome;
        assert.deepStrictEqual(completed, { status: "completed", result: "done" });
    });

    describe("TaskFlowExecutionEngine task registry", () => {
        type CounterTask = ITaskWithCheckpoints<number, { count: number }, number>;
        type MessageTask = ITaskWithCheckpoints<string, string, string>;
        type Tasks = { counter: CounterTask; message: MessageTask };

        const counter: CounterTask = {
            type: "counter",
            version: 1,
            initialize: async (input) => ({ count: input }),
            async step(state) {
                return { state, done: true, result: state.count };
            }
        };
        const message: MessageTask = {
            type: "message",
            version: 1,
            initialize: async (input) => input,
            async step(state) {
                return { state, done: true, result: state };
            }
        };

        it("registers and executes distinct task types by key", async () => {
            const engine = new TaskFlowExecutionEngine<Tasks>();
            engine.register("counter", counter);
            engine.register("message", message);

            const count: TCompletedExecutionOutcome<number> | TSuspendedExecutionOutcome<{ count: number }> = await engine.registeredExecute(
                "counter", { type: "input", input: 42 }, new AbortController().signal
            );
            const text: TCompletedExecutionOutcome<string> | TSuspendedExecutionOutcome<string> = await engine.registeredExecute(
                "message", { type: "input", input: "hello" }, new AbortController().signal
            );

            assert.deepStrictEqual(count, { status: "completed", result: 42 });
            assert.deepStrictEqual(text, { status: "completed", result: "hello" });

            if (false) {
                // @ts-expect-error Task key must belong to the registry.
                engine.register("unknown", counter);
                // @ts-expect-error Registered task must match the key's task type.
                engine.register("counter", message);
                // @ts-expect-error Input must match the selected task.
                engine.registeredExecute("counter", { type: "input", input: "wrong" }, new AbortController().signal);
                // @ts-expect-error Checkpoint state must match the selected task.
                engine.registeredExecute("counter", { type: "checkpoint", checkpoint: { taskType: "counter", taskVersion: 1, state: "wrong" } }, new AbortController().signal);
                const key: keyof Tasks = Math.random() < 0.5 ? "counter" : "message";
                // @ts-expect-error A union key must be narrowed before pairing it with a specific task.
                engine.register(key, counter);
                // @ts-expect-error A union key must be narrowed before using a task-specific input.
                engine.registeredExecute(key, { type: "input", input: 1 }, new AbortController().signal);
                // @ts-expect-error Registered execution takes a signal, not a controller.
                engine.registeredExecute("counter", { type: "input", input: 1 }, new AbortController());
                // @ts-expect-error Direct execution takes a signal, not a controller.
                engine.execute(counter, { type: "input", input: 1 }, new AbortController());
            }
        });

        it("rejects duplicate and missing keys and allows registration after removal", async () => {
            const engine = new TaskFlowExecutionEngine<Tasks>();
            engine.register("counter", counter);
            assert.throws(() => engine.register("counter", counter), /Task already registered for key: counter/);
            assert.throws(() => engine.unregister("message"), /No task registered for key: message/);
            await assert.rejects(
                engine.registeredExecute("message", { type: "input", input: "hello" }, new AbortController().signal),
                /No task registered for key: message/
            );
            assert.deepStrictEqual(
                await engine.registeredExecute("counter", { type: "input", input: 1 }, new AbortController().signal),
                { status: "completed", result: 1 }
            );

            engine.unregister("counter");
            await assert.rejects(
                engine.registeredExecute("counter", { type: "input", input: 1 }, new AbortController().signal),
                /No task registered for key: counter/
            );
            engine.register("counter", counter);
            assert.deepStrictEqual(
                await engine.registeredExecute("counter", { type: "input", input: 2 }, new AbortController().signal),
                { status: "completed", result: 2 }
            );
        });

        it("keeps task registrations isolated between engine instances", async () => {
            const first = new TaskFlowExecutionEngine<Tasks>();
            const second = new TaskFlowExecutionEngine<Tasks>();
            const otherCounter: CounterTask = {
                ...counter,
                async step(state) {
                    return { state, done: true, result: state.count + 10 };
                }
            };
            first.register("counter", counter);
            second.register("counter", otherCounter);

            first.unregister("counter");
            await assert.rejects(
                first.registeredExecute("counter", { type: "input", input: 1 }, new AbortController().signal),
                /No task registered for key: counter/
            );
            assert.deepStrictEqual(
                await second.registeredExecute("counter", { type: "input", input: 1 }, new AbortController().signal),
                { status: "completed", result: 11 }
            );
        });

        it("forwards checkpoints, cancellation, and diagnostics to execute", async () => {
            const controller = new AbortController();
            let capturedRecords: IDiagnosticRecord[] | undefined;
            const task: CounterTask = {
                type: "counter",
                version: 1,
                initialize: async (input) => ({ count: input }),
                async step(state) {
                    if (state.count === 0) controller.abort();
                    const count = state.count + 1;
                    return { state: { count }, done: count === 2, result: count };
                },
                async finalize(_state, context) {
                    capturedRecords = context.diagnosticRecords;
                }
            };
            const engine = new TaskFlowExecutionEngine<Tasks>("registry", metrics);
            engine.register("counter", task);

            const suspended = await engine.registeredExecute(
                "counter", { type: "input", input: 0 }, controller.signal, true
            );
            assert.deepStrictEqual(suspended, {
                status: "suspended",
                checkpoint: { taskType: "counter", taskVersion: 1, state: { count: 1 } }
            });
            assert.strictEqual(capturedRecords?.length, 1);
            assert.strictEqual(capturedRecords?.[0].id, "registry");
            assert.strictEqual(suspended.status, "suspended");
            if (suspended.status !== "suspended") throw new Error("Expected suspended outcome");
            const checkpointOutcome: TSuspendedExecutionOutcome<{ count: number }> = suspended;
            const checkpointRequest: TCheckpointExecutionRequest<{ count: number }> = {
                type: "checkpoint",
                checkpoint: checkpointOutcome.checkpoint
            };

            const completed = await engine.registeredExecute(
                "counter", checkpointRequest, new AbortController().signal
            );
            assert.deepStrictEqual(completed, { status: "completed", result: 2 });
            assert.strictEqual(capturedRecords, undefined);
        });

        it("passes an already-aborted signal through registered execution", async () => {
            const signal = AbortSignal.abort("cancelled");
            let finalizedSignal: AbortSignal | undefined;
            const task: CounterTask = {
                ...counter,
                async step() {
                    throw new Error("unexpected step");
                },
                async finalize(_state, context) {
                    finalizedSignal = context.signal;
                }
            };
            const engine = new TaskFlowExecutionEngine<Tasks>();
            engine.register("counter", task);

            const outcome = await engine.registeredExecute(
                "counter", { type: "input", input: 4 }, signal
            );
            assert.strictEqual(finalizedSignal, signal);
            assert.deepStrictEqual(outcome, {
                status: "suspended",
                checkpoint: { taskType: "counter", taskVersion: 1, state: { count: 4 } }
            });
        });

        it("propagates execution errors for registered tasks", async () => {
            const stepError = new Error("registered step failed");
            const task: CounterTask = {
                ...counter,
                async step() {
                    throw stepError;
                }
            };
            const engine = new TaskFlowExecutionEngine<Tasks>();
            engine.register("counter", task);

            await assert.rejects(
                engine.registeredExecute("counter", { type: "input", input: 1 }, new AbortController().signal, true),
                /Performance metrics provider is required/
            );
            await assert.rejects(
                engine.registeredExecute("counter", {
                    type: "checkpoint",
                    checkpoint: { taskType: "wrong", taskVersion: 1, state: { count: 1 } }
                }, new AbortController().signal),
                /Incompatible checkpoint/
            );
            await assert.rejects(
                engine.registeredExecute("counter", { type: "input", input: 1 }, new AbortController().signal),
                (actual: unknown) => actual === stepError
            );
        });

        it("does not interrupt an execution already started when its task is unregistered", async () => {
            let release: () => void;
            const pending = new Promise<void>((resolve) => { release = resolve; });
            let started: () => void;
            const stepStarted = new Promise<void>((resolve) => { started = resolve; });
            const task: CounterTask = {
                type: "counter",
                version: 1,
                initialize: async (input) => ({ count: input }),
                async step(state) {
                    started();
                    await pending;
                    return { state, done: true, result: state.count };
                }
            };
            const engine = new TaskFlowExecutionEngine<Tasks>();
            engine.register("counter", task);
            const execution = engine.registeredExecute("counter", { type: "input", input: 3 }, new AbortController().signal);
            await stepStarted;
            try {
                engine.unregister("counter");
                await assert.rejects(
                    engine.registeredExecute("counter", { type: "input", input: 3 }, new AbortController().signal),
                    /No task registered for key: counter/
                );
                const replacement: CounterTask = {
                    ...counter,
                    async step(state) {
                        return { state, done: true, result: state.count + 10 };
                    }
                };
                engine.register("counter", replacement);
                assert.deepStrictEqual(
                    await engine.registeredExecute("counter", { type: "input", input: 3 }, new AbortController().signal),
                    { status: "completed", result: 13 }
                );
            } finally {
                release();
            }
            assert.deepStrictEqual(await execution, { status: "completed", result: 3 });
        });
    });

    it("returns a checkpoint when the caller aborts during a step", async () => {
        const controller = new AbortController();
        let stepCount = 0;
        let initializeCount = 0;
        const finalizedStates: number[] = [];
        const task: ITaskWithCheckpoints<string, { input: string; stepCount: number }, string> = {
            type: "test-task",
            version: 1,
            initialize: async (input) => {
                initializeCount += 1;
                return { input, stepCount: 0 };
            },
            async step(state) {
                stepCount += 1;
                if (stepCount === 1) {
                    controller.abort(new Error("Request cancelled"));
                    return {
                        state: { input: state.input, stepCount: state.stepCount + 1 },
                        done: false
                    };
                }
                return {
                    state: { input: state.input, stepCount: state.stepCount + 1 },
                    done: true,
                    result: state.input
                };
            },
            async finalize(state) {
                finalizedStates.push(state.stepCount);
            }
        };

        const engine = new TaskFlowExecutionEngine();
        const outcome = await engine.execute(task, { type: "input", input: "original input" }, controller.signal);

        assert.strictEqual(stepCount, 1);
        assert.deepStrictEqual(outcome, {
            status: "suspended",
            checkpoint: {
                taskType: "test-task",
                taskVersion: 1,
                state: { input: "original input", stepCount: 1 }
            }
        });

        const resumed = await engine.execute(
            task,
            { type: "checkpoint", checkpoint: outcome.checkpoint },
            new AbortController().signal
        );

        assert.strictEqual(initializeCount, 1);
        assert.strictEqual(stepCount, 2);
        assert.deepStrictEqual(finalizedStates, [1, 2]);
        assert.deepStrictEqual(resumed, { status: "completed", result: "original input" });
    });

    it("uses a composite AbortSignal directly for cancellation", async () => {
        const first = new AbortController();
        const second = new AbortController();
        const signal = AbortSignal.any([first.signal, second.signal]);
        const reason = new Error("cancelled by second controller");
        let receivedSignal: AbortSignal | undefined;
        const task: ITaskWithCheckpoints<void, number, void> = {
            type: "composite-signal",
            version: 1,
            initialize: async () => 0,
            async step(state, context) {
                receivedSignal = context.signal;
                second.abort(reason);
                return { state: state + 1, done: false };
            }
        };

        const outcome = await new TaskFlowExecutionEngine().execute(
            task, { type: "input", input: undefined }, signal
        );
        assert.strictEqual(receivedSignal, signal);
        assert.strictEqual(signal.reason, reason);
        assert.deepStrictEqual(outcome, {
            status: "suspended",
            checkpoint: { taskType: task.type, taskVersion: task.version, state: 1 }
        });
    });

    it("does not initialize or step when resuming with an already-aborted controller", async () => {
        const controller = new AbortController();
        controller.abort("Shutdown");
        let initializeCount = 0;
        let stepCount = 0;
        const task: ITaskWithCheckpoints<string, { input: string; stepCount: number }, string> = {
            type: "test-task",
            version: 1,
            initialize: async (input) => {
                initializeCount += 1;
                return { input, stepCount: 0 };
            },
            async step(state) {
                stepCount += 1;
                return { state, done: false };
            }
        };
        const checkpoint = {
            taskType: "test-task",
            taskVersion: 1,
            state: { input: "saved input", stepCount: 2 }
        };

        const outcome = await new TaskFlowExecutionEngine().execute(
            task,
            { type: "checkpoint", checkpoint },
            controller.signal
        );

        assert.strictEqual(initializeCount, 0);
        assert.strictEqual(stepCount, 0);
        assert.deepStrictEqual(outcome, {
            status: "suspended",
            checkpoint
        });
    });

    it("finalizes with empty diagnostics and no probes when resuming an aborted execution", async () => {
        const controller = new AbortController();
        controller.abort();
        const noProbes: IPerformanceMetrics = {
            now: () => { throw new Error("unexpected clock probe"); },
            cpuUsage: () => { throw new Error("unexpected CPU probe"); },
            memoryUsage: () => { throw new Error("unexpected memory probe"); }
        };
        let finalizedRecords: IDiagnosticRecord[] | undefined;
        const task: ITaskWithCheckpoints<void, number, void> = {
            type: "aborted-task",
            version: 1,
            initialize: async () => { throw new Error("unexpected initialization"); },
            async step() {
                throw new Error("unexpected step");
            },
            async finalize(state, context) {
                assert.strictEqual(state, 7);
                assert.strictEqual(context.signal, controller.signal);
                finalizedRecords = context.diagnosticRecords;
            }
        };
        const checkpoint = { taskType: task.type, taskVersion: task.version, state: 7 };
        const outcome = await new TaskFlowExecutionEngine("aborted", noProbes).execute(
            task, { type: "checkpoint", checkpoint }, controller.signal, true
        );

        assert.deepStrictEqual(outcome, { status: "suspended", checkpoint });
        assert.deepStrictEqual(finalizedRecords, []);
    });

    it("initializes and finalizes without stepping when aborted before or during initialization", async () => {
        for (const abortBeforeInitialize of [true, false]) {
            const controller = new AbortController();
            if (abortBeforeInitialize) controller.abort();
            let steps = 0;
            const finalized: number[] = [];
            const task: ITaskWithCheckpoints<number, number, void> = {
                type: "initialization-abort",
                version: 1,
                async initialize(input) {
                    if (!abortBeforeInitialize) {
                        await Promise.resolve();
                        controller.abort();
                    }
                    return input;
                },
                async step(state) {
                    steps += 1;
                    return { state, done: true };
                },
                async finalize(state, context) {
                    assert.strictEqual(context.signal, controller.signal);
                    assert.strictEqual(context.signal.aborted, true);
                    finalized.push(state);
                }
            };

            const outcome = await new TaskFlowExecutionEngine().execute(
                task, { type: "input", input: 42 }, controller.signal
            );

            assert.strictEqual(steps, 0);
            assert.deepStrictEqual(finalized, [42]);
            assert.deepStrictEqual(outcome, {
                status: "suspended",
                checkpoint: { taskType: task.type, taskVersion: task.version, state: 42 }
            });
        }
    });

    it("completes when a step finishes as its controller is aborted", async () => {
        const controller = new AbortController();
        let finalizedState: number | undefined;
        const task: ITaskWithCheckpoints<void, number, string> = {
            type: "complete-on-abort",
            version: 1,
            initialize: async () => 0,
            async step(state) {
                controller.abort();
                return { state: state + 1, done: true, result: "complete" };
            },
            async finalize(state, context) {
                assert.strictEqual(context.signal.aborted, true);
                finalizedState = state;
            }
        };

        const outcome = await new TaskFlowExecutionEngine().execute(
            task, { type: "input", input: undefined }, controller.signal
        );
        assert.strictEqual(finalizedState, 1);
        assert.deepStrictEqual(outcome, { status: "completed", result: "complete" });
    });

    it("collects per-step diagnostics only when enabled", async () => {
        const times = [100, 110, 110, 130];
        const heaps = [1000, 1200, 2000, 1950];
        let timeCalls = 0;
        let heapCalls = 0;
        let cpuCalls = 0;
        const metrics: IPerformanceMetrics = {
            now: () => times[timeCalls++],
            cpuUsage: (previous) => {
                cpuCalls += 1;
                if (previous === undefined) return { user: 100, system: 50 };
                assert.deepStrictEqual(previous, { user: 100, system: 50 });
                return { user: 5000, system: 2000 };
            },
            memoryUsage: () => ({ heapUsed: heaps[heapCalls++] })
        };
        const engine = new TaskFlowExecutionEngine("diagnostic-test", metrics);
        const controller = new AbortController();
        let stepCount = 0;
        let executions: IDiagnosticRecord[] | undefined;
        const diagnostics: IDiagnostic[] = [];
        const task: ITaskWithCheckpoints<void, number, number> = {
            type: "diagnostic-task",
            version: 1,
            initialize: async () => 0,
            async step(state, _context, diagnostic) {
                assert.ok(diagnostic);
                assert.strictEqual(diagnostic.metric.size, 0);
                assert.deepStrictEqual(diagnostic.logs, []);
                stepCount += 1;
                diagnostic.metric.set("processed", stepCount);
                diagnostic.logs.push(`step ${stepCount}`);
                diagnostics.push(diagnostic);
                return {
                    state: state + 1,
                    done: stepCount === 2,
                    result: state + 1
                };
            },
            async finalize(_state, context) {
                executions = context.diagnosticRecords;
            }
        };

        const outcome = await engine.execute(
            task,
            { type: "input", input: undefined },
            controller.signal,
            true
        );

        assert.deepStrictEqual(outcome, { status: "completed", result: 2 });
        assert.deepStrictEqual(executions, [
            { id: "diagnostic-test", stepCount: 1, elapsedTimeInMillis: 10, userCpuInPercentage: 50, systemCpuInPercentage: 20, deltaMemoryInBytes: 200, diagnostic: { metric: new Map([["processed", 1]]), logs: ["step 1"] } },
            { id: "diagnostic-test", stepCount: 2, elapsedTimeInMillis: 20, userCpuInPercentage: 25, systemCpuInPercentage: 10, deltaMemoryInBytes: -50, diagnostic: { metric: new Map([["processed", 2]]), logs: ["step 2"] } }
        ]);
        assert.strictEqual(executions?.[0].diagnostic, diagnostics[0]);
        assert.strictEqual(executions?.[1].diagnostic, diagnostics[1]);
        assert.notStrictEqual(diagnostics[0], diagnostics[1]);
        assert.deepStrictEqual([timeCalls, cpuCalls, heapCalls], [4, 4, 4]);
    });

    it("requires a metrics provider when diagnostics are enabled", async () => {
        let initialized = false;
        const task: ITaskWithCheckpoints<void, undefined, void> = {
            type: "test-task",
            version: 1,
            async initialize() {
                initialized = true;
                return undefined;
            },
            async step(state) {
                return { state, done: true };
            }
        };

        await assert.rejects(
            new TaskFlowExecutionEngine().execute(task, { type: "input", input: undefined }, new AbortController().signal, true),
            /Performance metrics provider is required/
        );
        assert.strictEqual(initialized, false);
    });

    it("propagates pre-step performance provider errors without executing or finalizing", async () => {
        for (const probe of ["now", "cpuUsage", "memoryUsage"] as const) {
            const error = new Error(`${probe} unavailable`);
            let stepCalls = 0;
            let finalizeCalls = 0;
            const failingMetrics: IPerformanceMetrics = {
                now: () => {
                    if (probe === "now") throw error;
                    return 1;
                },
                cpuUsage: () => {
                    if (probe === "cpuUsage") throw error;
                    return { user: 0, system: 0 };
                },
                memoryUsage: () => {
                    if (probe === "memoryUsage") throw error;
                    return { heapUsed: 0 };
                }
            };
            const task: ITaskWithCheckpoints<void, undefined, void> = {
                type: "test-task",
                version: 1,
                initialize: async () => undefined,
                async step(state) {
                    stepCalls += 1;
                    return { state, done: true };
                },
                async finalize() {
                    finalizeCalls += 1;
                }
            };
            await assert.rejects(
                new TaskFlowExecutionEngine("test", failingMetrics).execute(
                    task, { type: "input", input: undefined }, new AbortController().signal, true
                ),
                (actual: unknown) => actual === error
            );
            assert.strictEqual(stepCalls, 0);
            assert.strictEqual(finalizeCalls, 0);
        }
    });

    it("rejects checkpoints with an incompatible task type or version", async () => {
        const task: ITaskWithCheckpoints<void, number, void> = {
            type: "test-task",
            version: 1,
            initialize: async () => 0,
            async step(state) {
                return { state, done: true };
            }
        };
        const engine = new TaskFlowExecutionEngine();

        for (const checkpoint of [
            { taskType: "other-task", taskVersion: 1, state: 0 },
            { taskType: "test-task", taskVersion: 2, state: 0 }
        ]) {
            await assert.rejects(
                engine.execute(task, { type: "checkpoint", checkpoint }, new AbortController().signal),
                /Incompatible checkpoint/
            );
        }
    });

    it("supports a stateless task without finalization", async () => {
        const task: ITaskWithCheckpoints<void, undefined, string> = {
            type: "stateless",
            version: 1,
            initialize: async () => undefined,
            async step(state) {
                assert.strictEqual(state, undefined);
                return { state, done: true, result: "done" };
            }
        };

        const outcome = await new TaskFlowExecutionEngine().execute(
            task, { type: "input", input: undefined }, new AbortController().signal
        );
        assert.deepStrictEqual(outcome, { status: "completed", result: "done" });
    });

    it("rejects input execution when initialization is missing", async () => {
        let stepped = false;
        const task = {
            type: "missing-initializer",
            version: 1,
            async step(state: number) {
                stepped = true;
                return { state, done: true };
            }
        };

        await assert.rejects(
            // @ts-expect-error Tasks must implement initialize.
            new TaskFlowExecutionEngine().execute(task, { type: "input", input: 42 }, new AbortController().signal),
            /Task initialization is required for input execution/
        );
        assert.strictEqual(stepped, false);
    });

    it("records a failing step before propagating its error", async () => {
        const error = new Error("step failed");
        let records: IDiagnosticRecord[] | undefined;
        let finalized = false;
        const task: ITaskWithCheckpoints<void, undefined, void> = {
            type: "failing-task",
            version: 1,
            initialize: async () => undefined,
            async step(_state, context, diagnostic) {
                records = context.diagnosticRecords;
                diagnostic?.logs.push("step failed");
                diagnostic?.metric.set("attempt", 1);
                throw error;
            },
            async finalize() {
                finalized = true;
            }
        };

        await assert.rejects(
            new TaskFlowExecutionEngine("failing", metrics).execute(
                task, { type: "input", input: undefined }, new AbortController().signal, true
            ),
            (actual: unknown) => actual === error
        );
        assert.strictEqual(finalized, false);
        assert.strictEqual(records?.length, 1);
        assert.strictEqual(records?.[0].id, "failing");
        assert.strictEqual(records?.[0].stepCount, 1);
        assert.deepStrictEqual(records?.[0].diagnostic, {
            metric: new Map([["attempt", 1]]),
            logs: ["step failed"]
        });
    });

    it("propagates a step error without diagnostics or finalization", async () => {
        const error = new Error("step failed");
        let finalized = false;
        const task: ITaskWithCheckpoints<void, undefined, void> = {
            type: "failing-step",
            version: 1,
            initialize: async () => undefined,
            async step() {
                throw error;
            },
            async finalize() {
                finalized = true;
            }
        };

        await assert.rejects(
            new TaskFlowExecutionEngine().execute(
                task, { type: "input", input: undefined }, new AbortController().signal
            ),
            (actual: unknown) => actual === error
        );
        assert.strictEqual(finalized, false);
    });

    it("propagates post-step probe errors, including when a step also fails", async () => {
        for (const probe of ["now", "cpuUsage", "memoryUsage"] as const) {
            for (const stepFails of [false, true]) {
                const probeError = new Error(`${probe} failed after step`);
                const stepError = new Error("step failed");
                let nowCalls = 0;
                let cpuCalls = 0;
                let memoryCalls = 0;
                let stepCalls = 0;
                let finalized = false;
                let records: IDiagnosticRecord[] | undefined;
                const failingMetrics: IPerformanceMetrics = {
                    now() {
                        if (++nowCalls === 2 && probe === "now") throw probeError;
                        return nowCalls;
                    },
                    cpuUsage() {
                        if (++cpuCalls === 2 && probe === "cpuUsage") throw probeError;
                        return { user: 0, system: 0 };
                    },
                    memoryUsage() {
                        if (++memoryCalls === 2 && probe === "memoryUsage") throw probeError;
                        return { heapUsed: 0 };
                    }
                };
                const task: ITaskWithCheckpoints<void, undefined, void> = {
                    type: "probe-error",
                    version: 1,
                    initialize: async () => undefined,
                    async step(state, context) {
                        stepCalls += 1;
                        records = context.diagnosticRecords;
                        if (stepFails) throw stepError;
                        return { state, done: true };
                    },
                    async finalize() {
                        finalized = true;
                    }
                };

                await assert.rejects(
                    new TaskFlowExecutionEngine("probe-error", failingMetrics).execute(
                        task, { type: "input", input: undefined }, new AbortController().signal, true
                    ),
                    (actual: unknown) => actual === probeError
                );
                assert.strictEqual(stepCalls, 1);
                assert.strictEqual(finalized, false);
                assert.deepStrictEqual(records, []);
            }
        }
    });

    it("reports zero CPU percentages when a step has zero elapsed time", async () => {
        let records: IDiagnosticRecord[] | undefined;
        const task: ITaskWithCheckpoints<void, undefined, void> = {
            type: "zero-elapsed",
            version: 1,
            initialize: async () => undefined,
            async step(state) {
                return { state, done: true };
            },
            async finalize(_state, context) {
                records = context.diagnosticRecords;
            }
        };
        const fixedMetrics: IPerformanceMetrics = {
            now: () => 100,
            cpuUsage: () => ({ user: 10, system: 20 }),
            memoryUsage: () => ({ heapUsed: 100 })
        };
        await new TaskFlowExecutionEngine("fixed-clock", fixedMetrics).execute(
            task, { type: "input", input: undefined }, new AbortController().signal, true
        );

        assert.strictEqual(records?.length, 1);
        assert.strictEqual(records?.[0].elapsedTimeInMillis, 0);
        assert.strictEqual(records?.[0].userCpuInPercentage, 0);
        assert.strictEqual(records?.[0].systemCpuInPercentage, 0);
    });

    it("propagates errors from initialization and finalization", async () => {
        const initError = new Error("initialization failed");
        const finalizeError = new Error("finalization failed");
        const task: ITaskWithCheckpoints<void, number, void> = {
            type: "failing-hooks",
            version: 1,
            async initialize() {
                throw initError;
            },
            async step(state) {
                return { state, done: true };
            },
            async finalize() {
                throw finalizeError;
            }
        };
        const engine = new TaskFlowExecutionEngine();

        await assert.rejects(
            engine.execute(task, { type: "input", input: undefined }, new AbortController().signal),
            (actual: unknown) => actual === initError
        );
        await assert.rejects(
            engine.execute(
                task,
                { type: "checkpoint", checkpoint: { taskType: task.type, taskVersion: task.version, state: 0 } },
                new AbortController().signal
            ),
            (actual: unknown) => actual === finalizeError
        );
    });

    it("propagates a finalization error when execution is suspended", async () => {
        const controller = new AbortController();
        const error = new Error("suspension finalization failed");
        let finalizedState: number | undefined;
        const task: ITaskWithCheckpoints<void, number, void> = {
            type: "suspension-finalize",
            version: 1,
            initialize: async () => 0,
            async step(state) {
                controller.abort();
                return { state: state + 1, done: false };
            },
            async finalize(state, context) {
                finalizedState = state;
                assert.strictEqual(context.signal.aborted, true);
                throw error;
            }
        };

        await assert.rejects(
            new TaskFlowExecutionEngine().execute(task, { type: "input", input: undefined }, controller.signal),
            (actual: unknown) => actual === error
        );
        assert.strictEqual(finalizedState, 1);
    });

    it("isolates concurrent executions on the same engine", async () => {
        const engine = new TaskFlowExecutionEngine("shared-engine", metrics);
        const firstController = new AbortController();
        const secondController = new AbortController();
        let entered = 0;
        let releaseSteps: () => void;
        const bothStarted = new Promise<void>((resolve) => { releaseSteps = resolve; });
        const records = new Map<string, IDiagnosticRecord[]>();
        const signals = new Map<string, AbortSignal>();
        const task: ITaskWithCheckpoints<string, { name: string; count: number }, number> = {
            type: "concurrent-task",
            version: 1,
            initialize: async (name) => ({ name, count: 0 }),
            async step(state, context, diagnostic) {
                signals.set(state.name, context.signal);
                diagnostic?.logs.push(state.name);
                if (state.count === 0) {
                    if (++entered === 2) releaseSteps();
                    await bothStarted;
                    if (state.name === "first") firstController.abort();
                }
                const count = state.count + 1;
                return { state: { name: state.name, count }, done: count === 2, result: count };
            },
            async finalize(state, context) {
                assert.ok(context.diagnosticRecords);
                records.set(state.name, context.diagnosticRecords);
            }
        };

        const [first, second] = await Promise.all([
            engine.execute(task, { type: "input", input: "first" }, firstController.signal, true),
            engine.execute(task, { type: "input", input: "second" }, secondController.signal, true)
        ]);

        assert.deepStrictEqual(first, {
            status: "suspended",
            checkpoint: { taskType: task.type, taskVersion: task.version, state: { name: "first", count: 1 } }
        });
        assert.deepStrictEqual(second, { status: "completed", result: 2 });
        assert.strictEqual(signals.get("first"), firstController.signal);
        assert.strictEqual(signals.get("second"), secondController.signal);
        assert.notStrictEqual(records.get("first"), records.get("second"));
        assert.deepStrictEqual(records.get("first")?.map((record) => [record.stepCount, record.diagnostic.logs]), [
            [1, ["first"]]
        ]);
        assert.deepStrictEqual(records.get("second")?.map((record) => [record.stepCount, record.diagnostic.logs]), [
            [1, ["second"]], [2, ["second"]]
        ]);
    });

    it("resets diagnostic step counts on each execution of the same engine", async () => {
        const engine = new TaskFlowExecutionEngine("same-engine", metrics);
        const records: IDiagnosticRecord[][] = [];
        const task: ITaskWithCheckpoints<void, number, number> = {
            type: "diagnostic-task",
            version: 1,
            initialize: async () => 0,
            async step(state) {
                return { state: state + 1, done: state + 1 === 2, result: state + 1 };
            },
            async finalize(state, context) {
                if (state === 2 && context.diagnosticRecords) {
                    records.push(context.diagnosticRecords);
                }
            }
        };

        await engine.execute(task, { type: "input", input: undefined }, new AbortController().signal, true);
        await engine.execute(task, { type: "input", input: undefined }, new AbortController().signal, true);

        assert.deepStrictEqual(records.map((run) => run.map(({ id, stepCount: steps }) => ({ id, steps }))), [
            [{ id: "same-engine", steps: 1 }, { id: "same-engine", steps: 2 }],
            [{ id: "same-engine", steps: 1 }, { id: "same-engine", steps: 2 }]
        ]);
    });

    it("generates an id when none is provided", () => {
        assert.match(new TaskFlowExecutionEngine().engineId, /^[0-9a-z]+$/);
    });
});
