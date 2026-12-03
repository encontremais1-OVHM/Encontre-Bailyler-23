import "dotenv/config";
import crypto,{createHmac,timingSafeEqual} from "node:crypto";
import path from "node:path";
import express,{type Request,type Response,type NextFunction} from "express";
import helmet from "helmet";
import QRCode from "qrcode";
import {createClient} from "@supabase/supabase-js";
import {z} from "zod";
import {connect,status,currentQr,currentPairingCode,pairing,logout,disconnectPreservingCredentials,getCommunity,isSelfAdmin,isSelfOwner,participantAction,listCommunities,groupDiagnostics,groupParticipants,groupParticipantAction,groupInviteLink,groupProfilePicture,sendTextMessage,inspectCommunityDiscovery,resolveWhatsAppPhoneNumber} from "./whatsapp.js";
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
const runSessionInspection=<T>(label:string,task:()=>Promise<T>)=>mutationCoordinator.runInspection(label,task);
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
async function persistWhatsAppConnectionState(connectionId:string,type:string,payload:any){
  const now=new Date().toISOString();
  const connected=type==="connection.open";
  const statusCode=Number(payload?.statusCode??0);
  const state=connected?"connected":payload?.state==="logged_out"||statusCode===401||statusCode===403?"error":"disconnected";
  const patch:any=connected
    ? {connection_status:"connected",phone_e164:String(payload?.phone||"").replace(/\\D/g,"")||null,last_connected_at:now,last_error:null,is_admin_verified:false,admin_verified_at:null,updated_at:now}
    : {connection_status:state,last_disconnected_at:now,last_error:payload?.error||null,is_admin_verified:false,admin_verified_at:null,updated_at:now};
  const {error}=await db.from("whatsapp_connections").update(patch).eq("id",connectionId);
  if(error)throw error;
  console.info("WhatsApp connection state persisted",{connectionId,state,reason:payload?.reason||null,statusCode:statusCode||null});
}
async function activateConnectionProfile(connectionId:string){
  if(!env.WHATSAPP_CONNECTION_ENABLED)throw new Error("WhatsApp connection is disabled by WHATSAPP_CONNECTION_ENABLED");
  const connection=await loadWhatsAppConnection(connectionId);
  const communityJid=await loadConnectionCommunityJid(connection.community_id);
  // Idempotent connect: do not reset a live selected profile to "connecting"
  // or erase its admin verification when the user clicks the button again.
  if(activeConnectionId===connectionId){
    if(status().connected){
      const {error}=await db.from("whatsapp_connections").update({
        is_selected:true,connection_status:"connected",last_error:null,updated_at:new Date().toISOString(),
      }).eq("id",connectionId);
      if(error)throw error;
      activeCommunityJid=communityJid;
      return status();
    }
    if(status().state==="connecting"||status().state==="qr"){
      activeCommunityJid=communityJid;
      return status();
    }
  }
  if(activeConnectionId!==connectionId&&status().state!=="disconnected"){
    await disconnectPreservingCredentials();
  }
  const authDir=await connectionAuthDir(connection);
  const now=new Date().toISOString();
  const {error:clearError}=await db.from("whatsapp_connections")
    .update({is_selected:false,updated_at:now}).eq("is_selected",true);
  if(clearError)throw clearError;
  const {error:selectError}=await db.from("whatsapp_connections")
    .update({is_selected:true,connection_status:"connecting",is_admin_verified:false,admin_verified_at:null,last_error:null,updated_at:now})
    .eq("id",connectionId);
  if(selectError)throw selectError;
  const {error:groupsError}=await db.from("whatsapp_groups")
    .update({whatsapp_connection_id:connectionId,updated_at:now})
    .eq("community_id",connection.community_id).eq("is_active",true);
  if(groupsError)throw groupsError;
  activeConnectionId=connectionId;
  activeCommunityJid=communityJid;
  await connect(connectionOptions(connectionId,authDir));
  return status();
}
async function restoreSelectedConnection(){
  const {data,error}=await db.from("whatsapp_connections")
    .select("id,community_id,connection_status")
    .eq("is_selected",true).maybeSingle();
  if(error)throw error;
  if(!data||data.connection_status==="error")return;
  const communityJid=await loadConnectionCommunityJid(data.community_id);
  const connection=await loadWhatsAppConnection(data.id);
  const authDir=await connectionAuthDir(connection);
  activeConnectionId=data.id;
  activeCommunityJid=communityJid;
  await connect(connectionOptions(data.id,authDir));
}

