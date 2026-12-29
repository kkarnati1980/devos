// Compiled, never run (test/run-engine-port.test.mjs): the port's shapes and the real package's are the same types.
import type * as Real from "@devos/run-engine";
import type * as Port from "../../src/run-engine-port.js";

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Flat<T> = { [K in keyof T]: T[K] };
const same = <T extends true>(_: T): void => {};

same<Same<Port.RunEventType, Real.RunEventType>>(true);
same<Same<Port.RunErrorType, Real.RunErrorType>>(true);
same<Same<Port.RunStatus, Real.RunStatus>>(true);
same<Same<Port.ClaimResult, Real.ClaimResult>>(true);
same<Same<Flat<Port.RunEvent>, Flat<Real.RunEvent>>>(true);
same<Same<Flat<Port.ClaimOwner>, Flat<Real.ClaimOwner>>>(true);
same<Same<Flat<Port.CodexPrice>, Flat<Real.CodexPrice>>>(true);
same<Same<Flat<Port.RunRow>, Flat<Real.RunRow>>>(true);
same<Same<Flat<Port.RunOutcome>, Flat<Real.RunOutcome>>>(true);
same<Same<Flat<Port.TurnUsage>, Flat<Real.TurnUsage>>>(true);
same<Same<Flat<Port.CostRow>, Flat<Real.CostRow>>>(true);
same<Same<Flat<Port.KeyedJob<{ a: 1 }>>, Flat<Real.KeyedJob<{ a: 1 }>>>>(true);
same<Same<Port.Delivered, Real.Delivered>>(true);
same<Same<Flat<Port.DeadLetter>, Flat<Real.DeadLetter>>>(true);
// The real store can be given to the review run.
export const store = (s: Real.RunStore): Port.RunStore => s;
// The real settle function can be given to the job handler.
export const settle: (o: Port.RunOutcome) => unknown = (o: Port.RunOutcome) => real.settleOutcome(o);
declare const real: Pick<typeof Real, "settleOutcome">;
