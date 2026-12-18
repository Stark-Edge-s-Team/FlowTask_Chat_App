import { leaveVisibilityFilter } from '../reporting/leaveVisibility.js';
import mongoose from 'mongoose';
import {
  MESSAGE_CONTENT_TYPES,
  ATTACHMENT_SOURCES,
  MENTION_TYPES,
} from '../../config/constants.js';

const { Schema, model } = mongoose;

/**
 * Message — individual chat message within a channel or thread.
 *
 * Design decisions:
 *  - Reactions are embedded (6-10 types max, avoids join overhead)
 *  - Attachments are embedded (max ~10 per message in practice)
 *  - Soft-delete preserves audit trail and thread integrity
 *  - Edit history capped at 10 entries per spec
 *  - FlowTask references link messages to originating domain events
 */

const attachmentSchema = new Schema({
  fileName: { type: String, required: true },
  originalName: { type: String, required: true },
  mimeType: { type: String, required: true },
  fileSize: { type: Number, required: true },
  url: { type: String, required: true },
  thumbnailUrl: { type: String, default: null },
  source: {
    type: String,
    enum: Object.values(ATTACHMENT_SOURCES),
    required: true,
  },
  // Only populated for FlowTask-linked files — metadata reference only, never copied
  flowTaskAttachmentId: { type: String, default: null },
}, { _id: true });

const mentionSchema = new Schema({
  type: {
    type: String,
    enum: Object.values(MENTION_TYPES),
    required: true,
  },
  targetId: { type: String, required: true },
  name: { type: String, required: true },
}, { _id: false });

const reactionSchema = new Schema({
  emoji: {
    type: String,
    required: true,
  },
  userIds: [{
    type: Schema.Types.ObjectId,
    ref: 'ChatUser',
  }],
  count: {
    type: Number,
    default: 0,
  },
}, { _id: false });

const editHistorySchema = new Schema({
  content: { type: String, required: true },
  htmlContent: { type: String },
  editedAt: { type: Date, default: Date.now },
  editedBy: { type: Schema.Types.ObjectId, ref: 'ChatUser' },
}, { _id: false });

const flowTaskRefSchema = new Schema({
  entityType: {
    type: String,
    enum: ['card', 'comment', 'board', 'announcement', 'subtask'],
  },
  entityId: { type: String },
}, { _id: false });

const activityMetaSchema = new Schema({
  eventType: {
    type: String,
    enum: [
      'TASK_CREATED', 'TASK_UPDATED', 'TASK_DELETED',
      'TASK_ASSIGNED', 'TASK_COMMENTED', 'TASK_STATUS_CHANGED',
      'TASK_DUE_DATE_CHANGED', 'TIME_ENTRY_ADDED', 'TIME_ENTRY_UPDATED', 'TIME_ENTRY_DELETED',
      'LOGGED_TIME_ADDED', 'LOGGED_TIME_UPDATED', 'LOGGED_TIME_DELETED',
      'ESTIMATED_TIME_ADDED', 'ESTIMATED_TIME_UPDATED', 'ESTIMATED_TIME_DELETED',
      'BILLED_TIME_ADDED', 'BILLED_TIME_UPDATED', 'BILLED_TIME_DELETED',
      'ANNOUNCEMENT_CREATED',
      'SUBTASK_CREATED', 'SUBTASK_COMPLETED', 'SUBTASK_DELETED',
      'SUBTASK_ASSIGNED',
      'SUBTASK_UPDATED',
      'NANO_CREATED', 'NANO_COMPLETED', 'NANO_DELETED',
      'NANO_ASSIGNED',
      'ATTACHMENT_ADDED',
      // 'CANVAS_CREATED', 'CANVAS_UPDATED', 'CANVAS_DELETED', 'CANVAS_COMMENTED',
    ],
  },
  taskId: { type: String, default: null },
  projectId: { type: String, default: null },
  departmentId: { type: String, default: null },
  projectName: { type: String, default: null },
  taskTitle: { type: String, default: null },
  // canvasId: { type: String, default: null },
  // canvasTitle: { type: String, default: null },
  // blockId: { type: String, default: null },
  actorName: { type: String, default: null },
  actorId: { type: Schema.Types.ObjectId, ref: 'ChatUser', default: null },
  actorFlowTaskUserId: { type: String, default: null },
  profileUpdatedAt: { type: Date, default: null },
  targetUserId: { type: Schema.Types.ObjectId, ref: 'ChatUser', default: null },
  targetFlowTaskUserId: { type: String, default: null },
  targetProfileUpdatedAt: { type: Date, default: null },
  actionType: { type: String, default: null },
  timeEntryId: { type: String, default: null },
  entryType: { type: String, default: null },
  entityType: { type: String, default: null },
  entityName: { type: String, default: null },
  entryNote: { type: String, default: null },
  oldValue: { type: String, default: null },
  newValue: { type: String, default: null },
  currentMinutes: { type: Number, default: null },
  previousMinutes: { type: Number, default: null },
  totalMinutes: { type: Number, default: null },
  loggedTotalMinutes: { type: Number, default: null },
  estimationTotalMinutes: { type: Number, default: null },
  billedTotalMinutes: { type: Number, default: null },
  actorAvatar: { type: String, default: null },
  announcementId: { type: String, default: null },
  announcementTitle: { type: String, default: null },
  announcementDescription: { type: String, default: null },
  category: { type: String, default: null },
  priority: { type: String, default: null },
  // Field-level diffs for TASK_UPDATED: { title: {old, new}, priority: {old, new}, ... }
  changedFields: { type: Schema.Types.Mixed, default: null },
  // Subtask/nano hierarchy
  subtaskTitle: { type: String, default: null },
  parentTaskTitle: { type: String, default: null },
  nanoTitle: { type: String, default: null },
  // Attachment info
  fileName: { type: String, default: null },
}, { _id: false });

