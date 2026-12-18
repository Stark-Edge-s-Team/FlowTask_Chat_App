import Message from './Message.model.js';
import MessageReaction from './MessageReaction.model.js';
import Thread from '../threads/Thread.model.js';
import { injectWorkspaceFilter, injectWorkspaceFilterRequired } from '../../middleware/workspaceContext.js';
import mongoose from 'mongoose';
import { encryptMessageData, decryptMessageData, decryptMessages } from '../../services/encryption/messageEncryption.service.js';
import { encrypt, isEncrypted, generateSearchTokens } from '../../services/encryption/crypto.service.js';

/**
 * Message Repository — data access layer for Message documents.
 * Encapsulates all Mongoose queries for messages.
 * Uses cursor-based pagination for real-time feed performance.
 * All query methods accept an optional workspaceId for multi-tenant scoping.
 *
 * Reactions are dual-written to both Message.reactions[] (embedded)
 * and the MessageReaction collection for scalability.
 */

class MessageRepository {
  /**
   * Create a new message.
   * @param {object} data
   * @returns {Promise<Message>}
   */
  async create(data, { preloadedAuthor = null, session } = {}) {
    if (data.clientMessageId) {
      const existing = await Message.findOne({ clientMessageId: data.clientMessageId });
      if (existing) {
        const populated = await existing.populate([
          { path: 'authorId', select: 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt' },
          { path: 'activityMeta.actorId', select: 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt' },
          { path: 'activityMeta.targetUserId', select: 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt' },
        ]);
        return decryptMessageData(populated, data.workspaceId);
      }
    }
    const encryptedData = encryptMessageData(data, data.workspaceId);
    const message = new Message(encryptedData);
    await message.save({ session });
    if (preloadedAuthor && !data.activityMeta?.actorId && !data.activityMeta?.targetUserId) {
      const plain = message.toObject();
      plain.authorId = {
        _id: preloadedAuthor._id,
        name: preloadedAuthor.name,
        email: preloadedAuthor.email,
        avatar: preloadedAuthor.avatar,
        flowTaskUserId: preloadedAuthor.flowTaskUserId,
        onlineStatus: preloadedAuthor.onlineStatus,
        flowTaskProfileUpdatedAt: preloadedAuthor.flowTaskProfileUpdatedAt,
      };
      return decryptMessageData(plain, data.workspaceId);
    }
    const populated = await message.populate([
      { path: 'authorId', select: 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt' },
      { path: 'activityMeta.actorId', select: 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt' },
      { path: 'activityMeta.targetUserId', select: 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt' },
    ]);
    return decryptMessageData(populated, data.workspaceId);
  }

  /**
   * Check for a recent duplicate activity message in the same channel.
   * Used to prevent double-inserts when both the typed and legacy webhook
   * events are received within a short window.
   * @param {string|ObjectId} channelId
   * @param {string} eventType  - activityMeta.eventType
   * @param {string} taskId     - activityMeta.taskId (string)
   * @param {number} [windowMs=30000] - look-back window in milliseconds
   * @returns {Promise<boolean>} true if a duplicate exists
   */
  async findRecentActivityDuplicate(channelId, eventType, taskId, optionsOrWindow = 30000) {
    const windowMs = typeof optionsOrWindow === 'number' ? optionsOrWindow : (optionsOrWindow?.windowMs ?? 30000);
    const oldValue = typeof optionsOrWindow === 'object' ? optionsOrWindow?.oldValue : undefined;
    const newValue = typeof optionsOrWindow === 'object' ? optionsOrWindow?.newValue : undefined;
    const timeEntryId = typeof optionsOrWindow === 'object' ? optionsOrWindow?.timeEntryId : undefined;
    const since = new Date(Date.now() - windowMs);
    const filter = {
      channelId,
      'activityMeta.eventType': eventType,
      'activityMeta.taskId': taskId,
      isDeleted: { $ne: true },
    };
    if (timeEntryId) {
      filter['activityMeta.timeEntryId'] = String(timeEntryId);
      if (!String(eventType).endsWith('_ADDED')) {
        filter.createdAt = { $gte: since };
      }
    } else {
      filter.createdAt = { $gte: since };
      if (oldValue !== undefined) filter['activityMeta.oldValue'] = oldValue;
      if (newValue !== undefined) filter['activityMeta.newValue'] = newValue;
    }
    const exists = await Message.exists(filter);
    return !!exists;
  }

  /**
   * Find message by ID.
   * @param {string} id
   * @param {object} [options]
   * @param {boolean} [options.populate=true]
   * @returns {Promise<Message|null>}
   */
  async findById(id, { populate = true, workspaceId } = {}) {
    if (!mongoose.isValidObjectId(id)) {
      return null;
    }

    // _id is a globally-unique Mongo ObjectId, so an unscoped match can
    // never return a different tenant's document — see
    // channel.repository.js#findById for the same reasoning. workspaceId,
    // when passed, is still applied as a defense-in-depth check.
    const filter = workspaceId ? { _id: id, workspaceId } : { _id: id };
    const query = Message.findOne(filter);
    if (populate) {
      query.populate('authorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt');
      query.populate({
        path: 'fileReferences',
        populate: { path: 'fileId' }
      });
    }
    const doc = await query.exec();
    return doc ? decryptMessageData(doc, workspaceId || doc.workspaceId) : null;
  }

  /**
   * Get channel messages with cursor-based pagination.
   * Returns messages in descending order (newest first for initial load).
   *
   * @param {string} channelId
   * @param {object} options
   * @param {string|null} [options.cursor] - Message _id to paginate from
   * @param {number} [options.limit=80]
   * @param {'before'|'after'} [options.direction='before'] - Load before or after cursor
   * @param {string} [options.workspaceId]
   * @returns {Promise<Message[]>}
   */
 async getChannelMessages(
  channelId,
  { cursor = null, limit = 80, direction = 'before', workspaceId, userId, isAdmin = false } = {}
) {
  const objectUserId = userId ? new mongoose.Types.ObjectId(userId) : null;

  let filter = {
    channelId,
    threadId: null,
    ...(workspaceId && { workspaceId })
  };

  //  ADMIN - see everything
  if (!isAdmin) {
    filter.$or = [
      { visibleTo: { $exists: false } },
      { visibleTo: { $size: 0 } },
      ...(objectUserId
        ? [{ visibleTo: { $in: [objectUserId] } }]
        : [])
    ];
  }

  if (cursor && mongoose.isValidObjectId(cursor)) {
    filter._id = direction === 'before'
      ? { $lt: cursor }
      : { $gt: cursor };
  }

  const sortOrder = direction === 'after' ? 1 : -1;

  const rawMessages = await Message.find(filter)
    .sort({ _id: sortOrder })
    .limit(limit + 1)
    .populate('authorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
    .populate({
      path: 'fileReferences',
      populate: { path: 'fileId' }
    })
    .lean();

  const hasMore = rawMessages.length > limit;
  const messages = hasMore ? rawMessages.slice(0, limit) : rawMessages;

  if (direction === 'before') {
    messages.reverse();
  }

  // Compute cursor from the primary page boundary before injecting out-of-window quoted parents.
  const boundaryDoc = direction === 'after'
    ? messages[messages.length - 1]
    : messages[0];
  const nextCursor = hasMore && boundaryDoc ? boundaryDoc._id.toString() : null;

  // Normalize empty replyTo objects (legacy docs / schema defaults) to null
  for (const m of messages) {
    if (m.replyTo && !m.replyTo.messageId && !m.parentMessageId && !m.replyTo.senderName && !m.replyTo.content) {
      const att = m.replyTo.attachment;
      const hasAtt = att && (att.url || att.thumbnailUrl || att.name || att.fileId);
      if (!hasAtt) m.replyTo = null;
    }
  }

  // Ensure quoted parent messages stay visible in the channel timeline after refresh.
  // Quote-replies can reference older parents that fall outside the current page window.
  const presentIds = new Set(messages.map((m) => m._id.toString()));
  const missingParentIds = [];
  for (const m of messages) {
    const parentId = (m.parentMessageId || m.replyTo?.messageId)?.toString?.()
      || (m.parentMessageId || m.replyTo?.messageId);
    if (!parentId) continue;
    const idStr = parentId.toString();
    if (!presentIds.has(idStr) && mongoose.isValidObjectId(idStr)) {
      missingParentIds.push(idStr);
      presentIds.add(idStr); // de-dupe
    }
  }

  if (missingParentIds.length > 0) {
    const parentFilter = {
      _id: { $in: missingParentIds.map((id) => new mongoose.Types.ObjectId(id)) },
      channelId,
      threadId: null,
      ...(workspaceId && { workspaceId }),
    };
    const parents = await Message.find(parentFilter)
      .populate('authorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate({
        path: 'fileReferences',
        populate: { path: 'fileId' },
      })
      .lean();

    if (parents.length > 0) {
      messages.push(...parents);
      messages.sort((a, b) => {
        const aId = a._id.toString();
        const bId = b._id.toString();
        return aId < bId ? -1 : aId > bId ? 1 : 0;
      });
    }
  }

  // Order delayed attendance reporting cards by their original event timestamp
  // (reportingMeta.occurredAt) rather than delayed server insertion order.
  if (messages.some((m) => m.reportingMeta?.occurredAt)) {
    messages.sort((a, b) => {
      const aHasReport = Boolean(a.reportingMeta?.occurredAt);
      const bHasReport = Boolean(b.reportingMeta?.occurredAt);
      if (aHasReport || bHasReport) {
        const aTime = new Date(a.reportingMeta?.occurredAt || a.createdAt).getTime();
        const bTime = new Date(b.reportingMeta?.occurredAt || b.createdAt).getTime();
        if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
          return aTime - bTime;
        }
      }
      const aId = a._id.toString();
      const bId = b._id.toString();
      return aId < bId ? -1 : aId > bId ? 1 : 0;
    });
  }

  // Enrich root messages that have replies with thread participant data
  // so the ThreadPreview in the UI can show replier avatars without extra requests.
  const rootIds = messages.filter((m) => m.replyCount > 0).map((m) => m._id);
  if (rootIds.length > 0) {
    const threads = await Thread.find({ rootMessageId: { $in: rootIds }, ...(workspaceId && { workspaceId }) })
      .populate('participantIds', 'name avatar')
      .lean();
    const threadByRoot = {};
    for (const t of threads) {
      threadByRoot[t.rootMessageId.toString()] = t;
    }
    for (const m of messages) {
      const t = threadByRoot[m._id.toString()];
      if (t) {
        m.lastReplyAt = t.lastReplyAt || m.lastReplyAt || null;
        m.threadParticipants = (t.participantIds || []).map((p) => ({
          _id: p._id,
          name: p.name,
          avatar: p.avatar || null,
        }));
      }
    }
  }

  const items = await decryptMessages(messages, workspaceId);
  return { items, hasMore, nextCursor };
}

  /**
   * Get message context around a target message in a channel.
   * Returns [older..., target, newer...] in chronological order.
   */
  async getMessagesAround(channelId, messageId, { limit = 20, workspaceId } = {}) {
    const scopedTargetFilter = injectWorkspaceFilterRequired(
      { _id: messageId, channelId },
      workspaceId,
      'message around query',
    );

    const target = await Message.findOne(scopedTargetFilter)
      .populate('authorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate({
        path: 'fileReferences',
        populate: { path: 'fileId' },
      })
      .lean();

    if (!target) return null;

    const safeLimit = Math.min(Math.max(Number(limit) || 20, 4), 80);
    const beforeLimit = Math.floor(safeLimit / 2);
    const afterLimit = safeLimit - beforeLimit;

    const beforeFilter = injectWorkspaceFilterRequired(
      {
        channelId,
        isDeleted: false,
        threadId: null,
        $or: [
          { createdAt: { $lt: target.createdAt } },
          { createdAt: target.createdAt, _id: { $lt: target._id } },
        ],
      },
      workspaceId,
      'message around before query',
    );

    const afterFilter = injectWorkspaceFilterRequired(
      {
        channelId,
        isDeleted: false,
        threadId: null,
        $or: [
          { createdAt: { $gt: target.createdAt } },
          { createdAt: target.createdAt, _id: { $gt: target._id } },
        ],
      },
      workspaceId,
      'message around after query',
    );

    const beforeRaw = await Message.find(beforeFilter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(beforeLimit + 1)
      .populate('authorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate({
        path: 'fileReferences',
        populate: { path: 'fileId' },
      })
      .lean();

    const afterRaw = await Message.find(afterFilter)
      .sort({ createdAt: 1, _id: 1 })
      .limit(afterLimit + 1)
      .populate('authorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate({
        path: 'fileReferences',
        populate: { path: 'fileId' },
      })
      .lean();

    const hasMoreBefore = beforeRaw.length > beforeLimit;
    const hasMoreAfter = afterRaw.length > afterLimit;

    const before = beforeRaw.slice(0, beforeLimit).reverse();
    const after = afterRaw.slice(0, afterLimit);

    const decryptedTarget = decryptMessageData(target, workspaceId);
    const decryptedBefore = decryptMessages(before, workspaceId);
    const decryptedAfter = decryptMessages(after, workspaceId);
    return {
      messages: [...decryptedBefore, decryptedTarget, ...decryptedAfter],
      highlightedMessageId: decryptedTarget._id.toString(),
      hasMoreBefore,
      hasMoreAfter,
    };
  }

  /**
   * Get thread replies with cursor-based pagination.
   * Returns replies in ascending order (oldest first for thread reading).
   *
   * @param {string} threadId
   * @param {object} options
   * @param {string|null} [options.cursor]
   * @param {number} [options.limit=30]
   * @returns {Promise<Message[]>}
   */
  async getThreadReplies(threadId, { cursor = null, limit = 30, workspaceId } = {}) {
    const filter = injectWorkspaceFilterRequired(
      { threadId },
      workspaceId,
      'thread replies query',
    );

    if (cursor && mongoose.isValidObjectId(cursor)) {
      filter._id = { $gt: cursor };
    }

    const replies = await Message.find(filter)
      .sort({ createdAt: 1 })
      .limit(limit)
      .populate('authorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate({
        path: 'fileReferences',
        populate: { path: 'fileId' }
      })
      .lean();
    return decryptMessages(replies, workspaceId);
  }

  /**
   * Update message content (for editing).
   * @param {string} messageId
   * @param {object} updates
   * @returns {Promise<Message|null>}
   */
  async update(messageId, updates, workspaceId) {
    const filter = injectWorkspaceFilter({ _id: messageId }, workspaceId);
    const encryptedUpdates = { ...updates };
    if (updates.content && !isEncrypted(updates.content)) {
      encryptedUpdates.content = encrypt(updates.content, workspaceId);
      encryptedUpdates.isEncrypted = true;
      encryptedUpdates.searchTokens = generateSearchTokens(updates.content, workspaceId);
      encryptedUpdates.hasLink = Boolean(/https?:\/\//i.test(updates.content));
    }
    if (updates.htmlContent && !isEncrypted(updates.htmlContent)) {
      encryptedUpdates.htmlContent = encrypt(updates.htmlContent, workspaceId);
    }
    if (updates.$push && updates.$push.editHistory) {
      const hist = updates.$push.editHistory;
      encryptedUpdates.$push = {
        ...updates.$push,
        editHistory: {
          ...hist,
          content: hist.content ? encrypt(hist.content, workspaceId) : hist.content,
          ...(hist.htmlContent ? { htmlContent: encrypt(hist.htmlContent, workspaceId) } : {}),
        },
      };
    }
    const doc = await Message.findOneAndUpdate(filter, encryptedUpdates, { returnDocument: 'after' })
      .populate('authorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate({
        path: 'fileReferences',
        populate: { path: 'fileId' }
      })
      .exec();
    return doc ? decryptMessageData(doc, workspaceId || doc.workspaceId) : null;
  }

  /** Atomically advance a receipt without overwriting a concurrent read receipt. */
  async markDelivered(messageId, workspaceId, deliveredAt) {
    const filter = injectWorkspaceFilterRequired({ _id: messageId, status: 'sent', isDeleted: false }, workspaceId);
    return Message.updateOne(filter, { $set: { status: 'delivered', deliveredAt } });
  }

  /**
   * Soft-delete a message.
   * @param {string} messageId
   * @param {string} deletedBy - ChatUser _id
   * @returns {Promise<Message|null>}
   */
  async softDelete(messageId, deletedBy, workspaceId) {
    const filter = injectWorkspaceFilter({ _id: messageId }, workspaceId);

    const msg = await Message.findOne(filter);
    if (!msg) return null;

    const isActivity = msg.contentType === 'activity' || msg.contentType === 'system' || msg.contentType === 'bot' || !!msg.activityMeta;

    const updatePayload = {
      isDeleted: true,
      deletedAt: new Date(),
      deletedBy,
    };

    if (!isActivity) {
      updatePayload.content = '[Message deleted]';
      updatePayload.htmlContent = '<p>[Message deleted]</p>';
    }

    const updated = await Message.findOneAndUpdate(
      filter,
      updatePayload,
      { returnDocument: 'after' }
    )
      .populate('authorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .lean();

    if (!updated) return null;

    //  Normalize IDs (VERY IMPORTANT for frontend matching)
    updated._id = updated._id.toString();
    updated.channelId = updated.channelId?.toString();
    updated.workspaceId = updated.workspaceId?.toString();

    if (updated.visibleTo) {
      updated.visibleTo = updated.visibleTo.map(id => id.toString());
    }

    return updated;
  }

  /**
   * Pin a message.
   * @param {string} messageId
   * @param {string} pinnedBy - ChatUser _id
   * @returns {Promise<Message|null>}
   */
  async pin(messageId, pinnedBy, workspaceId) {
    const filter = injectWorkspaceFilter({ _id: messageId }, workspaceId);
    return Message.findOneAndUpdate(
      filter,
      { isPinned: true, pinnedBy, pinnedAt: new Date() },
      { returnDocument: 'after' },
    ).exec();
  }

  /**
   * Unpin a message.
   * @param {string} messageId
   * @returns {Promise<Message|null>}
   */
  async unpin(messageId, workspaceId) {
    const filter = injectWorkspaceFilter({ _id: messageId }, workspaceId);
    return Message.findOneAndUpdate(
      filter,
      { isPinned: false, pinnedBy: null, pinnedAt: null },
      { returnDocument: 'after' },
    ).exec();
  }

  /**
   * Get pinned messages for a channel.
   * @param {string} channelId
   * @param {string} [workspaceId]
   * @returns {Promise<Message[]>}
   */
  async getPinnedMessages(channelId, workspaceId) {
    const filter = injectWorkspaceFilterRequired(
      { channelId, isPinned: true, isDeleted: false },
      workspaceId,
      'pinned messages query',
    );
    const pinned = await Message.find(filter)
      .sort({ pinnedAt: -1 })
      .populate('authorId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate('pinnedBy', 'name avatar email flowTaskProfileUpdatedAt')
      .populate({
        path: 'fileReferences',
        populate: {
          path: 'fileId',
          select: 'secureUrl originalName mimeType fileSize thumbnailUrl resourceType',
        },
      })
      .lean();
    return decryptMessages(pinned, workspaceId);
  }

  /**
   * Add reaction to a message (atomic operation).
   * Dual-writes to both embedded array and MessageReaction collection.
   * @param {string} messageId
   * @param {string} emoji
   * @param {string} userId - ChatUser _id
   * @returns {Promise<Message|null>}
   */
  async addReaction(messageId, emoji, userId) {
    // Write to MessageReaction collection
    const msg = await Message.findById(messageId).select('channelId workspaceId').lean();
    if (msg) {
      await MessageReaction.findOneAndUpdate(
        { messageId, emoji, userId },
        { $setOnInsert: { messageId, emoji, userId, channelId: msg.channelId, workspaceId: msg.workspaceId } },
        { upsert: true },
      ).catch(() => {}); // non-critical — embedded array is primary for now
    }

    // First try to add to existing reaction entry (embedded)
    const result = await Message.findOneAndUpdate(
      {
        _id: messageId,
        'reactions.emoji': emoji,
        'reactions.userIds': { $ne: userId },
      },
      {
        $push: { 'reactions.$.userIds': userId },
        $inc: { 'reactions.$.count': 1 },
      },
      { returnDocument: 'after' },
    );

    if (result) return result;

    // If emoji doesn't exist yet, add new reaction entry
    const added = await Message.findOneAndUpdate(
      {
        _id: messageId,
        'reactions.emoji': { $ne: emoji },
      },
      {
        $push: {
          reactions: { emoji, userIds: [userId], count: 1 },
        },
      },
      { returnDocument: 'after' },
    );

    // If both updates returned null, user already reacted — return as-is
    return added || Message.findById(messageId);
  }

  /**
   * Remove reaction from a message (atomic operation).
   * Dual-writes to both embedded array and MessageReaction collection.
   * @param {string} messageId
   * @param {string} emoji
   * @param {string} userId - ChatUser _id
   * @returns {Promise<Message|null>}
   */
  async removeReaction(messageId, emoji, userId) {
    // Remove from MessageReaction collection
    await MessageReaction.deleteOne({ messageId, emoji, userId }).catch(() => {});

    const message = await Message.findOneAndUpdate(
      {
        _id: messageId,
        'reactions.emoji': emoji,
        'reactions.userIds': userId,
      },
      {
        $pull: { 'reactions.$.userIds': userId },
        $inc: { 'reactions.$.count': -1 },
      },
      { returnDocument: 'after' },
    );

    if (!message) return null;

    // Clean up empty reaction entries
    await Message.updateOne(
      { _id: messageId },
      { $pull: { reactions: { count: { $lte: 0 } } } },
    );

    return Message.findById(messageId);
  }

  /**
   * Get detailed reaction data for a specific message + emoji,
   * including the list of users who reacted (populated from ChatUser).
   * This returns the filtered reaction (not the whole message), sourced
   * from the server/database so clients never rely on local/stale data.
   *
   * @param {string} messageId
   * @param {string} emoji
   * @returns {Promise<{emoji: string, count: number, users: Array}>}
   */
  async getReaction(messageId, emoji) {
    const reactionDocs = await MessageReaction.find({ messageId, emoji })
      .populate('userId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .lean();

    const users = reactionDocs
      .map((doc) => doc.userId)
      .filter((u) => u && u._id);

    return { emoji, count: users.length, users };
  }

  /**
   * Search messages by content.
   * @param {string} query
   * @param {object} options
   * @param {string} [options.channelId] - Scope to specific channel
   * @param {number} [options.limit=20]
   * @param {string} [options.workspaceId]
   * @returns {Promise<Message[]>}
   */
  async search(query, { channelId = null, channelIds = null, limit = 20, workspaceId } = {}) {
    const filter = injectWorkspaceFilterRequired({
      $text: { $search: query },
      isDeleted: false,
    }, workspaceId, 'message search query');
    if (channelId) filter.channelId = channelId;
    else if (channelIds && channelIds.length > 0) filter.channelId = { $in: channelIds };

    const searchResults = await Message.find(filter, { score: { $meta: 'textScore' } })
      .sort({ score: { $meta: 'textScore' } })
      .limit(limit)
      .populate('authorId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate('activityMeta.actorId', 'name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .populate('activityMeta.targetUserId', 'name email avatar flowTaskUserId flowTaskProfileUpdatedAt')
      .populate({
        path: 'fileReferences',
        populate: { path: 'fileId' }
      })
      .populate('channelId', 'name slug type')
      .lean();
    return decryptMessages(searchResults, workspaceId);
  }

  /**
   * Find messages by FlowTask entity reference.
   * @param {string} entityType
   * @param {string} entityId
   * @returns {Promise<Message[]>}
   */
  async findByFlowTaskRef(entityType, entityId, workspaceId) {
    const strId = entityId?.toString();
    return Message.find({
      workspaceId,
      $or: [
        { 'flowTaskRef.entityType': entityType, 'flowTaskRef.entityId': strId },
        { 'flowTaskRef.entityType': entityType, 'flowTaskRef.entityId': entityId },
        ...(entityType === 'card' ? [{ 'activityMeta.taskId': strId }, { 'activityMeta.taskId': entityId }] : [])
      ],
      isDeleted: false,
    }).lean();
  }

  /**
   * Count messages in a channel after a given message ID.
   * Used for unread count calculation.
   * @param {string} channelId
   * @param {string} afterMessageId
   * @returns {Promise<number>}
   */
  async countAfter(channelId, afterMessageId) {
    return Message.countDocuments({
      channelId,
      _id: { $gt: afterMessageId },
      isDeleted: false,
    });
  }

  /**
   * Get the latest message in a channel.
   * @param {string} channelId
   * @returns {Promise<Message|null>}
   */
  async getLatestInChannel(channelId, workspaceId) {
    if (!workspaceId) {
      throw new Error('message.repository#getLatestInChannel: workspaceId is required — refusing an unscoped lookup.');
    }
    const filter = { channelId, isDeleted: false, workspaceId };

    const doc = await Message.findOne(filter)
      .sort({ createdAt: -1 })
      .populate({
        path: 'fileReferences',
        populate: { path: 'fileId' }
      })
      .lean();
    return doc ? decryptMessageData(doc, workspaceId) : null;
  }

  /**
   * Get the latest non-deleted message for multiple channels efficiently.
   * @param {string[]} channelIds
   * @param {string} [workspaceId]
   * @returns {Promise<Map<string, object>>} Map of channelId -> message object
   */
  async getLatestMessagesForChannels(channelIds, workspaceId) {
    if (!channelIds || channelIds.length === 0) return new Map();
    if (!workspaceId) {
      throw new Error('message.repository#getLatestMessagesForChannels: workspaceId is required — refusing an unscoped lookup.');
    }

    const filter = {
      channelId: { $in: channelIds.map(id => new mongoose.Types.ObjectId(id)) },
      isDeleted: false,
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
    };

    const latestMessages = await Message.aggregate([
      { $match: filter },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$channelId', latest: { $first: '$$ROOT' } } }
    ]);

    const result = new Map();
    for (const item of latestMessages) {
      result.set(item._id.toString(), decryptMessageData(item.latest, workspaceId));
    }
    return result;
  }

  /**
   * Increment reply count on a root message.
   * @param {string} messageId
   * @returns {Promise<void>}
   */
  async incrementReplyCount(messageId) {
    await Message.updateOne(
      { _id: messageId },
      { $inc: { replyCount: 1 } },
    );
  }
}

export default new MessageRepository();
