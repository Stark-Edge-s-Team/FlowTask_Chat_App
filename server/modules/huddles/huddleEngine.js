import {randomUUID} from 'node:crypto';
import {ForbiddenError, NotFoundError, ValidationError} from '../../middleware/errorHandler.js';
import {verifiesSessionProof} from './huddleSessionProof.js';
import {updateSharedNotes} from './huddleNotesCollaboration.js';
import {getScreenSharingLimit,screenShareMetadata} from './huddleScreenPolicy.js';
const GRACE=30000, RECONNECT_GRACE=300000, LEASE=60000;
const publicState = state => ({huddle:state.huddle, revision:state.revision,
  ...(state.notesDocument?{notesDocument:state.notesDocument}:{}),
  participants:state.participants.map(({secret,socketId,expiresAt,...profile})=>profile)});
function nextJoinSequence(state) {
  const maxSeq=state.participants.reduce(
    (max,p)=>Number.isFinite(p.joinSeq) && p.joinSeq>max?p.joinSeq:max,
    Number.isFinite(state.nextJoinSeq)?state.nextJoinSeq:0,
  );
  state.nextJoinSeq=maxSeq+1;
  return state.nextJoinSeq;
}
function selectNextHostParticipant(participants=[]) {
  const eligible=participants.filter(p=>p && p.connection==='connected' && p.userId);
  if(!eligible.length)return null;
  eligible.sort((a,b)=>{
    const aSeq=Number.isFinite(a.joinSeq)?a.joinSeq:Number.POSITIVE_INFINITY;
    const bSeq=Number.isFinite(b.joinSeq)?b.joinSeq:Number.POSITIVE_INFINITY;
    if(aSeq!==bSeq)return aSeq-bSeq;
    const aJoined=Number.isFinite(a.joinedAt)?a.joinedAt:Number.POSITIVE_INFINITY;
    const bJoined=Number.isFinite(b.joinedAt)?b.joinedAt:Number.POSITIVE_INFINITY;
    return aJoined-bJoined;
  });
  return eligible[0];
}
function membershipError(error,state,context,cached,reason){
  const own=state.participants.filter(p=>p.userId===String(context.user._id));
  const sender=own.find(p=>p.socketId===context.socketId);
  error.huddleDiagnostic={
    reason:reason || (!state.huddle?'HUDDLE_ENDED':sender?'PARTICIPANT_RECONNECTING':own.length?'SOCKET_CHANGED':'PARTICIPANT_MISSING'),
    huddleId:state.huddle?String(state.huddle._id):null,
    participantCount:state.participants.length,sameUserParticipants:own.length,
    presenceMatched:Boolean(cached?.huddle && String(cached.huddle._id)===String(state.huddle?._id)),
  };
  return error;
}
function signalPeers(state,context,input,time) {
  const sender=state?.participants.find(p=>p.socketId===context.socketId && p.userId===String(context.user._id));
  const target=state?.participants.find(p=>p.id===input.targetSessionId);
  if(!state?.huddle || String(state.huddle._id)!==input.huddleId || !sender || !target || sender===target ||
    sender.connection!=='connected' || target.connection!=='connected' || !sender.audioReady || !target.audioReady ||
    !Number.isFinite(sender.expiresAt) || !Number.isFinite(target.expiresAt) || sender.expiresAt<=time || target.expiresAt<=time ||
    sender.mediaId!==input.fromMediaId || target.mediaId!==input.toMediaId)throw new ForbiddenError('Audio peer is unavailable or belongs to another session');
  return {sender,target};
}

