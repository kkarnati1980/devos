// M3.1-c3-a-1 (DEVOS-302) design note: Archive proves ownership (reads only), then cancels runs, then writes.
import { test } from "node:test"; import assert from "node:assert/strict";
import { archiveProject, MemoryTeardownStore } from "../dist/index.js";
const run=async(inspect,archiveFn=async()=>{})=>{const log=[];const store=new MemoryTeardownStore();store.addProject({id:"p",slug:"a",stage:"live"});
 store.activeResources=async()=>[{id:"1",provider:"github",kind:"repo",externalId:"1",name:"n"}];
 const ma=store.markArchived.bind(store);store.markArchived=async(...x)=>{log.push("stage");return ma(...x);};
 const ops=[{provider:"github",kind:"repo",inspect:async()=>{log.push("inspect");return inspect();},remove:async()=>{},archive:async()=>{log.push("write");await archiveFn();}}];
 const err=await archiveProject("p",{store,ops,authorize:async()=>"allow",cancelRuns:async()=>{log.push("cancel");}}).then(()=>null,e=>e.code);return{log,err};};
test("order",async()=>{assert.deepEqual((await run(()=>({owned:true}))).log,["inspect","cancel","write","stage","cancel"]);});
test("mismatch / failed inspect cancels nothing",async()=>{
 assert.deepEqual(await run(()=>({owned:false})),{log:["inspect"],err:"ownership_mismatch"});
 assert.deepEqual(await run(()=>{throw new Error("x");}),{log:["inspect"],err:"provider_error"});});
test("a failed provider write leaves the runs cancelled and the project unarchived",async()=>{
 assert.deepEqual(await run(()=>({owned:true}),async()=>{throw new Error("boom");}),{log:["inspect","cancel","write"],err:"provider_error"});});
