import Huddle from './Huddle.model.js';
import {Types} from 'mongoose';
import {createHuddleEngine} from './huddleEngine.js';
import {createHuddlePresence} from './huddlePresence.js';
import {createHuddleCheckpoint} from './huddleCheckpoint.js';
import channelService from '../channels/channel.service.js';
import WorkspaceMembership from '../workspaces/WorkspaceMembership.model.js';
import {ForbiddenError} from '../../middleware/errorHandler.js';
import {emitToChannel,getIO} from '../../sockets/socketManager.js';
import {createHuddlePublisher} from './huddlePublication.js';
import ChatUser from '../users/ChatUser.model.js';
import {initializeHuddles} from './huddle.initialize.js';
import logger from '../../utils/logger.js';
import Message from '../messages/Message.model.js';
import Channel from '../channels/Channel.model.js';
import {completeHuddle,startHuddleMessage} from './huddleSummary.js';
import {publishHuddleNotes} from './huddleNotes.js';
import {connectedHuddleParticipants,hasBoundHuddleSession} from './huddleLiveness.js';
import {messageSocketPayload} from '../../utils/socketPayload.js';
import {ValidationError} from '../../middleware/errorHandler.js';
import ChannelMember from '../channels/ChannelMember.model.js';
import {shouldDeliverNotification} from '../notifications/dnd.gateway.js';
import {deliverHuddleInvitations} from './huddleInvitations.js';
import {emitHuddleInvitation} from './huddleRecipients.js';
import {mediaSettings} from './huddleMediaConfig.js';
import {sendViaExpo,sendToUser} from '../../services/push.service.js';
import NotificationPreference from '../notifications/NotificationPreference.model.js';
import huddleGroupChatService from './huddleGroupChat.service.js';

