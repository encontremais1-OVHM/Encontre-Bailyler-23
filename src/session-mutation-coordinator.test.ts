import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {SessionMutationCoordinator} from "./session-mutation-coordinator.js";

async function fixture(minIntervalMs=0){
  const directory=await mkdtemp(path.join(os.tmpdir(),"encontre-access-coordinator-"));
  const stateFile=path.join(directory,"coordinator.json");
  const create=()=>new SessionMutationCoordinator({
    stateFile,
    minIntervalMs,
    rateLimitCooldownMs:60_000,
    maxQueueSize:10,
  });
  return {directory,stateFile,create};
}

test("serializes concurrent session mutations in FIFO order",async()=>{
  const f=await fixture();
  try{
    const coordinator=f.create();
    const order:string[]=[];
    let active=0;
    let maximum=0;
    const operation=(name:string)=>coordinator.run(name,async()=>{
      active+=1;maximum=Math.max(maximum,active);order.push(name+":start");
      await new Promise(resolve=>setTimeout(resolve,20));
      order.push(name+":end");active-=1;
    });
    await Promise.all([operation("one"),operation("two"),operation("three")]);
    assert.equal(maximum,1);
    assert.deepEqual(order,["one:start","one:end","two:start","two:end","three:start","three:end"]);
  }finally{await rm(f.directory,{recursive:true,force:true});}
});

test("persists a manual pause across coordinator restarts",async()=>{
  const f=await fixture();
  try{
    await f.create().setPaused(true,"Manutenção autorizada");
    const restarted=f.create();
    await assert.rejects(restarted.run("blocked",async()=>true),/whatsapp_access_paused/);
  }finally{await rm(f.directory,{recursive:true,force:true});}
});

test("persists the rate-limit circuit breaker across coordinator restarts",async()=>{
  const f=await fixture();
  try{
    await f.create().openCircuit("rate-overlimit");
    const restarted=f.create();
    await assert.rejects(restarted.run("blocked",async()=>true),/whatsapp_circuit_open/);
  }finally{await rm(f.directory,{recursive:true,force:true});}
});


test("allows serialized session recovery while paused and circuit is open",async()=>{
  const f=await fixture();
  try{
    const coordinator=f.create();
    await coordinator.setPaused(true,"Manutenção");
    await coordinator.openCircuit("rate-overlimit");
    const order:string[]=[];
    let active=0;
    let maximum=0;
    const recovery=(name:string)=>coordinator.runRecovery(name,async()=>{
      active+=1;maximum=Math.max(maximum,active);order.push(name+":start");
      await new Promise(resolve=>setTimeout(resolve,10));
      order.push(name+":end");active-=1;
    });
    await Promise.all([recovery("logout"),recovery("fresh-connect")]);
    assert.equal(maximum,1);
    assert.deepEqual(order,["logout:start","logout:end","fresh-connect:start","fresh-connect:end"]);
    await assert.rejects(coordinator.run("normal-add",async()=>true),/whatsapp_access_paused/);
  }finally{await rm(f.directory,{recursive:true,force:true});}
});

test("read-only administrator inspection is serialized but does not wait for mutation cooldown",async()=>{
  const f=await fixture(60_000);
  try{
    const coordinator=f.create();
    await coordinator.run("participant-mutation",async()=>true);
    const started=Date.now();
    const result=await coordinator.runInspection("verify-admin",async()=>"verified");
    assert.equal(result,"verified");
    assert.ok(Date.now()-started<1000,"read-only verification must not wait for the 60s mutation cooldown");
  }finally{await rm(f.directory,{recursive:true,force:true});}
});

test("read-only inspections remain FIFO with participant mutations",async()=>{
  const f=await fixture();
  try{
    const coordinator=f.create();
    const order:string[]=[];
    let mutationStarted!:()=>void;
    const started=new Promise<void>((resolve)=>{mutationStarted=resolve;});
    const first=coordinator.run("mutation",async()=>{order.push("mutation:start");mutationStarted();await new Promise(resolve=>setTimeout(resolve,10));order.push("mutation:end");});
    await started;
    const second=coordinator.runInspection("inspection",async()=>{order.push("inspection");});
    await Promise.all([first,second]);
    assert.deepEqual(order,["mutation:start","mutation:end","inspection"]);
  }finally{await rm(f.directory,{recursive:true,force:true});}
});
