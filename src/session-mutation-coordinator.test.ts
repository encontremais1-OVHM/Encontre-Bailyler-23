import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {SessionMutationCoordinator} from "./session-mutation-coordinator.js";

async function fixture(){
  const directory=await mkdtemp(path.join(os.tmpdir(),"encontre-access-coordinator-"));
  const stateFile=path.join(directory,"coordinator.json");
  const create=()=>new SessionMutationCoordinator({
    stateFile,
    minIntervalMs:0,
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