function auth(req:Request,res:Response,next:NextFunction){
  const a=Buffer.from(req.header("x-api-key")??"");const b=Buffer.from(env.SERVICE_API_KEY);
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b)){res.status(401).json({ok:false,error:"unauthorized"});return;}next();
}
const secure=[auth];
let webhookSecretPromise:Promise<string>|null=null;
async function webhookSecret(){
  if(!webhookSecretPromise)webhookSecretPromise=(async()=>{
    const {data,error}=await db.rpc("get_whatsapp_webhook_secret");
    if(error||typeof data!=="string"||data.length<32)throw new Error("Supabase WhatsApp webhook secret is unavailable");
    return data;
  })();
  return webhookSecretPromise;
}
app.post("/internal/whatsapp/participants/add",async(req,res)=>{
  try{
    const raw=(req as RawBodyRequest).rawBody;
    const supplied=String(req.header("x-encontre-signature")||"").toLowerCase();
    if(!raw||!/^[a-f0-9]{64}$/.test(supplied)){
      res.status(401).json({ok:false,error:"invalid_internal_signature"});
      return;
    }
    const secret=await webhookSecret();
    const expected=createHmac("sha256",secret).update(raw).digest();
    const actual=Buffer.from(supplied,"hex");
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected)){
      res.status(401).json({ok:false,error:"invalid_internal_signature"});
      return;
    }
    const parsed=z.object({
      event_id:z.string().min(1).max(128),
      operation_id:z.string().uuid(),
      group_id:z.string().endsWith("@g.us"),
      group_type:z.enum(["community","subgroup"]),
      phone:z.string().regex(/^\d{8,15}$/),
    }).safeParse(req.body);
    if(!parsed.success){
      res.status(422).json({ok:false,error:"invalid_internal_access_payload"});
      return;
    }
    const payload=parsed.data;
    const {data:operation,error:operationError}=await db.from("access_operations")
      .select("id,member_id,whatsapp_group_id,operation_type,status,attempts,external_operation_id")
      .eq("id",payload.operation_id).maybeSingle();
    if(operationError)throw operationError;
    if(!operation||operation.operation_type!=="add"||operation.status!=="processing"){
      res.status(409).json({ok:false,error:"access_operation_not_dispatchable"});
      return;
    }
    const [groupResult,memberResult,membershipResult]=await Promise.all([
      db.from("whatsapp_groups").select("id,external_group_id,group_type,is_active,sync_status,community_id,whatsapp_connection_id")
        .eq("id",operation.whatsapp_group_id).maybeSingle(),
      db.from("members").select("id,phone_e164,phone").eq("id",operation.member_id).maybeSingle(),
      db.from("group_memberships").select("id,status")
        .eq("member_id",operation.member_id).eq("whatsapp_group_id",operation.whatsapp_group_id).maybeSingle(),
    ]);
    if(groupResult.error)throw groupResult.error;
    if(memberResult.error)throw memberResult.error;
    if(membershipResult.error)throw membershipResult.error;
    const group=groupResult.data;
    const member=memberResult.data;
    const membership=membershipResult.data;
    if(!group?.whatsapp_connection_id||group.whatsapp_connection_id!==activeConnectionId){
      res.status(503).json({ok:false,error:"whatsapp_admin_connection_not_selected",message:"Selecione e ligue uma conta administradora para esta Comunidade."});
      return;
    }
    const {data:connection,error:connectionError}=await db.from("whatsapp_connections")
      .select("connection_status,is_selected,is_admin_verified")
      .eq("id",group.whatsapp_connection_id).maybeSingle();
    if(connectionError)throw connectionError;
    if(!connection||connection.connection_status!=="connected"||connection.is_selected!==true||connection.is_admin_verified!==true||!status().connected){
      res.status(503).json({ok:false,error:"whatsapp_admin_connection_not_ready",message:"A conta administradora ainda não está ligada e validada. A operação ficará na fila sem consultar o WhatsApp."});
      return;
    }
    const storedPhone=String(member?.phone_e164||member?.phone||"").replace(/\D/g,"");
    if(!group||group.external_group_id!==payload.group_id||group.group_type!==payload.group_type||!group.is_active||
       !member||storedPhone!==payload.phone||!membership||!["pending_invitation","invited","joined"].includes(membership.status)){
      res.status(409).json({ok:false,error:"access_operation_context_mismatch"});
      return;
    }
    if(membership.status==="joined"){
      res.status(200).json({ok:true,data:{status:"already_member",phone:payload.phone,action:"add"}});
      return;
    }
    // An invitation is a one-shot action. Never poll WhatsApp participants to
    // discover whether it was accepted and never resend it automatically.
    const inviteMarker=String((operation as any).external_operation_id||"");
    if(inviteMarker.startsWith("invite-sent:")){
      res.status(202).json({ok:true,data:{status:"invite_pending",phone:payload.phone,action:"add"},confirmation:"Invitation already sent; awaiting the real WhatsApp participant event or an explicit manual reconciliation."});
      return;
    }
    const participantJid=payload.phone+"@s.whatsapp.net";
    try{
      await db.from("audit_logs").insert({
        member_id:operation.member_id,
        action:"whatsapp.access_operation_attempted",
        entity_type:"access_operation",
        entity_id:operation.id,
        new_values:{operation_type:"add",attempt:Number(operation.attempts||0),group_id:group.id,group_type:group.group_type,executor:"railway_session_coordinator"},
      });
    }catch(auditError){console.warn("Could not write WhatsApp access attempt audit log",auditError);}
    const result:any=await runSessionMutation("access.add:"+operation.id,()=>groupParticipantAction(group.external_group_id,payload.phone,"add",String(activeCommunityJid||env.COMMUNITY_JID)));
    if(result.status==="already_member"||result.status==="added_verified"){
      // Membership was verified against fresh WhatsApp metadata. Confirm the
      // Community first, then the announcements group (a linked subgroup).
      const targets=[group.external_group_id];
      if(result.announcementJid&&result.announcementJid!==group.external_group_id)targets.push(result.announcementJid);
      for(const jid of targets)await forwardParticipantEvents({action:"add",id:jid,participants:[participantJid]});
      res.status(200).json({ok:true,data:result,confirmation:"WhatsApp membership verified and reconciled."});
      return;
    }
    if(result.status==="invite_sent"){
      await db.from("access_operations").update({external_operation_id:"invite-sent:"+new Date().toISOString()}).eq("id",operation.id);
      console.info("WhatsApp add blocked by participant privacy; invite sent",{operationId:operation.id,method:result.inviteMethod,whatsappStatus:result.whatsappStatus});
      res.status(202).json({ok:true,data:result,confirmation:"WhatsApp privacy blocked a direct add; an invite was sent to the participant."});
      return;
    }
    res.status(202).json({ok:true,data:result,confirmation:"Request submitted; membership is pending the signed WhatsApp participant event."});
  }catch(error){
    const failure=error as any;
    console.error("Internal WhatsApp access operation failed",{
      errorName:failure?.name??null,
      message:failure?.message??String(error),
      statusCode:failure?.output?.statusCode??failure?.statusCode??null,
      outputPayload:failure?.output?.payload??null,
      stack:failure?.stack??null,
    });
    res.status(502).json({ok:false,error:"internal_whatsapp_access_failed",message:error instanceof Error?error.message:"Unknown error"});
  }
});

