// M3.1-c3-a-1 (DEVOS-302) design note "One way to end before the start": every pre-start ending is built by one function and claims the row.
import { test } from "node:test"; import assert from "node:assert/strict";
import { MemoryRunStore, RunEngine } from "../dist/index.js";
const row=(o={})=>({id:"r1",taskId:"t",projectId:"p1",role:"builder",model:"m",attempt:1,status:"queued",maxTurns:9,maxSeconds:5,maxCostUsd:1,turns:0,...o});
const mk=async(o)=>{const s=new MemoryRunStore();s.runs.set("r1",row({status:"running",...o}));await s.appendEvent({runId:"r1",seq:1,ts:0,type:"status",payload:{state:"started"}});return s;};
const ad=()=>({name:"claude-agent-sdk",started:0,cancels:0,async start(){this.started++;},async *events(){},async cancel(){this.cancels++;},async result(){return null;}});
const pol=(d,rel)=>({async decide(){return d;},async reconcile(){},async release(){await rel?.();}});
const allow={outcome:"allow",enforcedOutcome:"allow",reservationId:"res"};
const last=(s)=>s.events.filter(e=>e.type==="error").map(e=>e.payload.status);
for (const at of ["ending checkpoint","settle"]) test("timeout before start, stop at "+at, async()=>{
  const s=await mk(); const a=ad(); let clock=1e6;
  const stop=()=>s.cancelProjectRuns("p1","project-archived");
  const ap=s.appendEvent.bind(s); s.appendEvent=async e=>{await ap(e); if(/started|resumed/.test(e.payload.state)) clock+=6000;};
  if(at!=="settle"){const sv=s.saveCheckpoint.bind(s); s.saveCheckpoint=async(i,q,d)=>{await sv(i,q,d); if(d.state.ending?.step==="settle") await stop();};}
  const out=await new RunEngine({store:s,policy:pol(allow,at==="settle"?stop:null),adapterFor:()=>a,now:()=>clock}).execute({runId:"r1",provider:"anthropic",prompt:"x",cwd:"."});
  assert.deepEqual([out.status,out.errorType,s.runs.get("r1").status,last(s),s.errors.map(e=>e.type),a.started,a.cancels],["cancelled","cancelled","cancelled",["cancelled"],["cancelled"],0,1]);
});
test("stage written, row still open: budget deny is the stop", async()=>{
  const s=await mk(); const a=ad(); const ap=s.appendEvent.bind(s); s.appendEvent=async e=>{await ap(e); if(e.payload.state==="stopped") s.stages.set("p1","archived");};
  const out=await new RunEngine({store:s,policy:pol({outcome:"deny",enforcedOutcome:"deny",reason:"b",stop:"budget_exceeded",reservationId:null}),adapterFor:()=>a}).execute({runId:"r1",provider:"anthropic",prompt:"x",cwd:"."});
  assert.deepEqual([out.status,s.runs.get("r1").status,s.cards.length,s.paused.size,a.cancels],["cancelled","cancelled",0,0,1]);
});
test("stop during the paused read", async()=>{
  const s=await mk(); const a=ad(); s.isProjectPaused=async()=>{await s.cancelProjectRuns("p1","x");return true;};
  const out=await new RunEngine({store:s,policy:pol(allow),adapterFor:()=>a}).execute({runId:"r1",provider:"anthropic",prompt:"x",cwd:"."});
  assert.deepEqual([out.status,last(s),a.cancels],["cancelled",["cancelled"],1]);
});
// DEVOS-302 v4 (DEADLOCKS, Codex PR547-r3): a failed or limit_hit ending keeps the old order, so a crash after recordError leaves the row open.
for (const [name,dec] of [["budget deny",{outcome:"deny",enforcedOutcome:"deny",reason:"b",stop:"budget_exceeded",reservationId:null}],["policy deny",{outcome:"deny",enforcedOutcome:"deny",reason:"p",reservationId:null}]]) test("crash between recordError and finishRun leaves the row open ("+name+")", async()=>{
  const s=await mk(); const a=ad(); const order=[];
  const fo=s.finishOpenRun.bind(s); s.finishOpenRun=async(...x)=>{order.push("finishOpenRun");return fo(...x);};
  const re=s.recordError.bind(s); s.recordError=async(...x)=>{order.push("recordError");return re(...x);};
  s.finishRun=async()=>{throw new Error("crash");};
  await assert.rejects(new RunEngine({store:s,policy:pol(dec),adapterFor:()=>a}).execute({runId:"r1",provider:"anthropic",prompt:"x",cwd:"."}),/crash/);
  assert.deepEqual([s.runs.get("r1").status,order,a.started],["running",["recordError"],0]);
});
test("a stop that came first still wins over a failed ending", async()=>{
  const s=await mk(); const a=ad(); const ap=s.appendEvent.bind(s); s.appendEvent=async e=>{await ap(e); if(e.payload.state==="stopped") s.stages.set("p1","archived");};
  const out=await new RunEngine({store:s,policy:pol({outcome:"deny",enforcedOutcome:"deny",reason:"p",reservationId:null}),adapterFor:()=>a}).execute({runId:"r1",provider:"anthropic",prompt:"x",cwd:"."});
  assert.deepEqual([out.status,s.runs.get("r1").status,s.cards.length],["cancelled","cancelled",0]);
});
