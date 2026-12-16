import { randomUUID } from 'node:crypto';
import ScheduledMessage from '../modules/messages/ScheduledMessage.model.js';
import messageService from '../modules/messages/message.service.js';
import { emitToUser } from '../sockets/socketManager.js';
import { SOCKET_EVENTS } from '../config/constants.js';
import { registerQueue, addJob } from './jobQueue.service.js';
import redisManager from '../config/redisManager.js';
import logger from '../utils/logger.js';

const QUEUE_NAME = 'scheduled-messages';
const DELIVERY_LEASE_MS = 5 * 60 * 1000;
const REDIS_POLL_MS = 30000;
const FALLBACK_POLL_MS = 2000;
let stopPolling;

export async function deliverScheduledMessage({ id, workspaceId, authorId }) {
  const claim = randomUUID();
  const scheduled = await ScheduledMessage.claimDelivery({
    id, workspaceId, authorId, claim,
    leaseUntil: new Date(Date.now() + DELIVERY_LEASE_MS),
  });
  if (!scheduled) return null;

  let message;
  try {
    message = await messageService.sendMessage({
      channelId: scheduled.channelId,
      authorId: scheduled.authorId,
      content: scheduled.content,
      htmlContent: scheduled.htmlContent,
      threadId: scheduled.threadId,
      workspaceId: scheduled.workspaceId,
      attachments: scheduled.attachments.map(attachment => ({
        ...attachment.toObject(),
        originalName: attachment.fileName || 'attachment',
        source: 'chat_upload',
      })),
      fileReferences: scheduled.attachments.map(attachment => attachment.fileId).filter(Boolean),
      mentions: scheduled.mentions.map(mention => ({
        userId: mention.targetId, username: mention.name, type: mention.type,
      })),
    }, { scheduledDeliveryId: scheduled.deliveryMessageId });
  } catch (error) {
    // Keep the lease after an ambiguous failure. Recovery checks the durable
    // message ID before attempting delivery again.
    if (error.name === 'ValidationError' || [400, 403, 404, 422].includes(error.statusCode)) {
      const result = await ScheduledMessage.finishDelivery(scheduled, claim, {
        status: 'failed', failedReason: 'Failed to send scheduled message',
      });
      if (result.modifiedCount && !authorId) {
        emitToUser(String(scheduled.authorId), SOCKET_EVENTS.SCHEDULED_MESSAGE_FAILED, {
          scheduledMessageId: String(scheduled._id),
          channelId: String(scheduled.channelId),
          reason: 'Failed to send scheduled message',
        }, String(scheduled.workspaceId));
      }
    }
    throw error;
  }

  const result = await ScheduledMessage.finishDelivery(scheduled, claim, {
    status: 'sent', sentMessageId: message._id, failedReason: null,
  });
  if (result.modifiedCount) {
    emitToUser(String(scheduled.authorId), SOCKET_EVENTS.SCHEDULED_MESSAGE_SENT, {
      scheduledMessageId: String(scheduled._id),
      message,
      channelId: String(scheduled.channelId),
      workspaceId: String(scheduled.workspaceId),
    }, String(scheduled.workspaceId));
  }
  const scheduledMessage = scheduled.toObject();
  delete scheduledMessage.deliveryClaim;
  delete scheduledMessage.deliveryLeaseUntil;
  delete scheduledMessage.deliveryMessageId;
  return { message, scheduledMessage: { ...scheduledMessage, status: 'sent', sentMessageId: message._id } };
}

async function processDueMessages() {
  const due = await ScheduledMessage.findDueMessages(20);
  for (const scheduled of due) {
    try {
      await deliverScheduledMessage({ id: scheduled._id, workspaceId: scheduled.workspaceId });
    } catch (error) {
      logger.warn('Scheduled message delivery failed', {
        scheduledId: scheduled._id, code: error.code || error.name,
      });
    }
  }
}

async function processQueuedMessage(job) {
  const { scheduledMessageId, workspaceId } = job.data;
  // Existing delayed jobs have just the server-generated ID. Read their
  // authoritative workspace before making the scoped delivery claim.
  const query = { _id: scheduledMessageId };
  if (workspaceId) query.workspaceId = workspaceId;
  const scheduled = await ScheduledMessage.findOne(query).select('workspaceId status scheduledAt').lean();
  if (!scheduled || scheduled.status !== 'pending') return;
  if (scheduled.scheduledAt > new Date()) return; // The MongoDB poll covers edits.
  await deliverScheduledMessage({ id: scheduled._id, workspaceId: scheduled.workspaceId });
}

registerQueue(QUEUE_NAME, processQueuedMessage, { concurrency: 5 });

export async function enqueueScheduledMessage(scheduled) {
  if (redisManager.getSharedClient()?.status !== 'ready') return;
  await addJob(QUEUE_NAME, {
    scheduledMessageId: String(scheduled._id),
    workspaceId: String(scheduled.workspaceId),
  }, {
    delay: Math.max(0, scheduled.scheduledAt.getTime() - Date.now()),
    jobId: 'sched-' + scheduled._id,
    removeOnComplete: true,
    removeOnFail: { count: 50 },
  });
}

export function startScheduledMessageProcessor() {
  if (stopPolling) return;
  let stopped = false;
  let timer;
  const poll = async () => {
    try {
      await processDueMessages();
    } catch (error) {
      logger.warn('Scheduled message poll failed', { code: error.code || error.name });
    }
    if (stopped) return;
    const interval = redisManager.getSharedClient()?.status === 'ready'
      ? REDIS_POLL_MS : FALLBACK_POLL_MS;
    timer = setTimeout(poll, interval);
    timer.unref();
  };

  stopPolling = () => {
    stopped = true;
    clearTimeout(timer);
  };
  void poll();
}

export function stopScheduledMessageProcessor() {
  stopPolling?.();
  stopPolling = undefined;
}