const gifMetaSchema = new Schema({
  provider: { type: String, required: true }, // e.g. 'giphy'
  providerId: { type: String, required: true },
  gifUrl: { type: String, required: true },
  previewUrl: { type: String, required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  title: { type: String, default: '' },
}, { _id: false });

const audioMetaSchema = new Schema({
  duration: { type: Number },
  audioUrl: { type: String },
}, { _id: false });

const videoMetaSchema = new Schema({
  duration: { type: Number },
  videoUrl: { type: String },
  thumbnailUrl: { type: String },
  width: { type: Number },
  height: { type: Number },
}, { _id: false });

const messageSchema = new Schema({
  // ─── Client Message ID (for deduplication) ─────────────────────────────
  clientMessageId: {
    type: String,
    sparse: true,
    unique: true,
    index: true,
  },

  // ─── Workspace Scope (multi-tenant isolation) ─────────────────────────
  workspaceId: {
    type: Schema.Types.ObjectId,
    ref: 'Workspace',
    required: true,
    index: true,
  },

  channelId: {
    type: Schema.Types.ObjectId,
    ref: 'Channel',
    required: true,
    // index: removed — covered by compound { workspaceId: 1, channelId: 1, createdAt: -1 }
  },
  // If this message is a thread reply, threadId points to the Thread document.
  // Root messages have threadId = null.
  threadId: {
    type: Schema.Types.ObjectId,
    ref: 'Thread',
    default: null,
    // index: removed — covered by compound { threadId: 1, createdAt: 1 }
  },
  // If this message is a quote reply, parentMessageId points to the specific message being quoted.
  parentMessageId: {
    type: Schema.Types.ObjectId,
    ref: 'Message',
    default: null,
  },
  // Canonical backend-generated snapshot of the quoted message for rendering (so if parent is deleted, quote persists).
  // Only set when this message is actually a quote-reply — do not default an empty object on every message.
  replyTo: {
    type: new Schema({
      messageId: { type: Schema.Types.ObjectId, default: null },
      authorId: { type: Schema.Types.ObjectId, ref: 'ChatUser', default: null },
      senderName: { type: String, default: null },
      profileUpdatedAt: { type: Date, default: null },
      content: { type: String, default: null },
      attachment: {
        fileId: { type: Schema.Types.ObjectId, default: null },
        type: { type: String, default: null },
        name: { type: String, default: null },
        url: { type: String, default: null },
        thumbnailUrl: { type: String, default: null },
      },
    }, { _id: false }),
    default: undefined,
  },
  authorId: {
    type: Schema.Types.ObjectId,
    ref: 'ChatUser',
    required: true,
  },
  // Denormalized sender snapshot — avoids populate on reads
  senderSnapshot: {
    name: { type: String },
    profileUpdatedAt: { type: Date, default: null },
    avatar: { type: String, default: null },
  },
  content: {
    type: String,
    default: '',
  },
  htmlContent: {
    type: String,
    default: '',
  },
  contentType: {
    type: String,
    enum: Object.values(MESSAGE_CONTENT_TYPES),
    default: MESSAGE_CONTENT_TYPES.TEXT,
  },
  // Links message to a FlowTask entity (task, comment, etc.)
  flowTaskRef: {
    type: flowTaskRefSchema,
    default: null,
  },
  reportingEventId: { type: String },
  reportingDigest: String,
  reportingDigestVersion: { type: Number, default: 1 },
  reportingRevision: { type: Number, default: 1 },
  reportingMeta: { type: new Schema({ eventType: String, occurredAt: Date, timezone: String, workDateKey: String, employeeName: String, employeeId: Schema.Types.ObjectId, flowTaskUserId: String, attendanceSessionId: String, historySchemaVersion: Number, leaveRequestId: String, leaveRetracted: Boolean }, { _id: false }), default: null },
  // Structured metadata for activity/system messages (UI rendering context)
  activityMeta: {
    type: activityMetaSchema,
    default: null,
  },
  canvasMeta: {
    type: new Schema({
      canvasId: { type: String, required: true },
      title: { type: String, default: 'Untitled Canvas' },
      shareToken: { type: String, default: null },
      permission: { type: String, default: 'view' },
      previewText: { type: String, default: null },
    }, { _id: false }),
    default: null,
  },
  huddleMeta: {
    type: new Schema({kind:{type:String,enum:['active','notes','summary']},huddleId:Schema.Types.ObjectId,startedAt:Date,endedAt:Date,callType:{type:String,enum:['audio','video'],default:'audio'},notes:String,
      attendees:[{type:Schema.Types.ObjectId,ref:'ChatUser'}]}, {_id:false}),
    default:null,
  },
  gifMeta: {
    type: gifMetaSchema,
    default: null,
  },      
  audioMeta: {
    type: audioMetaSchema,
    default: null,
  },
  videoMeta: {
    type: videoMetaSchema,
    default: null,
  },
  attachments: {
    type: [attachmentSchema],
    default: [],
    validate: {
      validator: (v) => v.length <= 10,
      message: 'Maximum 10 attachments per message',
    },
  },
  mentions: {
    type: [mentionSchema],
    default: [],
  },
  reactions: {
    type: [reactionSchema],
    default: [],
  },
  // ─── Delivery Status (DM-only) ───
  status: {
    type: String,
    enum: ['sending', 'sent', 'delivered', 'seen'],
    default: 'sent',
  },
  deliveredAt: {
    type: Date,
    default: null,
  },
  seenAt: {
    type: Date,
    default: null,
  },
  readBy: [{
    userId: { type: Schema.Types.ObjectId, ref: 'ChatUser' },
    readAt: { type: Date, default: Date.now },
  }],

  // Denormalized reply count (for root messages that start threads)
  replyCount: {
    type: Number,
    default: 0,
  },

  // ─── Edit tracking ───
  isEdited: {
    type: Boolean,
    default: false,
  },
  editHistory: {
    type: [editHistorySchema],
    default: [],
    validate: {
      validator: (v) => v.length <= 10,
      message: 'Maximum 10 edit history entries',
    },
  },

  // ─── Pinning ───
  isPinned: {
    type: Boolean,
    default: false,
  },
  pinnedBy: {
    type: Schema.Types.ObjectId,
    ref: 'ChatUser',
    default: null,
  },
  pinnedAt: {
    type: Date,
    default: null,
  },

  // ─── Soft delete ───
  isDeleted: {
    type: Boolean,
    default: false,
  },
  deletedAt: {
    type: Date,
    default: null,
  },
  deletedBy: {
    type: Schema.Types.ObjectId,
    ref: 'ChatUser',
    default: null,
  },
  visibleTo: [{
    type: Schema.Types.ObjectId,
    ref: 'ChatUser',
    index: true
  }],

  // ─── Forward Metadata ───
  forwardMeta: {
    isForwarded: { type: Boolean, default: false },
    originalMessageId: { type: Schema.Types.ObjectId, ref: 'Message', default: null },
    forwardedBy: { type: Schema.Types.ObjectId, ref: 'ChatUser', default: null },
    forwardedAt: { type: Date, default: null },
    originalSenderId: { type: Schema.Types.ObjectId, ref: 'ChatUser', default: null },
    originalSenderName: { type: String, default: null },
    profileUpdatedAt: { type: Date, default: null },
    originalChannelId: { type: Schema.Types.ObjectId, ref: 'Channel', default: null },
    originalChannelName: { type: String, default: null },
    originalChannelType: { type: String, default: null },
    customMessage: { type: String, default: null },
  },

  // Cryptographic Security & Search (SaaS Enterprise Level)
  isEncrypted: {
    type: Boolean,
    default: false,
    index: true,
  },
  encryptionVersion: {
    type: Number,
    default: null,
  },
  searchTokens: [{
    type: String,
  }],
  hasLink: {
    type: Boolean,
    default: false,
  },
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
});

// ─── Indexes (all workspace-scoped) ──────────────────────────────────────────
messageSchema.index({ workspaceId: 1, channelId: 1, reportingEventId: 1 }, { unique: true, partialFilterExpression: { reportingEventId: { $type: 'string' } } });
// Primary query: channel messages ordered by time (cursor-based pagination)
messageSchema.index({ workspaceId: 1, searchTokens: 1 }, { sparse: true });
messageSchema.index({ workspaceId: 1, isEncrypted: 1 }, { sparse: true });
messageSchema.index({ workspaceId: 1, 'replyTo.authorId': 1 });
messageSchema.index({ workspaceId: 1, 'activityMeta.actorId': 1 });
messageSchema.index({ workspaceId: 1, 'activityMeta.actorFlowTaskUserId': 1 });
messageSchema.index({ workspaceId: 1, 'activityMeta.targetUserId': 1 });
messageSchema.index({ workspaceId: 1, 'activityMeta.targetFlowTaskUserId': 1 });
messageSchema.index({ workspaceId: 1, 'forwardMeta.originalSenderId': 1 });
messageSchema.index({ workspaceId: 1, channelId: 1, createdAt: -1 });
// Thread replies ordered by time
messageSchema.index({ workspaceId: 1, threadId: 1, createdAt: 1 }, { sparse: true });
// Author's messages (for user activity view)
messageSchema.index({ workspaceId: 1, authorId: 1, createdAt: -1 });
// Pinned messages per channel
messageSchema.index({ workspaceId: 1, channelId: 1, isPinned: 1 }, { sparse: true });
// FlowTask entity reference lookup (find messages for a specific task)
messageSchema.index(
  { workspaceId: 1, 'flowTaskRef.entityType': 1, 'flowTaskRef.entityId': 1 },
  { sparse: true },
);
// Full-text search
messageSchema.index({ content: 'text' });
// Workspace + time for global workspace queries
messageSchema.index({ workspaceId: 1, createdAt: -1 });
// Delivery status lookup for DM channels
messageSchema.index({ workspaceId: 1, channelId: 1, status: 1 }, { sparse: true });
// Partial index for active (non-deleted) messages
messageSchema.index(
  { workspaceId: 1, channelId: 1, createdAt: -1, isDeleted: 1 },
  { partialFilterExpression: { isDeleted: false } },
);
messageSchema.index({ workspaceId: 1, channelId: 1, visibleTo: 1 });
// Forward metadata lookup
messageSchema.index({ 'forwardMeta.isForwarded': 1 }, { sparse: true });

// ─── Virtuals ────────────────────────────────────────────────────────────────
messageSchema.virtual('author', {
  ref: 'ChatUser',
  localField: 'authorId',
  foreignField: '_id',
  justOne: true,
});

messageSchema.virtual('fileReferences', {
  match: { contextType: { $ne: 'canvas' } },
  ref: 'FileReference',
  localField: '_id',
  foreignField: 'messageId',
  options: { sort: { order: 1, createdAt: 1 } },
});

// ─── Instance Methods ────────────────────────────────────────────────────────
messageSchema.methods.addReaction = function (emoji, userId) {
  const existing = this.reactions.find((r) => r.emoji === emoji);
  if (existing) {
    if (!existing.userIds.some((id) => id.toString() === userId.toString())) {
      existing.userIds.push(userId);
      existing.count = existing.userIds.length;
    }
  } else {
    this.reactions.push({ emoji, userIds: [userId], count: 1 });
  }
  return this;
};

messageSchema.methods.removeReaction = function (emoji, userId) {
  const existing = this.reactions.find((r) => r.emoji === emoji);
  if (existing) {
    existing.userIds = existing.userIds.filter((id) => id.toString() !== userId.toString());
    existing.count = existing.userIds.length;
    if (existing.count === 0) {
      this.reactions = this.reactions.filter((r) => r.emoji !== emoji);
    }
  }
  return this;
};

// Intermediate source messages are retained for audit/reconciliation. They are
// never exposed through channel pagination, direct GET, population or search.
// Only the integration migrator can opt into reading those source records.
const hiddenReportingTypes = ['tracking.work_started', 'tracking.work_switched', 'tracking.break_started', 'tracking.work_resumed'];
messageSchema.pre(/^find|^countDocuments|^distinct/, async function () {
  this.and([await leaveVisibilityFilter(this.getOptions())]);
  if (!this.getOptions().includeReportingActivity) this.and([{ 'reportingMeta.eventType': { $nin: hiddenReportingTypes } }]);
});
messageSchema.pre('aggregate', async function () {
  this.pipeline().unshift({ $match: await leaveVisibilityFilter(this.options) });
  if (!this.options.includeReportingActivity) this.pipeline().unshift({ $match: { 'reportingMeta.eventType': { $nin: hiddenReportingTypes } } });
});
messageSchema.index({ workspaceId: 1, channelId: 1, 'reportingMeta.attendanceSessionId': 1, 'reportingMeta.eventType': 1 });

const Message = mongoose.models.Message || model('Message', messageSchema);

export default Message;
