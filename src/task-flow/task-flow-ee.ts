import type { ITaskWithCheckpoints, IStepResult, IExecutionContext, IPerformanceMetrics, IDiagnostic } from "./consumer-interfaces";

export interface IExecutionCheckpoint<TState> {
    taskType: string;
    taskVersion: number;
    state: TState;
}

export type TInputExecutionRequest<TInput> = {
    type: "input";
    input: TInput;
};

export type TCheckpointExecutionRequest<TState> = {
    type: "checkpoint";
    checkpoint: IExecutionCheckpoint<TState>;
};

type TExecutionRequest<TInput, TState> =
    | TInputExecutionRequest<TInput>
    | TCheckpointExecutionRequest<TState>;

export type TCompletedExecutionOutcome<TResult> = {
    status: "completed";
    result: TResult | undefined;
};

export type TSuspendedExecutionOutcome<TState> = {
    status: "suspended";
    checkpoint: IExecutionCheckpoint<TState>;
};

type TExecutionOutcome<TState, TResult> =
    | TCompletedExecutionOutcome<TResult>
    | TSuspendedExecutionOutcome<TState>;

type TTaskInput<T> = T extends ITaskWithCheckpoints<infer TInput, infer _TState, infer _TResult> ? TInput : never;
type TTaskState<T> = T extends ITaskWithCheckpoints<infer _TInput, infer TState, infer _TResult> ? TState : never;
type TTaskResult<T> = T extends ITaskWithCheckpoints<infer _TInput, infer _TState, infer TResult> ? TResult : never;

export class TaskFlowExecutionEngine<TTasks extends { [K in keyof TTasks]: ITaskWithCheckpoints<never, unknown, unknown> } = {}> {
    private readonly tasks = new Map<keyof TTasks & string, unknown>();

    constructor(
        public readonly engineId: string = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER).toString(36),
        private readonly performanceMetrics?: IPerformanceMetrics
    ) { }

    public register<TKey extends keyof TTasks & string>(
        ...[key, task]: TKey extends keyof TTasks & string ? [key: TKey, task: TTasks[TKey]] : never
    ): void {
        if (this.tasks.has(key)) {
            throw new Error(`Task already registered for key: ${key}`);
        }
        this.tasks.set(key, task);
    }

    public unregister<TKey extends keyof TTasks & string>(key: TKey): void {
        if (!this.tasks.delete(key)) {
            throw new Error(`No task registered for key: ${key}`);
        }
    }

    public async registeredExecute<TKey extends keyof TTasks & string>(
        ...[key, request, signal, diagnostics = false]: TKey extends keyof TTasks & string
            ? [
                key: TKey,
                request: TExecutionRequest<TTaskInput<TTasks[TKey]>, TTaskState<TTasks[TKey]>>,
                signal: AbortSignal,
                diagnostics?: boolean
            ]
            : never
    ): Promise<TExecutionOutcome<TTaskState<TTasks[TKey]>, TTaskResult<TTasks[TKey]>>> {
        const registeredTask = this.tasks.get(key);
        if (registeredTask === undefined) {
            throw new Error(`No task registered for key: ${key}`);
        }
        // The map erases the key-to-task relationship enforced by register().
        const task = registeredTask as ITaskWithCheckpoints<
            TTaskInput<TTasks[TKey]>,
            TTaskState<TTasks[TKey]>,
            TTaskResult<TTasks[TKey]>
        >;
        return this.execute(task, request, signal, diagnostics);
    }

    public async execute<TInput, TState, TResult>(
        task: ITaskWithCheckpoints<TInput, TState, TResult>,
        request: TExecutionRequest<TInput, TState>,
        remoteAbortSignal: AbortSignal,
        diagnostics = false
    ): Promise<TExecutionOutcome<TState, TResult>> {

        if (diagnostics && !this.performanceMetrics) {
            throw new Error("Performance metrics provider is required when diagnostics are enabled");
        }

        let state: TState;
        let steps = 0;

        if (request.type === "checkpoint") {
            const checkpoint = request.checkpoint;
            if (checkpoint.taskType !== task.type || checkpoint.taskVersion !== task.version) {
                throw new Error(`Incompatible checkpoint, task type: ${task.type}, task version: ${task.version}, checkpoint type: ${checkpoint.taskType}, checkpoint version: ${checkpoint.taskVersion}`);
            }
            state = checkpoint.state;
        } else {
            if (typeof task.initialize !== "function") {
                throw new Error("Task initialization is required for input execution");
            }
            state = await task.initialize(request.input);
        }

        const context: IExecutionContext = {
            signal: remoteAbortSignal,
            ...(diagnostics ? { diagnosticRecords: [] } : {})
        };

        while (remoteAbortSignal.aborted === false) {

            let stepResult: IStepResult<TState, TResult>;
            if (context.diagnosticRecords !== undefined && this.performanceMetrics) {
                const diagnostic: IDiagnostic = { metric: new Map(), logs: [] };
                const startedAt = this.performanceMetrics.now();
                const cpuAtStart = this.performanceMetrics.cpuUsage();
                const heapAtStart = this.performanceMetrics.memoryUsage().heapUsed;
                try {
                    stepResult = await task.step(state, context, diagnostic);
                } finally {
                    const elapsedTime = this.performanceMetrics.now() - startedAt;
                    const cpuDelta = this.performanceMetrics.cpuUsage(cpuAtStart);
                    const heapAtEnd = this.performanceMetrics.memoryUsage().heapUsed;
                    context.diagnosticRecords.push({
                        id: this.engineId,
                        stepCount: ++steps,
                        elapsedTimeInMillis: elapsedTime,
                        userCpuInPercentage: elapsedTime === 0
                            ? 0
                            : (cpuDelta.user / (elapsedTime * 1000)) * 100,
                        systemCpuInPercentage: elapsedTime === 0
                            ? 0
                            : (cpuDelta.system / (elapsedTime * 1000)) * 100,
                        deltaMemoryInBytes: heapAtEnd - heapAtStart,
                        diagnostic
                    });
                }
            } else {
                stepResult = await task.step(state, context);
            }
            state = stepResult.state;
            if (stepResult.done) {
                await task.finalize?.(state, context);
                return {
                    status: "completed",
                    result: stepResult.result
                };
            }
        }

        await task.finalize?.(state, context);
        return {
            status: "suspended",
            checkpoint: {
                taskType: task.type,
                taskVersion: task.version,
                state
            }
        };
    }
}