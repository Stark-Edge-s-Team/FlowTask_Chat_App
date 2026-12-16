import mongoose from 'mongoose';
const schema = new mongoose.Schema({
  workspaceId: {type:mongoose.Schema.Types.ObjectId,ref:'Workspace',required:true},
  channelId: {type:mongoose.Schema.Types.ObjectId,ref:'Channel',required:true},
  startedBy: {type:mongoose.Schema.Types.ObjectId,ref:'ChatUser',required:true},
  hostId: {type:mongoose.Schema.Types.ObjectId,ref:'ChatUser',default:null},
  status: {type:String,enum:['active','ended'],default:'active',required:true},
  callType: {type:String,enum:['audio','video'],default:'audio'},
  startedAt: {type:Date,default:Date.now}, endedAt: Date,
  notes: {type:String,default:'',maxlength:10000},
  notesVersion: {type:Number,default:0},
  notesMessageId: {type:mongoose.Schema.Types.ObjectId,default:null},
  presenceCheckpoint: {type:mongoose.Schema.Types.Mixed,select:false,default:null},
  mediaNodeId: {type:String,default:null},
  attendees: [{type:mongoose.Schema.Types.ObjectId,ref:'ChatUser'}],
  allowMultipleScreenSharing: {type:Boolean,default:false},
  maxConcurrentScreenShares: {type:Number,default:1,min:1,max:2},
  groupChannelId: {type:mongoose.Schema.Types.ObjectId,ref:'Channel',default:null},
  pendingInvites: [{
    userId: {type:mongoose.Schema.Types.ObjectId,ref:'ChatUser',required:true},
    invitedBy: {type:mongoose.Schema.Types.ObjectId,ref:'ChatUser',required:true},
    expiresAt: {type:Date,required:true},
  }],
}, {timestamps:true});
schema.index({workspaceId:1,channelId:1},{unique:true,partialFilterExpression:{status:'active'}});
schema.index({status:1,_id:1});
export default mongoose.models.Huddle || mongoose.model('Huddle',schema);
