import mongoose from 'mongoose';

const { Schema, model } = mongoose;

/**
 * ScheduledMessage — messages queued for future delivery.
 *
 * A cron job or BullMQ worker processes pending messages when scheduledAt ≤ now.
 * Once sent, status changes to 'sent' and the actual messageId is recorded.
 */

const scheduledMessageSchema = new Schema({
  channelId: {
    type: Schema.Types.ObjectId,
    ref: 'Channel',
    required: true,
  },
  authorId: {
    type: Schema.Types.ObjectId,
    ref: 'ChatUser',
    required: true,
  },
  workspaceId: {
    type: Schema.Types.ObjectId,
    ref: 'Workspace',
    required: true,
  },
  content: {
    type: String,
    required: true,
  },
  htmlContent: {
    type: String,
    default: '',
  },
  threadId: {
    type: Schema.Types.ObjectId,
    ref: 'Thread',
    default: null,
  },
  scheduledAt: {
    type: Date,
    required: true,
    index: true,
  },
  status: {
    type: String,
    enum: ['pending', 'processing', 'sent', 'cancelled', 'failed'],
    default: 'pending',
  },
  sentMessageId: {
    type: Schema.Types.ObjectId,
    ref: 'Message',
    default: null,
  },
  failedReason: {
    type: String,
    default: null,
  },
  deliveryClaim: { type: String, select: false },
  deliveryLeaseUntil: { type: Date, select: false },
  deliveryMessageId: { type: Schema.Types.ObjectId, select: false },
  // Stored by value (not by ref) so attachments survive FileAsset cleanup
  // between scheduling time and delivery time.
  attachments: [{
    fileId: { type: Schema.Types.ObjectId, ref: 'FileAsset' },
    fileName: { type: String, maxlength: 255 },
    mimeType: { type: String, maxlength: 100 },
    fileSize: { type: Number },
    url: { type: String },
    thumbnailUrl: { type: String },
  }],
  mentions: [{
    targetId: { type: String },
    name: { type: String },
    type: { type: String, enum: ['user', 'channel'], default: 'user' },
  }],
}, {
  timestamps: true,
});

// ─── Indexes ─────────────────────────────────────────────────────────────────
// Find pending messages due for delivery
scheduledMessageSchema.index({ status: 1, scheduledAt: 1 });
const deliveryLeaseIndex = { status: 1, deliveryLeaseUntil: 1 };
scheduledMessageSchema.index(deliveryLeaseIndex);
// User's scheduled messages
scheduledMessageSchema.index({ authorId: 1, workspaceId: 1, status: 1 });

// ─── Statics ─────────────────────────────────────────────────────────────────
scheduledMessageSchema.statics.findDueMessages = function (limit = 100) {
  const now = new Date();
  return this.find({
    $or: [
      { status: 'pending', scheduledAt: { $lte: now } },
      { status: 'processing', deliveryLeaseUntil: { $lte: now } },
    ],
  })
    .sort({ scheduledAt: 1 })
    .limit(limit)
    .select('_id workspaceId');
};

scheduledMessageSchema.statics.claimDelivery = function ({ id, workspaceId, authorId, claim, leaseUntil }) {
  const now = new Date();
  const scope = { _id: id, workspaceId };
  if (authorId) {
    scope.authorId = authorId;
    scope.status = { $in: ['pending', 'failed'] };
  } else {
    scope.$or = [
      { status: 'pending', scheduledAt: { $lte: now } },
      { status: 'processing', deliveryLeaseUntil: { $lte: now } },
    ];
  }
  return this.findOneAndUpdate(
    scope,
    [{ $set: {
      status: 'processing', deliveryClaim: claim, deliveryLeaseUntil: leaseUntil,
      // Message IDs define timeline order. Reserve one when delivery first
      // starts, then reuse it even if delivery is interrupted after insert.
      deliveryMessageId: { $ifNull: ['$deliveryMessageId', new mongoose.Types.ObjectId()] },
    } }],
    { returnDocument: 'after', updatePipeline: true },
  ).select('+deliveryMessageId');
};

scheduledMessageSchema.statics.finishDelivery = function (scheduled, claim, outcome) {
  return this.updateOne(
    { _id: scheduled._id, workspaceId: scheduled.workspaceId, status: 'processing', deliveryClaim: claim },
    { $set: outcome, $unset: { deliveryClaim: '', deliveryLeaseUntil: '' } },
  );
};

const ScheduledMessage = model('ScheduledMessage', scheduledMessageSchema);

export function ensureScheduledMessageRecoveryIndex() {
  return ScheduledMessage.collection.createIndex(deliveryLeaseIndex);
}

export default ScheduledMessage;
