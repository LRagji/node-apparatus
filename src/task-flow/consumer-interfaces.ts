export interface IPerformanceMetrics {
    /** Monotonic time in milliseconds. */
    now(): number;
    /** Process CPU usage in microseconds, or the difference from a previous reading. */
    cpuUsage(previous?: { user: number; system: number }): { user: number; system: number };
    /** Current heap usage in bytes. */
    memoryUsage(): { heapUsed: number };
}

export interface IDiagnostic {
    metric: Map<string, number>;
    logs: string[];
}

export interface IDiagnosticRecord {
    /** Engine ID shared by the steps in this execution. */
    id: string;
    /** Number of steps executed in this execute() call, including this step. */
    stepCount: number;
    /** Wall-clock time spent in the step, in milliseconds. */
    elapsedTimeInMillis: number;
    /** Process CPU time divided by wall-clock step time, as a percentage of one core. */
    userCpuInPercentage: number;
    /** Process system CPU time divided by wall-clock step time, as a percentage of one core. */
    systemCpuInPercentage: number;
    /** Delta heap usage at the start and end of the step, in bytes. */
    deltaMemoryInBytes: number;
    /** Metrics and logs supplied by the step. */
    diagnostic: IDiagnostic;
}

export interface IExecutionContext {
    /**
     * Abort signal that can be used to cancel the execution.
     */
    readonly signal: AbortSignal;
    /**
     * Diagnostic records collected during the execution of each step.
     */
    readonly diagnosticRecords?: IDiagnosticRecord[];
}

export interface IStepResult<TState, TResult> {
    /**
     * The updated state after the step execution.
     */
    state: TState;
    /**
     * Indicates whether the step has completed the task.
     */
    done: boolean;
    /**
     * The result produced by the step, if any.
     */
    result?: TResult;
}

export interface ITaskWithCheckpoints<TInput, TState, TResult> {
    readonly type: string;
    readonly version: number;

    initialize?(input: TInput): Promise<TState>;

    step(
        state: Readonly<TState>,
        context: IExecutionContext,
        diagnostic?: IDiagnostic
    ): Promise<IStepResult<TState, TResult>>;

    finalize?(state: Readonly<TState>, context: IExecutionContext): Promise<void>;
}