const publishHuddleState=createHuddlePublisher({emitToChannel,getIO});
const engine=createHuddleEngine({
  presence:createHuddlePresence({checkpoint:createHuddleCheckpoint(Huddle)}),
  connectedParticipants:(workspaceId,huddleId,participants)=>connectedHuddleParticipants(getIO(),workspaceId,huddleId,participants),
  hasBoundSession:(workspaceId,channelId,huddleId)=>hasBoundHuddleSession(getIO(),workspaceId,channelId,huddleId),
  mediaCapacity:()=>mediaSettings().maxPeers,
  notify:async(context,channelId,state,options={})=>{
    try {
      const result=await deliverHuddleInvitations(context,channelId,state,{
        targetUserIds:options?.targetUserIds || null,
        getChannel:(id,workspaceId)=>Channel.findOne({_id:id,workspaceId}).select('name type isArchived dmParticipants').lean(),
        getMembers:(id,workspaceId)=>ChannelMember.find({channelId:id,workspaceId}).select('userId isActive notificationsEnabled').lean(),
        authorize:async(userId,id,workspaceId)=>{
          const membership=await WorkspaceMembership.findOne({userId,workspaceId,isActive:true}).lean();
          if(!membership)throw new ForbiddenError('Workspace membership required');
          await channelService.getChannelById(id,userId,workspaceId,membership);
        },
        authorizeTarget:async(userId,id,workspaceId)=>{
          const target=await ChatUser.findById(userId).select('isActive').lean();
          if(!target?.isActive)throw new ForbiddenError('User is inactive');
          const membership=await WorkspaceMembership.findOne({userId,workspaceId,isActive:true}).lean();
          if(!membership)throw new ForbiddenError('Workspace membership required');
        },
        recordPendingInvite:async(huddleId,userId,invitedBy,expiresAt)=>{
          await Huddle.updateOne({_id:huddleId},{$pull:{pendingInvites:{userId}}});
          await Huddle.updateOne({_id:huddleId},{$push:{pendingInvites:{userId,invitedBy,expiresAt}}});
        },
        allowsNotification:async(userId,senderId,id)=>{
          if(!await shouldDeliverNotification(userId,senderId))return false;
          const recipient=await ChatUser.findById(userId).select('isActive chatPreferences.channelMutes').lean();
          const mutes=recipient?.chatPreferences?.channelMutes;
          const mute=mutes?.get?.(id) || mutes?.[id];
          return recipient?.isActive && !(mute?.muted && (!mute.muteUntil || new Date(mute.muteUntil)>new Date()));
        },
        emit:(userId,payload)=>emitHuddleInvitation(getIO(),context.workspaceId,userId,payload),
        push:(userId,invitation)=>{
          // Push provider latency must not block call admission/heartbeats.
          const payload={title:`${invitation.callerName} is calling`,body:invitation.label || 'Incoming Huddle',tag:`huddle:${invitation.id}`,
            channelId:'huddle_calls',categoryIdentifier:'HUDDLE_CALL',ttl:60,sound:'huddle_incoming.wav',
            data:{...invitation,type:'huddle_invitation',notificationId:invitation.id,priority:'high',deepLink:`/workspace/${invitation.workspaceId}/channel/${invitation.channelId}?huddle=1`}};
          void Promise.resolve().then(async()=>{
            const preferences=await NotificationPreference.findOne({userId,workspaceId:context.workspaceId}).select('global').lean();
            if(preferences?.global?.enabled===false)return;
            await Promise.all([
              preferences?.global?.mobilePush===false?null:sendViaExpo(userId,payload),
              preferences?.global?.desktopPush===false?null:sendToUser(userId,payload),
            ]);
          })
            .catch(()=>logger.warn('Huddle call push failed',{userId,huddleId:invitation.huddleId}));
        },
      });
      logger.info('Huddle invitations processed',{workspaceId:String(context.workspaceId),channelId,huddleId:String(state.huddle._id),sent:result.sent});
      return result;
    } catch(error){logger.error('Huddle invitations failed',{channelId,code:error.code || 'HUDDLE_INVITATION',message:error.message});return {sent:0,error:'Invitations could not be delivered. Copy the meeting link or try Invite again.'};}
  },
  onAudioReady:async(context,channelId,state)=>{
    try {
      return await huddleGroupChatService.ensureGroupChatForHuddleJoin({
        workspaceId:context.workspaceId,
        channelId,
        huddleId:state.huddle._id,
        joiningUserId:context.user._id,
      });
    } catch(error) {
      logger.error('Failed to ensure huddle group chat',{channelId,huddleId:String(state.huddle?._id),error:error.message});
      return null;
    }
  },
  authorize:async(context,channelId)=>{
    await initializeHuddles();
    const user=await ChatUser.findById(context.user?._id).select('_id name avatar isActive').lean();
    if(!user?.isActive) throw new ForbiddenError('User is inactive');
    context.user=user;
    const membership=await WorkspaceMembership.findOne({userId:context.user._id,workspaceId:context.workspaceId,isActive:true}).lean();
    if(!membership) throw new ForbiddenError('Workspace membership is required');
    context.membership=membership;
    try {
      const channel=await channelService.getChannelById(channelId,context.user._id,context.workspaceId,membership);
      if(channel.isArchived) throw new ForbiddenError('Channel is archived');
    } catch(error) {
      if(error.statusCode!==403) throw error;
      const channel=await Channel.findOne({_id:channelId,workspaceId:context.workspaceId}).select('isArchived').lean();
      if(!channel || channel.isArchived) throw error;
      const nowDate=new Date();
      const activeHuddle=await Huddle.findOne({
        workspaceId:context.workspaceId,
        channelId,
        status:'active',
        $or:[
          {attendees:context.user._id},
          {pendingInvites:{$elemMatch:{userId:context.user._id,expiresAt:{$gt:nowDate}}}},
        ],
      }).select('_id').lean();
      if(!activeHuddle) throw error;
    }
  },
  repository:{
    active:async(workspaceId,channelId)=>{
      const row=await Huddle.findOne({workspaceId,channelId,status:'active'}).lean();
      return row ? JSON.parse(JSON.stringify(row)) : null;
    },
    start:async(context,channelId,input={})=>{
      const callType=input?.callType==='video'?'video':'audio';
      let row;
      try {row=await Huddle.findOneAndUpdate({workspaceId:context.workspaceId,channelId,status:'active'},{$setOnInsert:{startedBy:context.user._id,hostId:context.user._id,startedAt:new Date(),callType,allowMultipleScreenSharing:false,maxConcurrentScreenShares:1}},{upsert:true,returnDocument:'after',setDefaultsOnInsert:true}).lean();}
      catch(error) {if(error.code!==11000) throw error; row=await Huddle.findOne({workspaceId:context.workspaceId,channelId,status:'active'}).lean();}
      if(row) await startHuddleMessage(row,{messages:Message,users:ChatUser,channels:Channel,publish:emitToChannel,serialize:messageSocketPayload});
      return JSON.parse(JSON.stringify(row));
    },
    attend:(id,userId)=>Huddle.updateOne({_id:id},{$addToSet:{attendees:userId}}),
    transferHost:async(id,fromHostId,toHostId)=>{
      const updated=await Huddle.findOneAndUpdate(
        {
          _id:id,
          status:'active',
          $or:[
            {hostId:fromHostId},
            {hostId:null,startedBy:fromHostId},
            {hostId:{$exists:false},startedBy:fromHostId},
          ],
        },
        {$set:{hostId:toHostId}},
        {returnDocument:'after'},
      ).select('hostId startedBy').lean();
      if(updated) return String(updated.hostId || updated.startedBy || toHostId);
      const current=await Huddle.findOne({_id:id,status:'active'}).select('hostId startedBy').lean();
      return current ? String(current.hostId || current.startedBy || toHostId) : String(toHostId);
    },
    screenSharingPolicy:async(id,allowMultipleScreenSharing,maxConcurrentScreenShares)=>{
      const row=await Huddle.findOneAndUpdate(
        {_id:id,status:'active'},
        {$set:{allowMultipleScreenSharing:Boolean(allowMultipleScreenSharing),maxConcurrentScreenShares:allowMultipleScreenSharing?2:1}},
        {returnDocument:'after'},
      ).lean();
      return row ? JSON.parse(JSON.stringify(row)) : null;
    },
    notes:async(id,text,version)=>{
      const current=await Huddle.findOne({_id:id,status:'active',notesVersion:version}).select('notesMessageId').lean();
      if(!current)throw new ValidationError('Notes changed. Reopen notes to load the latest version before saving.');
      const row=await Huddle.findOneAndUpdate({_id:id,status:'active',notesVersion:version},{$set:{notes:text,notesMessageId:current.notesMessageId || new Types.ObjectId()},$inc:{notesVersion:1}},{returnDocument:'after'}).lean();
      if(!row)throw new ValidationError('Notes changed. Reopen notes to load the latest version before saving.');
      await publishHuddleNotes(row,{messages:Message,users:ChatUser,channels:Channel,publish:emitToChannel,serialize:messageSocketPayload});
      return JSON.parse(JSON.stringify(row));
    },
    end:async id=>{
      const huddle=await Huddle.findById(id).lean();
      if(!huddle)return;
      await completeHuddle(huddle,{messages:Message,users:ChatUser,huddles:Huddle,channels:Channel,publish:emitToChannel,serialize:messageSocketPayload});
    },
  },
  publish:(workspaceId,channelId,state)=>{
    logger.info('Huddle lifecycle updated',{workspaceId,channelId,huddleId:state.huddle?._id || state.endedHuddleId || null,event:state.huddle?'active':'ended',participants:state.participants.length,revision:state.revision,...(state.endedReason?{reason:state.endedReason,action:state.triggerAction}:{})});
    publishHuddleState(workspaceId,channelId,state);
  },
});
export default engine;