app.post("/internal/whatsapp/participants/remove",async(req,res)=>{
  try{
    const raw=(req as RawBodyRequest).rawBody;
    const supplied=String(req.header("x-encontre-signature")||"").toLowerCase();
    if(!raw||!/^[a-f0-9]{64}$/.test(supplied)){res.status(401).json({ok:false,error:"invalid_internal_signature"});return;}
    const secret=await webhookSecret();
    const expected=createHmac("sha256",secret).update(raw).digest();
    const actual=Buffer.from(supplied,"hex");
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected)){res.status(401).json({ok:false,error:"invalid_internal_signature"});return;}
    const parsed=z.object({
      event_id:z.string().min(1).max(128),
      operation_id:z.string().uuid(),
      group_id:z.string().endsWith("@g.us"),
      group_type:z.enum(["community","subgroup"]),
      phone:z.string().regex(/^\d{8,15}$/),
    }).safeParse(req.body);
    if(!parsed.success){res.status(422).json({ok:false,error:"invalid_internal_access_payload"});return;}
    const payload=parsed.data;
    const {data:operation,error:operationError}=await db.from("access_operations")
      .select("id,member_id,whatsapp_group_id,operation_type,status,attempts")
      .eq("id",payload.operation_id).maybeSingle();
    if(operationError)throw operationError;
    if(!operation||operation.operation_type!=="remove"||operation.status!=="processing"){
      res.status(409).json({ok:false,error:"access_operation_not_dispatchable"});return;
    }
    const [groupResult,memberResult,membershipResult]=await Promise.all([
      db.from("whatsapp_groups").select("id,external_group_id,group_type,is_active")
        .eq("id",operation.whatsapp_group_id).maybeSingle(),
      db.from("members").select("id,phone_e164,phone").eq("id",operation.member_id).maybeSingle(),
      db.from("group_memberships").select("id,status")
        .eq("member_id",operation.member_id).eq("whatsapp_group_id",operation.whatsapp_group_id).maybeSingle(),
    ]);
    if(groupResult.error)throw groupResult.error;
    if(memberResult.error)throw memberResult.error;
    if(membershipResult.error)throw membershipResult.error;
    const group=groupResult.data,member=memberResult.data,membership=membershipResult.data;
    const storedPhone=String(member?.phone_e164||member?.phone||"").replace(/\D/g,"");
    if(!group||group.external_group_id!==payload.group_id||group.group_type!==payload.group_type||!group.is_active||
       !member||storedPhone!==payload.phone||!membership||!["removal_pending","joined"].includes(membership.status)){
      res.status(409).json({ok:false,error:"access_operation_context_mismatch"});return;
    }
    const removalAudit=await db.from("audit_logs").insert({
      member_id:operation.member_id,action:"whatsapp.access_operation_attempted",
      entity_type:"access_operation",entity_id:operation.id,
      new_values:{operation_type:"remove",attempt:Number(operation.attempts||0),group_id:group.id,executor:"railway_access_worker"},
    });
    if(removalAudit.error)console.warn("Could not write WhatsApp removal attempt audit log",removalAudit.error);
    const result:any=await runSessionMutation("access.remove:"+operation.id,()=>groupParticipantAction(group.external_group_id,payload.phone,"remove",String(activeCommunityJid||env.COMMUNITY_JID)));
    if(result.status==="not_member"){
      await forwardParticipantEvents({action:"remove",id:group.external_group_id,participants:[payload.phone+"@s.whatsapp.net"]});
      res.status(200).json({ok:true,data:result,confirmation:"Absence verified against WhatsApp participant metadata and reconciled."});return;
    }
    res.status(202).json({ok:true,data:result,confirmation:"Removal request submitted; membership remains pending until WhatsApp confirms participant removal."});
  }catch(error){
    const failure=error as any;
    console.error("Internal WhatsApp removal failed",{message:failure?.message??String(error),statusCode:failure?.output?.statusCode??failure?.statusCode??null});
    res.status(502).json({ok:false,error:"internal_whatsapp_removal_failed",message:error instanceof Error?error.message:"Unknown error"});
  }
});

