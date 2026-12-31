/**
 * Example demonstrating a simple time-bound abort for a long-running counter task within a specified time budget.
 */

import process = require("node:process");
import { setTimeout as delay } from 'node:timers/promises';
import {
    TaskFlowExecutionEngine,
    TInputExecutionRequest,
    TCheckpointExecutionRequest,
    type IDiagnostic,
    type IExecutionContext,
    type ITaskWithCheckpoints,
    type TCompletedExecutionOutcome,
    type TSuspendedExecutionOutcome
} from "../index.js";

/** This is the state value for the long-running counter task. */
interface ICounterStateValue {
    remaining: number;
}

/** This is the long-running counter task implementation. */
class LongRunningCounterFunction implements ITaskWithCheckpoints<number, ICounterStateValue, number> {
    readonly type = "long-running-counter-function";
    readonly version = 1;

    async initialize(input: number): Promise<ICounterStateValue> {
        return { remaining: input };
    }

    async step(state: Readonly<ICounterStateValue>, _context: IExecutionContext, diagnostic?: IDiagnostic) {
        await delay(100);// Simulate work
        const remaining = state.remaining - 1;
        return {
            state: { remaining },
            done: remaining === 0,
            result: remaining
        };
    }
}

async function runExample(): Promise<void> {
    const budgetMs = 200;

    const stepFunction = new LongRunningCounterFunction();// Step function instance for the long-running counter task
    const engine = new TaskFlowExecutionEngine("Execution-Engine-1"); // Execution engine instance for running tasks


    //Time-bound executions
    let executionCounter = 1;
    let outcome: TCompletedExecutionOutcome<number> | TSuspendedExecutionOutcome<ICounterStateValue>;;
    let functionParameter: TInputExecutionRequest<number> | TCheckpointExecutionRequest<ICounterStateValue>;
    do {
        if (outcome !== undefined && outcome != null) {
            functionParameter = { type: "checkpoint", checkpoint: (outcome as TSuspendedExecutionOutcome<ICounterStateValue>).checkpoint } as TCheckpointExecutionRequest<ICounterStateValue>;
        }
        else {
            functionParameter = { type: "input", input: 20 } as TInputExecutionRequest<number>;
        }
        let remoteSignal = AbortSignal.timeout(budgetMs);//Remote control for time budgeting
        outcome = await engine.execute(stepFunction, functionParameter, remoteSignal);
        executionCounter++;
        console.log(`Execution${executionCounter}(${outcome.status}) outcome within budget time(${budgetMs} ms):`, outcome);// Log the second execution outcome within the specified budget time
    }
    while (outcome.status === "suspended")
}

runExample().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
