import "dotenv/config";
import crypto,{createHmac,timingSafeEqual} from "node:crypto";
import path from "node:path";
import express,{type Request,type Response,type NextFunction} from "express";
import helmet from "helmet";
import QRCode from "qrcode";
import {createClient} from "@supabase/supabase-js";
import {z} from "zod";
import {connect,status,currentQr,currentPairingCode,pairing,logout,disconnectPreservingCredentials,getCommunity,isSelfAdmin,isSelfOwner,participantAction,listCommunities,groupParticipants,groupParticipantAction,groupInviteLink,groupProfilePicture,sendTextMessage,inspectCommunityDiscovery,resolveWhatsAppPhoneNumber} from "./whatsapp.js";
import {SessionMutationCoordinator} from "./session-mutation-coordinator.js";
import {AccessOperationWorker} from "./access-operation-worker.js";
import {AccessOperationScheduler} from "./access-operation-scheduler.js";

const env=z.object({
  PORT:z.coerce.number().int().positive().default(8080),
  SERVICE_API_KEY:z.string().min(32),
  AUTH_DIR:z.string().default("/data/whatsapp-auth"),
  COMMUNITY_JID:z.string().regex(/^\d+(?:-\d+)?@g\.us$/),
  SUPABASE_URL:z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY:z.string().min(1),
  WHATSAPP_MUTATION_COOLDOWN_MS:z.coerce.number().int().min(0).max(3600000).default(30000),
  WHATSAPP_RATE_LIMIT_COOLDOWN_MS:z.coerce.number().int().min(60000).max(86400000).default(21600000),
  WHATSAPP_MUTATION_QUEUE_MAX:z.coerce.number().int().min(1).max(500).default(100),
  ACCESS_WORKER_ENABLED:z.enum(["true","false"]).default("false").transform(value=>value==="true"),
  WHATSAPP_CONNECTION_ENABLED:z.enum(["true","false"]).default("false").transform(value=>value==="true"),
  ACCESS_WORKER_POLL_INTERVAL_MS:z.coerce.number().int().min(1000).max(60000).default(10000),
  ACCESS_WORKER_LEASE_SECONDS:z.coerce.number().int().min(30).max(900).default(180),
}).parse(process.env);
const db=createClient(env.SUPABASE_URL,env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
type RawBodyRequest=Request&{rawBody?:Buffer};
const app=express();app.disable("x-powered-by");app.use(helmet());app.use(express.json({limit:"256kb",verify:(req,_res,buffer)=>{(req as RawBodyRequest).rawBody=Buffer.from(buffer);}}));
const mutationCoordinator=new SessionMutationCoordinator({
  stateFile:path.join(env.AUTH_DIR,"access-orchestrator.json"),
  minIntervalMs:env.WHATSAPP_MUTATION_COOLDOWN_MS,
  rateLimitCooldownMs:env.WHATSAPP_RATE_LIMIT_COOLDOWN_MS,
  maxQueueSize:env.WHATSAPP_MUTATION_QUEUE_MAX,
});
const runSessionMutation=<T>(label:string,task:()=>Promise<T>)=>mutationCoordinator.run(label,task);
const runSessionRecovery=<T>(label:string,task:()=>Promise<T>)=>mutationCoordinator.runRecovery(label,task);
const accessWorker=new AccessOperationWorker({db,coordinator:mutationCoordinator,port:env.PORT,leaseSeconds:env.ACCESS_WORKER_LEASE_SECONDS});
const accessScheduler=new AccessOperationScheduler(accessWorker,env.ACCESS_WORKER_POLL_INTERVAL_MS);

// One active Baileys socket at a time, with independent persisted auth folders
// for every administrator profile. Switching profiles never deletes credentials.
let activeConnectionId:string|null=null;
let activeCommunityJid:string|null=null;

async function loadWhatsAppConnection(id:string){
  const {data,error}=await db.from("whatsapp_connections")
    .select("id,community_id,name,provider,connection_status,session_reference,phone_e164,is_selected,is_admin_verified")
    .eq("id",id).maybeSingle();
  if(error)throw error;
  if(!data)throw new Error("WhatsApp connection profile not found");
  if(data.provider!=="baileys")throw new Error("Unsupported WhatsApp connection provider");
  return data;
}
async function loadConnectionCommunityJid(communityId:string){
  const {data,error}=await db.from("whatsapp_groups")
    .select("id,external_group_id,community_id")
    .eq("community_id",communityId).eq("group_type","community")
    .eq("is_active",true).eq("sync_status","synced").maybeSingle();
  if(error)throw error;
  if(!data?.external_group_id)throw new Error("No active synchronized WhatsApp Community is configured for this connection");
  return String(data.external_group_id);
}
async function connectionAuthDir(connection:any){
  let reference=String(connection.session_reference||"");
  if(!reference){
    reference=crypto.randomUUID();
    const {error}=await db.from("whatsapp_connections").update({session_reference:reference,updated_at:new Date().toISOString()}).eq("id",connection.id);
    if(error)throw error;
  }
  if(reference==="legacy-root")return path.resolve(env.AUTH_DIR);
  if(!/^[0-9a-f-]{36}$/i.test(reference))throw new Error("Invalid WhatsApp session reference");
  return path.resolve(env.AUTH_DIR,"sessions",reference);
}
function connectionOptions(connectionId:string,authDir:string){
  return {
    authDir,
    onEvent:async(type:string,payload:any)=>{
      if(type==="connection.open"||type==="connection.close"){
        try{await persistWhatsAppConnectionState(connectionId,type,payload);}
        catch(error){console.error("WhatsApp connection state persistence failed",error);}
      }
      if(type==="group.participants.update"){
        try{await forwardParticipantEvents(payload);}
        catch(error){console.error("Supabase participant event forwarding failed",error);}
      }
    },
  };
}
if(env.WHATSAPP_CONNECTION_ENABLED){
  void restoreSelectedConnection().catch(error=>console.error("Selected WhatsApp administrator session restore failed",error));
}else{
  console.warn("WhatsApp connection disabled by WHATSAPP_CONNECTION_ENABLED=false; no Baileys socket will be opened.");
}

app.get("/health",async(_req,res)=>res.json({ok:true,service:"encontre-mais-community-whatsapp-api",provider:"baileys-whatsapp-web",whatsapp:{state:status().state,connected:status().connected},orchestrator:await mutationCoordinator.readStatus()}));
app.get("/v1/session",...secure,(_req,res)=>res.json({ok:true,data:{...status(),qrAvailable:Boolean(currentQr()),pairingCodeAvailable:Boolean(currentPairingCode())}}));
app.get("/v1/access/orchestrator",...secure,async(_req,res)=>res.json({ok:true,data:await mutationCoordinator.readStatus()}));
app.get("/v1/access/worker",...secure,(_req,res)=>res.json({ok:true,data:{...accessWorker.status(),scheduler:accessScheduler.status(),enabled:env.ACCESS_WORKER_ENABLED}}));
app.post("/v1/access/orchestrator/pause",...secure,async(req,res)=>{
  const parsed=z.object({paused:z.boolean(),reason:z.string().max(300).optional()}).safeParse(req.body);
  if(!parsed.success){res.status(400).json({ok:false,error:"invalid_orchestrator_control"});return;}
  try{
    const data=await mutationCoordinator.setPaused(parsed.data.paused,parsed.data.reason);
    res.json({ok:true,data});
  }catch(error){
    res.status(500).json({ok:false,error:"orchestrator_control_failed",message:error instanceof Error?error.message:"Unknown error"});
  }
});
app.post("/v1/session/connect",...secure,async(_req,res)=>{
  if(!env.WHATSAPP_CONNECTION_ENABLED){res.status(423).json({ok:false,error:"whatsapp_connection_paused",message:"A ligação WhatsApp está suspensa por segurança. Aguarde a revisão da conta e a autorização do Superadmin."});return;}
  try{
    // A rejected (401/403) stored session must be recoverable even if normal
    // access mutations are paused or the rate-limit circuit is open.
    const run=status().state==="logged_out"?runSessionRecovery:runSessionMutation;
    await run("session.connect",()=>connect());
    res.status(202).json({ok:true,data:status()});
  }catch(e){res.status(500).json({ok:false,error:"connect_failed",message:e instanceof Error?e.message:"Unknown error"});}
});
app.get("/v1/session/qr",...secure,async(_req,res)=>{
  const qr=currentQr();if(!qr){res.status(404).json({ok:false,error:"qr_not_available",data:status()});return;}
  res.json({ok:true,data:{qr,qrDataUrl:await QRCode.toDataURL(qr),expiresInSeconds:60}});
});
app.post("/v1/session/pairing-code",...secure,async(req,res)=>{
  if(!env.WHATSAPP_CONNECTION_ENABLED){res.status(423).json({ok:false,error:"whatsapp_connection_paused",message:"A ligação WhatsApp está suspensa por segurança. Aguarde a revisão da conta e a autorização do Superadmin."});return;}
  const parsed=z.object({phoneNumber:z.string().regex(/^\+?[1-9]\d{7,14}$/)}).safeParse(req.body);
  if(!parsed.success){res.status(400).json({ok:false,error:"invalid_phone_number"});return;}
  try{res.json({ok:true,data:{pairingCode:await runSessionMutation("session.pairing-code",()=>pairing(parsed.data.phoneNumber.replace(/\D/g,"")))}});}
  catch(e){res.status(409).json({ok:false,error:"pairing_code_failed",message:e instanceof Error?e.message:"Unknown error"});}
});
app.post("/v1/session/logout",...secure,async(_req,res)=>{
  try{
    // Logout is the emergency escape hatch: it must work even when the
    // coordinator is paused/open, while remaining serialized with other writes.
    await runSessionRecovery("session.logout",()=>logout());
    res.json({ok:true,data:status()});
  }catch(e){res.status(500).json({ok:false,error:"logout_failed",message:e instanceof Error?e.message:"Unknown error"});}
});
app.get("/v1/community/diagnostics",...secure,async(_req,res)=>{
  try{res.json({ok:true,data:await inspectCommunityDiscovery(env.COMMUNITY_JID)});}
  catch(e){res.status(502).json({ok:false,error:"community_diagnostics_failed",message:e instanceof Error?e.message:"Unknown error"});}
});
app.get("/v1/community",...secure,async(_req,res)=>{
  try{
    const c=await getCommunity(env.COMMUNITY_JID);
    const isOwner=await isSelfOwner(c.owner,c.ownerPn);
    const isAdmin=await isSelfAdmin(c.participants,c.owner,c.ownerPn);
    if(isAdmin===null)throw new Error("Community permissions could not be verified because the connected account PN/LID identity could not be matched to the WhatsApp participant list or owner metadata");
    res.json({ok:true,data:{id:c.id,subject:c.subject,isCommunity:c.isCommunity,participantCount:c.participants.length,connectedAccount:status().phone,isOwner,accountRole:isOwner?"owner":isAdmin?"admin":"member",isAdmin,adminStatus:isAdmin?"admin":"not_admin"}});
  }catch(e){
    const statusCode=(e as any)?.output?.statusCode??(e as any)?.statusCode;
    res.status(statusCode===403?403:502).json({ok:false,error:"community_unavailable",message:e instanceof Error?e.message:"Unknown error"});
  }
});
app.get("/v1/communities",...secure,async(_req,res)=>{
  try{res.json({ok:true,data:{communities:await listCommunities(env.COMMUNITY_JID)}});}
  catch(e){res.status(502).json({ok:false,error:"communities_unavailable",message:e instanceof Error?e.message:"Unknown error"});}
});
app.get("/v1/groups/:jid/participants",...secure,async(req,res)=>{
  try{res.json({ok:true,data:{participants:await groupParticipants(String(req.params.jid),env.COMMUNITY_JID)}});}
  catch(e){res.status(502).json({ok:false,error:"participants_unavailable",message:e instanceof Error?e.message:"Unknown error"});}
});
for(const action of ["add","remove"] as const){
  app.post("/v1/groups/:jid/participants/"+action,...secure,async(req,res)=>{
    const parsed=participantBody.safeParse(req.body);
    if(!parsed.success){res.status(400).json({ok:false,error:"invalid_phone_number"});return;}
    try{
      const result=await runSessionMutation("group."+action+":"+String(req.params.jid),()=>groupParticipantAction(String(req.params.jid),parsed.data.phoneNumber,action,env.COMMUNITY_JID));
      res.status(result.status==="request_submitted"?202:200).json({ok:true,data:result,confirmation:"A resposta da operação não é prova de alteração de participação. Aguarde o evento real do WhatsApp ou reconcilie a lista de participantes."});
    }catch(e){res.status(502).json({ok:false,error:"group_participant_operation_failed",message:e instanceof Error?e.message:"Unknown error"});}
  });
}
app.get("/v1/groups/:jid/invite-link",...secure,async(req,res)=>{
  try{res.json({ok:true,data:{inviteLink:await groupInviteLink(String(req.params.jid))}});}
  catch(e){res.status(502).json({ok:false,error:"invite_link_unavailable",message:e instanceof Error?e.message:"Unknown error"});}
});
app.get("/v1/groups/:jid/profile-picture",...secure,async(req,res)=>{
  try{res.json({ok:true,data:{profilePictureUrl:await groupProfilePicture(String(req.params.jid))}});}
  catch(e){res.status(502).json({ok:false,error:"profile_picture_unavailable",message:e instanceof Error?e.message:"Unknown error"});}
});
app.post("/v1/messages/send",...secure,async(req,res)=>{
  const parsed=z.object({phoneNumber:z.string().regex(/^\+?[1-9]\d{7,14}$/),message:z.string().min(1).max(4000)}).safeParse(req.body);
  if(!parsed.success){res.status(400).json({ok:false,error:"invalid_message_request"});return;}
  try{res.json({ok:true,data:await runSessionMutation("message.send:"+parsed.data.phoneNumber,()=>sendTextMessage(parsed.data.phoneNumber,parsed.data.message))});}
  catch(e){res.status(502).json({ok:false,error:"message_send_failed",message:e instanceof Error?e.message:"Unknown error"});}
});
const participantBody=z.object({phoneNumber:z.string().regex(/^\+?[1-9]\d{7,14}$/)});
app.post("/v1/community/participants/add",...secure,async(req,res)=>{
  const parsed=participantBody.safeParse(req.body);if(!parsed.success){res.status(400).json({ok:false,error:"invalid_phone_number"});return;}
  try{const result=await runSessionMutation("community.add:"+parsed.data.phoneNumber,()=>participantAction(env.COMMUNITY_JID,parsed.data.phoneNumber,"add"));res.status(result.status==="request_submitted"?202:200).json({ok:true,data:result,confirmation:"A resposta da operação não é prova de adesão. Aguarde group.participants.update e reconcilie o membro no Supabase."});}
  catch(e){res.status(502).json({ok:false,error:"community_add_failed",message:e instanceof Error?e.message:"Unknown error"});}
});
app.post("/v1/community/participants/remove",...secure,async(req,res)=>{
  const parsed=participantBody.safeParse(req.body);if(!parsed.success){res.status(400).json({ok:false,error:"invalid_phone_number"});return;}
  try{const result=await runSessionMutation("community.remove:"+parsed.data.phoneNumber,()=>participantAction(env.COMMUNITY_JID,parsed.data.phoneNumber,"remove"));res.status(result.status==="request_submitted"?202:200).json({ok:true,data:result,confirmation:"A resposta da operação não é prova de remoção. Aguarde group.participants.update e reconcilie o estado."});}
  catch(e){res.status(502).json({ok:false,error:"community_remove_failed",message:e instanceof Error?e.message:"Unknown error"});}
});
app.use((err:unknown,_req:Request,res:Response,_next:NextFunction)=>{console.error("Unhandled API error",err);res.status(500).json({ok:false,error:"internal_error"});});
const server=app.listen(env.PORT,"0.0.0.0",()=>{
  console.log("Encontre Mais community API listening on "+env.PORT);
  if(env.ACCESS_WORKER_ENABLED){accessScheduler.start();console.log("Encontre+ Supabase access worker enabled",{pollIntervalMs:env.ACCESS_WORKER_POLL_INTERVAL_MS});}
  else console.log("Encontre+ Supabase access worker disabled; enable ACCESS_WORKER_ENABLED=true only after the database migration is deployed.");
});
const shutdown=async(signal:string)=>{
  console.log("Received "+signal+"; stopping Encontre+ access worker.");
  await accessScheduler.stop();
  server.close(()=>process.exit(0));
  setTimeout(()=>process.exit(1),10000).unref();
};
process.once("SIGTERM",()=>void shutdown("SIGTERM"));
process.once("SIGINT",()=>void shutdown("SIGINT"));
