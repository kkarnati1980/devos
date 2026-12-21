// Compiled by test/selector-port.test.mjs: src/selector-port.ts has the types of @devos/selector.
import type * as Real from "@devos/selector";
import type * as Port from "../../src/selector-port.js";

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Flat<T> = { [K in keyof T]: T[K] };
const same = <T extends true>(_: T): void => {};
same<Same<Flat<Port.CallCosts>, Flat<Real.CallCosts>>>(true);
same<Same<Flat<Port.ModelCall>, Flat<Real.ModelCall>>>(true);
same<Same<Flat<Port.ModelAnswer>, Flat<Real.ModelAnswer>>>(true);
// Our calls can be given to the driver.
export const ask = (a: Port.AskModel): Real.AskModel => a;
same<Same<Flat<Port.SelectedRow>, Flat<Real.SelectedRow>>>(true);
same<Same<Flat<Port.UnselectedRow>, Flat<Real.UnselectedRow>>>(true);
export const outcome = (r: Real.SelectResult): Port.SelectionOutcome => r;
export const module = (m: typeof Real): Port.SelectorModule => m;
export const reader = (r: Port.ReviewReader): Real.ReviewReader => r;
same<Same<Flat<Port.KkInstruction>, Flat<Real.KkInstruction>>>(true);
export const detector = (m: typeof Real): Port.DetectorModule => m;
same<Same<Flat<Port.SignalHit>, Flat<Real.Hit>>>(true);