export function createHuddleEngine({authorize,repository,presence,publish,notify=async()=>({sent:0}),onAudioReady=async()=>null,mediaCapacity=()=>2,connectedParticipants=async()=>new Set(),hasBoundSession=async()=>false,now=Date.now}) {
  async function run(context,channelId,action,input={}) {
    if(!/^[a-f\d]{24}$/i.test(channelId || '')) throw new ValidationError('Invalid channel ID');
    if(action!=='sweep') await authorize(context,channelId);
    const key=`${context.workspaceId}:${channelId}`;
    if(action==='sweep' && presence.canSweep && !await presence.canSweep(key))return {skipped:true};
    if(action==='signal' && typeof presence.read==='function') {
      const state=await presence.read(key);
      const {target}=signalPeers(state,context,input,now());
      await authorize({workspaceId:context.workspaceId,user:{_id:target.userId},socketId:target.socketId},channelId);
      const active=await repository.active(context.workspaceId,channelId);
      if(!active || String(active._id)!==input.huddleId)throw new ForbiddenError('Active audio meeting is unavailable');
      // Recheck after asynchronous permission/database work: a peer could
      // have left or replaced its media generation while those checks ran.
      const current=signalPeers(await presence.read(key),context,input,now());
      return {route:{socketId:current.target.socketId,channelId,workspaceId:context.workspaceId,huddleId:input.huddleId,
        fromSessionId:current.sender.id,toSessionId:current.target.id,fromMediaId:current.sender.mediaId,toMediaId:current.target.mediaId,signal:input.signal}};
    }
    const completed=await presence(key,async (cached,save)=>{
      const active=await repository.active(context.workspaceId,channelId);
      let state=cached && String(cached.huddle?._id)===String(active?._id) ? structuredClone(cached) :
        {huddle:active,participants:[],revision:Math.max(cached?.revision || 0,now()*1000),emptySince:now()};
      const previousHuddleId=cached?.huddle?._id || active?._id;
      let endingReason='RECORD_ALREADY_ENDED';
      let hostTransfer=null;
      const publicationState=()=>({...publicState(state),...(hostTransfer?{hostTransfer}:{}),...(!state.huddle && previousHuddleId?{endedHuddleId:previousHuddleId,endedReason:endingReason,triggerAction:action}:{})});
      // A record ended outside this presence snapshot must also remove the
      // active strip for subscribers, including when discovered by a get.
      let changed=Boolean(cached?.huddle && String(cached.huddle._id)!==String(active?._id));
      let route;
      let invite=false;
      let inviteOptions=null;
      // Rebuild only a previously registered identity on its same authenticated
      // live socket, with the exact resume secret. Never reopen ended meetings.
      if(action==='resume' && state.huddle && verifiesSessionProof(context,channelId,state.huddle._id,input)){
        let retained=state.participants.find(p=>p.id===input.sessionId);
        if(!retained){
          if(state.participants.length>=mediaCapacity())throw new ValidationError('Huddle participant limit reached');
          retained={id:input.sessionId,secret:input.secret,userId:String(context.user._id),name:context.user.name,
            avatar:context.user.avatar || null,socketId:context.socketId,connection:'reconnecting',audioReady:false,
            mediaId:null,muted:true,screenSharing:false,cameraOn:false,joinedAt:now(),joinSeq:nextJoinSequence(state)};
          state.participants.push(retained);changed=true;
        }
        if(retained.userId===String(context.user._id) && retained.secret===input.secret)retained.expiresAt=now()+LEASE;
      }
      const before=state.participants.length;
      // A request on the authenticated, already-bound socket is direct proof
      // of liveness. Renew before pruning; otherwise the heartbeat that should
      // save a delayed lease can itself remove its participant.
      const liveActions=['heartbeat','invite','hand','reaction','notes','notes-sync','notes-edit','notes-typing','notes-save','screen-state','screen-sharing-policy','camera-state','audio-ready','audio-state','audio-config'];
      if(liveActions.includes(action)){
        const caller=state.participants.find(p=>p.socketId===context.socketId && p.userId===String(context.user._id));
        if(caller?.connection==='connected')caller.expiresAt=now()+LEASE;
      }
      const overdue=state.participants.filter(p=>p.connection==='connected' && p.expiresAt<=now());
      // A missed renderer timer is not evidence of transport loss. Preserve
      // healthy peer/media state when the exact server-bound socket is alive.
      // Adapter failures defer cleanup rather than treating unknown as offline.
      const connected=overdue.length && state.huddle
        ? await connectedParticipants(context.workspaceId,state.huddle._id,overdue):new Set();
      state.participants=state.participants.filter(p=>{
        if(p.expiresAt>now())return true;
        if(p.connection==='connected' && connected.has(p.id)){
          p.expiresAt=now()+LEASE;return true;
        }
        // A delayed browser heartbeat is not an explicit Leave. Retain the
        // secret-bound identity for a bounded resume window, just as on a
        // transport disconnect. Anchor expiry to the missed lease, not sweeps.
        if(p.connection==='connected' && p.expiresAt+RECONNECT_GRACE>now()) {
          p.expiresAt+=RECONNECT_GRACE;p.connection='reconnecting';
          p.audioReady=false;p.mediaId=null;p.screenSharing=false;delete p.screenShare;p.cameraOn=false;p.handRaised=false;
          changed=true;return true;
        }
        return false;
      });
      if(state.participants.length!==before) changed=true;
      if(before && !state.participants.length) state.emptySince=now();
      // null is not an epoch timestamp. An unknown empty-room timer starts now.
      if(state.huddle && !state.participants.length && !Number.isFinite(state.emptySince))state.emptySince=now();
      if(state.huddle && !state.participants.length && now()-state.emptySince>=GRACE &&
        (!presence.canSweep || await presence.canSweep(key,state.huddle._id))) {
        if(await hasBoundSession(context.workspaceId,channelId,state.huddle._id))state.emptySince=now();
        else {await repository.end(state.huddle._id); state.huddle=null; changed=true;endingReason='EMPTY_ROOM_TIMEOUT';}
      }
      if(action==='start' && !state.huddle) {
        state.huddle=await repository.start(context,channelId,input);
        // An ended room can retain its presence snapshot. Invitation flags
        // belong to the new meeting, not to the channel's previous call.
        state.announced=false;state.lastInviteAt=null;
        delete state.notesDocument;
        state.emptySince=now(); changed=true;
      }
      if(action==='start' || action==='join' || action==='resume') {
        if(!state.huddle) {
          // Expiry may have completed the database record above, or another
          // process may already have ended it. Publish that state before the
          // failed join returns, so clients cannot retain a stale Join strip.
          if(changed || cached?.huddle) {
            state.revision=Math.max(state.revision+1,now()*1000);
            await save(state);publish(context.workspaceId,channelId,publicationState());
          }
          const failure=membershipError(new NotFoundError('Active huddle'),state,context,cached,'HUDDLE_ENDED');
          failure.huddleDiagnostic.huddleId=previousHuddleId?String(previousHuddleId):null;
          throw failure;
        }
        const existing=state.participants.find(p=>p.id===input.sessionId);
        if(action==='resume' && (!existing || existing.userId!==String(context.user._id) || existing.secret!==input.secret)) throw membershipError(new ForbiddenError('Huddle session cannot be resumed'),state,context,cached,existing?'RESUME_REJECTED':'SESSION_MISSING');
        let participant=existing;
        if(action!=='resume') participant=state.participants.find(p=>p.socketId===context.socketId);
        // Explicit rejoin supersedes this user's disconnected device entries.
        // Keep live devices and secret-bound resume recovery independent.
        if(action!=='resume') {
          const retained=state.participants.filter(p=>p===participant || p.userId!==String(context.user._id) || p.connection==='connected');
          if(retained.length!==state.participants.length){state.participants=retained;changed=true;}
        }
        if(!participant) {
          if(state.participants.length>=mediaCapacity()) throw new ValidationError('Huddle participant limit reached');
          participant={id:randomUUID(),secret:randomUUID(),userId:String(context.user._id),name:context.user.name,avatar:context.user.avatar || null,joinedAt:now(),joinSeq:nextJoinSequence(state)};
          state.participants.push(participant); changed=true;
        }
        if(participant.connection!=='connected') changed=true;
        participant.connection='connected';
        if(repository.attend) await repository.attend(state.huddle._id,context.user._id);
        participant.socketId=context.socketId; participant.expiresAt=now()+LEASE;
        state.emptySince=null;
        input.session={id:participant.id,secret:participant.secret};
      } else if(['invite','hand','reaction','notes','notes-sync','notes-edit','notes-typing','notes-save','screen-state','screen-sharing-policy','camera-state','audio-ready','audio-state','audio-config','signal'].includes(action)) {
        const sender=state.participants.find(p=>p.socketId===context.socketId && p.userId===String(context.user._id));
        if(!state.huddle || !sender || sender.connection!=='connected') throw membershipError(new ForbiddenError('Join this huddle before using audio'),state,context,cached);
        if(action==='invite') {
          if(!sender.audioReady)throw new ForbiddenError('Enable audio before inviting participants');
          const targets=Array.isArray(input.targetUserIds)?input.targetUserIds:input.targetUserId?[input.targetUserId]:null;
          if(targets && targets.length) {
            inviteOptions={targetUserIds:targets};
            invite=true;
          } else {
            if(state.lastInviteAt!=null && now()-state.lastInviteAt<15000)throw new ValidationError('Please wait before inviting again');
            state.lastInviteAt=now();invite=true;
          }
        } else if(action==='hand') {
          if(typeof input.raised!=='boolean')throw new ValidationError('Invalid hand state');
          sender.handRaised=input.raised;changed=true;
        } else if(action==='reaction') {
          if(!['👍','❤️','😂','🎉','👏','🙌'].includes(input.emoji))throw new ValidationError('Unsupported reaction');
          sender.reaction={emoji:input.emoji,at:now(),id:randomUUID()};changed=true;
        } else if(['notes-sync','notes-edit','notes-save'].includes(action)) {
          if(action==='notes-edit' && (typeof input.update!=='string' || (input.typing!==undefined && typeof input.typing!=='boolean')))throw new ValidationError('Invalid notes update');
          const shared=updateSharedNotes(state,action==='notes-edit'?input.update:undefined);
          state.notesDocument=shared.document;
          if(action==='notes-edit')sender.notesTypingAt=input.typing===false?null:now();
          if(action==='notes-save')state.huddle=await repository.notes(state.huddle._id,shared.text,state.huddle.notesVersion || 0);
          changed=true;
        } else if(action==='notes-typing') {
          if(typeof input.typing!=='boolean')throw new ValidationError('Invalid notes typing state');
          sender.notesTypingAt=input.typing?now():null;changed=true;
        } else if(action==='notes') {
          if(typeof input.text!=='string' || input.text.length>10000 || !Number.isInteger(input.version))throw new ValidationError('Invalid meeting notes');
          if(state.notesDocument && updateSharedNotes(state).text!==input.text)throw new ValidationError('Notes are being edited live. Use the latest TaskChat app to save the shared draft.');
          state.huddle=await repository.notes(state.huddle._id,input.text,input.version);changed=true;
        } else if(action==='screen-state') {
          if(!sender.audioReady || typeof input.sharing!=='boolean')throw new ValidationError('Invalid screen sharing state');
          if(!input.sharing && input.shareId && sender.screenShare?.id!==input.shareId)return publicState(state);
          if(!input.sharing && !sender.screenSharing)return publicState(state);
          if(input.previousShareId && sender.screenShare?.id!==input.previousShareId)throw new ValidationError('Screen-share session changed');
          if(input.sharing && !input.previousShareId && sender.screenSharing && sender.screenShare?.id && sender.screenShare.id===input.screenShare?.id) {
            return publicState(state);
          }
          const limit=getScreenSharingLimit(state.huddle);
          const otherActiveCount=state.participants.filter(p=>p!==sender && p.screenSharing).length;
          if(input.sharing && !sender.screenSharing && otherActiveCount>=limit) {
            throw new ValidationError(limit===1?'Someone is already sharing a screen':'Maximum of 2 simultaneous screen shares reached');
          }
          if(input.sharing && otherActiveCount>=2) {
            throw new ValidationError('Maximum of 2 simultaneous screen shares reached');
          }
          if(input.sharing && input.screenShare)sender.screenShare=screenShareMetadata(input.screenShare);
          if(!input.sharing)delete sender.screenShare;
          sender.screenSharing=input.sharing;changed=true;
        } else if(action==='screen-sharing-policy') {
          const currentHostId=String(state.huddle.hostId || state.huddle.startedBy || '');
          if(String(context.user._id)!==currentHostId)throw new ForbiddenError('Only the Huddle Host can change screen sharing permissions');
          if(typeof input.allowMultipleScreenSharing!=='boolean')throw new ValidationError('Invalid screen sharing permission setting');
          const allowMultiple=input.allowMultipleScreenSharing;
          const maxConcurrent=allowMultiple?2:1;
          if(Boolean(state.huddle.allowMultipleScreenSharing)!==allowMultiple || Number(state.huddle.maxConcurrentScreenShares || 1)!==maxConcurrent) {
            if(repository.screenSharingPolicy) {
              const updated=await repository.screenSharingPolicy(state.huddle._id,allowMultiple,maxConcurrent);
              if(updated)state.huddle=updated;
            }
            state.huddle.allowMultipleScreenSharing=allowMultiple;
            state.huddle.maxConcurrentScreenShares=maxConcurrent;
            changed=true;
          }
        } else if(action==='camera-state') {
          if(!sender.audioReady || typeof input.enabled!=='boolean')throw new ValidationError('Invalid camera state');
          sender.cameraOn=input.enabled;changed=true;
        } else if(action==='audio-ready') {
          const capacity=mediaCapacity();
          if(!sender.audioReady && state.participants.filter(p=>p.audioReady).length>=capacity) throw new ValidationError(`This Huddle is full. It currently supports ${capacity===2?'two':capacity} devices.`);
          sender.audioReady=true; sender.screenSharing=false;delete sender.screenShare;sender.cameraOn=false; sender.mediaId=randomUUID(); sender.muted=input.muted!==false;
          if(!state.announced && String(state.huddle.startedBy)===sender.userId){state.announced=true;state.lastInviteAt=now();invite=true;}
          changed=true;
        } else if(action==='audio-state') {
          if(!sender.audioReady || typeof input.muted!=='boolean') throw new ValidationError('Invalid audio state');
          sender.muted=input.muted; changed=true;
        } else if(action==='audio-config') {
          if(!sender.audioReady) throw new ForbiddenError('Audio is not enabled for this session');
        } else {
          const target=state.participants.find(p=>p.id===input.targetSessionId);
          if(String(state.huddle._id)!==input.huddleId || !sender.audioReady || sender.mediaId!==input.fromMediaId || !target || target===sender || !target.audioReady || target.connection!=='connected' || target.mediaId!==input.toMediaId) throw new ForbiddenError('Audio peer is unavailable or belongs to another session');
          // Recheck the receiver through the existing membership/permission layer.
          await authorize({workspaceId:context.workspaceId,user:{_id:target.userId},socketId:target.socketId},channelId);
          route={socketId:target.socketId,channelId,workspaceId:context.workspaceId,huddleId:input.huddleId,
            fromSessionId:sender.id,toSessionId:target.id,fromMediaId:sender.mediaId,toMediaId:target.mediaId,signal:input.signal};
        }
        // Authenticated media renewals/actions also prove this device is alive.
        // They must not depend on a separate UI interval winning a Redis lock.
        sender.expiresAt=now()+LEASE;
      } else if(action==='leave' || action==='heartbeat' || action==='disconnect') {
        const participant=state.participants.find(p=>p.socketId===context.socketId)
          || (action==='leave' && input.sessionId?state.participants.find(p=>p.id===input.sessionId && p.userId===String(context.user._id)):null);
        if(participant) {
          if(action==='leave') {state.participants=state.participants.filter(p=>p!==participant); changed=true;}
          else {
            if(action==='disconnect' || participant.connection==='connected')participant.expiresAt=now()+(action==='disconnect'?RECONNECT_GRACE:LEASE);
            if(action==='disconnect') {participant.connection='reconnecting';participant.audioReady=false;participant.screenSharing=false;delete participant.screenShare;participant.cameraOn=false;participant.handRaised=false;participant.notesTypingAt=null;participant.mediaId=null;changed=true;}
          }
        } else if(action==='heartbeat') throw membershipError(new NotFoundError('Huddle participant'),state,context,cached);
      } else if(action==='end') {
        const currentHostId=state.huddle?.hostId || state.huddle?.startedBy;
        if(state.huddle && String(currentHostId)!==String(context.user._id) && !['owner','admin'].includes(context.membership.role)) throw new ForbiddenError('Only the host or workspace owner/admin can end this huddle');
        if(state.huddle) await repository.end(state.huddle._id);
        state.huddle=null; state.participants=[]; changed=true;endingReason='EXPLICIT_END';
      }
      if(state.huddle) {
        if(typeof state.huddle.allowMultipleScreenSharing!=='boolean')state.huddle.allowMultipleScreenSharing=false;
        if(!Number.isInteger(state.huddle.maxConcurrentScreenShares))state.huddle.maxConcurrentScreenShares=state.huddle.allowMultipleScreenSharing?2:1;
        const currentHostId=String(state.huddle.hostId || state.huddle.startedBy || '');
        if(!state.huddle.hostId && currentHostId) state.huddle.hostId=currentHostId;
        const hostConnected=currentHostId && state.participants.some(p=>String(p.userId)===currentHostId && p.connection==='connected');
        if(!hostConnected) {
          const nextHost=selectNextHostParticipant(state.participants);
          if(nextHost && String(nextHost.userId)!==currentHostId) {
            const candidateHostId=String(nextHost.userId);
            const authoritativeHostId=repository.transferHost
              ? await repository.transferHost(state.huddle._id,currentHostId,candidateHostId)
              : candidateHostId;
            const newHostId=String(authoritativeHostId || candidateHostId);
            state.huddle.hostId=newHostId;
            hostTransfer={previousHostId:currentHostId,hostId:newHostId,reason:action};
            changed=true;
          }
        }
      }
      if(!state.participants.length && state.emptySince===null) state.emptySince=now();
      if(changed) state.revision=Math.max(state.revision+1,now()*1000);
      await save(state);
      const result=publicState(state);
      if(changed) publish(context.workspaceId,channelId,publicationState());
      return {...result,inviteRequested:invite,inviteOptions,...(input.session?{session:input.session}: {}),...(route?{route}: {})};
    });
    // Recipient queries/delivery must not hold the distributed presence lock.
    const {inviteRequested,inviteOptions,...result}=completed;
    const invitation=inviteRequested?await notify(context,channelId,result,inviteOptions || undefined):undefined;
    let groupChatResult=null;
    if(action==='audio-ready' && result.huddle) {
      groupChatResult=await onAudioReady(context,channelId,result);
    }
    const groupChannelId=groupChatResult?.groupChannel?._id?String(groupChatResult.groupChannel._id):undefined;
    return {...result,...(invitation?{invitation}:{}),...(groupChannelId?{huddle:{...result.huddle,groupChannelId}}:{})};
  }
  return {run,screenSnapshot:(context,channelId)=>{
    if(!/^[a-f\d]{24}$/i.test(channelId || ''))throw new ValidationError('Invalid channel ID');
    return presence.read(`${context.workspaceId}:${channelId}`);
  }};
}