async function forwardParticipantEvents(payload:any){
  const action=String(payload?.action||"");
  if(!["add","remove"].includes(action))return;
  const groupId=String(payload?.id||"");
  if(!groupId.endsWith("@g.us"))return;
  const participants=Array.isArray(payload?.participants)?payload.participants:[];
  const secret=await webhookSecret();
  for(const item of participants){
    const rawIdentity=String(typeof item==="string"?item:item?.id||item?.jid||"");
    if(!rawIdentity)continue;
    const phone=await resolveWhatsAppPhoneNumber(
      rawIdentity,
      typeof item==="string"?"":String(item?.phoneNumber||""),
      typeof item==="string"?"":String(item?.lid||"")
    );
    if(!phone){
      console.warn("WhatsApp participant event skipped: PN/LID identity could not be resolved",{groupId});
      continue;
    }
    const participantJid=phone+"@s.whatsapp.net";
    const event={
      event:action==="add"?"whatsapp.participant_added":"whatsapp.participant_removed",
      action,group_id:groupId,participant_jid:participantJid,
      event_id:crypto.randomUUID(),occurred_at:new Date().toISOString()
    };
    if(action==="remove"){
      const removalResponse=await fetch(env.SUPABASE_URL.replace(/\/+$/,"")+"/rest/v1/rpc/confirm_whatsapp_participant_removed",{
        method:"POST",
        headers:{"content-type":"application/json","apikey":env.SUPABASE_SERVICE_ROLE_KEY,"authorization":"Bearer "+env.SUPABASE_SERVICE_ROLE_KEY},
        body:JSON.stringify({p_event_id:event.event_id,p_external_group_id:groupId,p_participant_phone:phone,p_occurred_at:event.occurred_at})
      });
      if(!removalResponse.ok)console.error("Supabase removal confirmation rejected",removalResponse.status,(await removalResponse.text()).slice(0,300));
      continue;
    }
    const raw=JSON.stringify(event);
    const signature=createHmac("sha256",secret).update(raw).digest("hex");
    const response=await fetch(env.SUPABASE_URL.replace(/\/+$/,"")+"/functions/v1/whatsapp-confirmation",{
      method:"POST",headers:{"content-type":"application/json","x-encontre-signature":signature},body:raw
    });
    if(!response.ok)console.error("Supabase participant event rejected",response.status,(await response.text()).slice(0,300));
  }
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
app.get("/v1/connections",...secure,async(_req,res)=>{
  try{
    const {data,error}=await db.from("whatsapp_connections")
      .select("id,community_id,name,provider,connection_status,phone_e164,is_selected,is_admin_verified,admin_verified_at,last_connected_at,last_disconnected_at,last_error,created_at,updated_at")
      .order("created_at",{ascending:true});
    if(error)throw error;
    res.json({ok:true,data:{connections:data||[],activeConnectionId}});
  }catch(error){res.status(500).json({ok:false,error:"connection_profiles_unavailable",message:error instanceof Error?error.message:"Unknown error"});}
});
app.post("/v1/connections/:id/connect",...secure,async(req,res)=>{
  if(!env.WHATSAPP_CONNECTION_ENABLED){res.status(423).json({ok:false,error:"whatsapp_connection_paused",message:"Ative WHATSAPP_CONNECTION_ENABLED depois da revisão de segurança."});return;}
  const id=String(req.params.id||"");
  if(!z.string().uuid().safeParse(id).success){res.status(400).json({ok:false,error:"invalid_connection_id"});return;}
  try{
    const data=await runSessionRecovery("session.profile.connect:"+id,()=>activateConnectionProfile(id));
    res.status(202).json({ok:true,data:{...data,connectionId:id}});
  }catch(error){res.status(409).json({ok:false,error:"connection_profile_connect_failed",message:error instanceof Error?error.message:"Unknown error"});}
});
app.get("/v1/connections/:id/qr",...secure,async(req,res)=>{
  if(String(req.params.id)!==activeConnectionId){res.status(409).json({ok:false,error:"connection_profile_not_active"});return;}
  const qr=currentQr();
  if(!qr){res.status(404).json({ok:false,error:"qr_not_available",data:status()});return;}
  res.json({ok:true,data:{qr,qrDataUrl:await QRCode.toDataURL(qr),expiresInSeconds:60}});
});
app.post("/v1/connections/:id/pairing-code",...secure,async(req,res)=>{
  if(!env.WHATSAPP_CONNECTION_ENABLED){res.status(423).json({ok:false,error:"whatsapp_connection_paused"});return;}
  if(String(req.params.id)!==activeConnectionId){res.status(409).json({ok:false,error:"connection_profile_not_active"});return;}
  const parsed=z.object({phoneNumber:z.string().regex(/^\\+?[1-9]\\d{7,14}$/)}).safeParse(req.body);
  if(!parsed.success){res.status(400).json({ok:false,error:"invalid_phone_number"});return;}
  try{res.json({ok:true,data:{pairingCode:await runSessionRecovery("session.profile.pairing-code",()=>pairing(parsed.data.phoneNumber.replace(/\\D/g,"")))}});}
  catch(error){res.status(409).json({ok:false,error:"pairing_code_failed",message:error instanceof Error?error.message:"Unknown error"});}
});
app.post("/v1/connections/:id/disconnect",...secure,async(req,res)=>{
  const id=String(req.params.id||"");
  if(id!==activeConnectionId){res.status(409).json({ok:false,error:"connection_profile_not_active"});return;}
  try{
    await runSessionRecovery("session.profile.disconnect:"+id,()=>disconnectPreservingCredentials());
    const now=new Date().toISOString();
    const {error}=await db.from("whatsapp_connections").update({connection_status:"disconnected",is_selected:false,is_admin_verified:false,admin_verified_at:null,last_disconnected_at:now,last_error:null,updated_at:now}).eq("id",id);
    if(error)throw error;
    activeConnectionId=null;activeCommunityJid=null;
    res.json({ok:true,data:{state:"disconnected",credentialsPreserved:true}});
  }catch(error){res.status(500).json({ok:false,error:"connection_profile_disconnect_failed",message:error instanceof Error?error.message:"Unknown error"});}
});
app.post("/v1/connections/:id/verify-admin",...secure,async(req,res)=>{
  const id=String(req.params.id||"");
  if(id!==activeConnectionId||!status().connected){res.status(409).json({ok:false,error:"connection_profile_not_connected"});return;}
  if(!env.WHATSAPP_CONNECTION_ENABLED){res.status(423).json({ok:false,error:"whatsapp_connection_paused"});return;}
  try{
    const result=await runSessionInspection("session.profile.verify-admin:"+id,async()=>{
      const community=await getCommunity(String(activeCommunityJid||env.COMMUNITY_JID));
      const isOwner=await isSelfOwner(community.owner,community.ownerPn);
      const isAdmin=await isSelfAdmin(community.participants,community.owner,community.ownerPn);
      const verified=isOwner||isAdmin===true;
      const now=new Date().toISOString();
      const {error}=await db.from("whatsapp_connections").update({
        is_admin_verified:verified,admin_verified_at:now,
        last_error:verified?null:"A conta conectada não foi confirmada como administradora da Comunidade.",
        updated_at:now,
      }).eq("id",id);
      if(error)throw error;
      return {isAdmin:verified,isOwner,accountRole:isOwner?"owner":verified?"admin":"member",communityName:community.subject};
    });
    if(!result.isAdmin){res.status(403).json({ok:false,error:"whatsapp_account_not_admin",message:"Este número não foi confirmado como administrador da Comunidade. A fila de adição permanecerá parada."});return;}
    res.json({ok:true,data:result});
  }catch(error){res.status(502).json({ok:false,error:"whatsapp_admin_verification_failed",message:error instanceof Error?error.message:"Unknown error"});}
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
  try{res.json({ok:true,data:await inspectCommunityDiscovery(String(activeCommunityJid||env.COMMUNITY_JID))});}
  catch(e){res.status(502).json({ok:false,error:"community_diagnostics_failed",message:e instanceof Error?e.message:"Unknown error"});}
});
app.get("/v1/community",...secure,async(_req,res)=>{
  try{
    const c=await getCommunity(String(activeCommunityJid||env.COMMUNITY_JID));
    const isOwner=await isSelfOwner(c.owner,c.ownerPn);
    const isAdmin=await isSelfAdmin(c.participants,c.owner,c.ownerPn);
    if(isAdmin===null)throw new Error("Community permissions could not be verified because the connected account PN/LID identity could not be matched to the WhatsApp participant list or owner metadata");
    res.json({ok:true,data:{id:c.id,subject:c.subject,isCommunity:c.isCommunity,participantCount:c.participants.length,connectedAccount:status().phone,isOwner,accountRole:isOwner?"owner":isAdmin?"admin":"member",isAdmin,adminStatus:isAdmin?"admin":"not_admin"}});
  }catch(e){
    const statusCode=(e as any)?.output?.statusCode??(e as any)?.statusCode;
    res.status(statusCode===403?403:502).json({ok:false,error:"community_unavailable",message:e instanceof Error?e.message:"Unknown error"});
  }
});
app.get("/v1/communities",...secure,async(req,res)=>{
  try{
    const refreshImages=String(req.query.refresh_images||"").toLowerCase()==="true";
    res.json({ok:true,data:{communities:await listCommunities(String(activeCommunityJid||env.COMMUNITY_JID),refreshImages)}});
  }catch(e){res.status(502).json({ok:false,error:"communities_unavailable",message:e instanceof Error?e.message:"Unknown error"});}
});
app.get("/v1/groups/:jid/diagnostics",...secure,async(req,res)=>{
  try{
    const refreshImage=String(req.query.refresh_image||"").toLowerCase()!=="false";
    res.json({ok:true,data:await groupDiagnostics(String(req.params.jid),refreshImage)});
  }catch(e){
    res.status(502).json({ok:false,error:"group_diagnostics_unavailable",message:e instanceof Error?e.message:"Unknown error"});
  }
});
app.get("/v1/groups/:jid/participants",...secure,async(req,res)=>{
  try{res.json({ok:true,data:{participants:await groupParticipants(String(req.params.jid),String(activeCommunityJid||env.COMMUNITY_JID))}});}
  catch(e){res.status(502).json({ok:false,error:"participants_unavailable",message:e instanceof Error?e.message:"Unknown error"});}
});
for(const action of ["add","remove"] as const){
  app.post("/v1/groups/:jid/participants/"+action,...secure,async(req,res)=>{
    const parsed=participantBody.safeParse(req.body);
    if(!parsed.success){res.status(400).json({ok:false,error:"invalid_phone_number"});return;}
    try{
      const result=await runSessionMutation("group."+action+":"+String(req.params.jid),()=>groupParticipantAction(String(req.params.jid),parsed.data.phoneNumber,action,String(activeCommunityJid||env.COMMUNITY_JID)));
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
  try{const result=await runSessionMutation("community.add:"+parsed.data.phoneNumber,()=>participantAction(String(activeCommunityJid||env.COMMUNITY_JID),parsed.data.phoneNumber,"add"));res.status(result.status==="request_submitted"?202:200).json({ok:true,data:result,confirmation:"A resposta da operação não é prova de adesão. Aguarde group.participants.update e reconcilie o membro no Supabase."});}
  catch(e){res.status(502).json({ok:false,error:"community_add_failed",message:e instanceof Error?e.message:"Unknown error"});}
});
app.post("/v1/community/participants/remove",...secure,async(req,res)=>{
  const parsed=participantBody.safeParse(req.body);if(!parsed.success){res.status(400).json({ok:false,error:"invalid_phone_number"});return;}
  try{const result=await runSessionMutation("community.remove:"+parsed.data.phoneNumber,()=>participantAction(String(activeCommunityJid||env.COMMUNITY_JID),parsed.data.phoneNumber,"remove"));res.status(result.status==="request_submitted"?202:200).json({ok:true,data:result,confirmation:"A resposta da operação não é prova de remoção. Aguarde group.participants.update e reconcilie o estado."});}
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
