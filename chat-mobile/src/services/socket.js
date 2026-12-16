import { invalidateReportingAccess, restoreReportingChannel, isVisibleReport } from './reportingAccess';
import {bindHuddleSocket} from './huddleSocketService';
import {useHuddleStore} from '../stores/huddleStore';
import { io } from 'socket.io-client';
import { AppState } from 'react-native';
import storage from './storage';
import ENV from '../config/environment';
import logger from '../utils/logger';
import { handleUserProfileUpdated } from './userProfileEvents';

// Track recently processed socket notification IDs to prevent duplicate counts
const seenNotificationEvents = new Map();
function isDuplicateNotificationEvent(notification) {
  const id = notification?._id || notification?.notificationId;
  if (!id) return false;
  const now = Date.now();
  for (const [seenId, seenAt] of seenNotificationEvents) {
    if (now - seenAt > 5 * 60 * 1000) seenNotificationEvents.delete(seenId);
  }
  const key = String(id);
  if (seenNotificationEvents.has(key)) return true;
  seenNotificationEvents.set(key, now);
  return false;
}
import {
  updateThreadReplyInCache,
  removeThreadReplyFromCache,
  addThreadReplyToCache,
  addReactionToThreadReplyCache,
  removeReactionFromThreadReplyCache,
  addMessageToCache,
  updateMessageInCache,
  updateMessageStatusInCache,
  removeMessageFromCache,
  reconcileMessageInCache,
  addReactionToMessageCache,
  removeReactionFromMessageCache,
  invalidateReactionDetails,
} from '../queries/cacheUtils';

// Dynamic getters to resolve require cycles
const useAuthStore = {
  get getState() { return require('../stores/authStore').useAuthStore.getState; },
  get setState() { return require('../stores/authStore').useAuthStore.setState; }
};
const useChatStore = {
  get getState() { return require('../stores/chatStore').useChatStore.getState; }
};
const useChannelStore = {
  get getState() { return require('../stores/channelStore').useChannelStore.getState; }
};
const useThreadStore = {
  get getState() { return require('../stores/threadStore').useThreadStore.getState; }
};
const useLaterStore = {
  get getState() { return require('../stores/laterStore').useLaterStore.getState; }
};
const useScheduledStore = {
  get getState() { return require('../stores/scheduledStore').useScheduledStore.getState; }
};
const useWorkspaceStore = {
  get getState() { return require('../stores/workspaceStore').useWorkspaceStore.getState; }
};
const useStarredStore = {
  get getState() { return require('../stores/useStarredStore').useStarredStore.getState; }
};
const queryClient = {
  get client() { return require('../queries/queryClient').queryClient; }
};
const queryKeys = {
  get keys() { return require('../queries/queryKeys').queryKeys; }
};

let socket = null;
let disposeHuddleSocket = null;
let isConnecting = false;
let currentWorkspaceId = null;

// Use ENV (which already resolves app.json extra + .env + production fallback)
const SOCKET_URL = ENV.SOCKET_URL;

logger.info('[Socket] Active SOCKET_URL:', SOCKET_URL);

export const updateSocketToken = (newToken) => {
  if (!newToken) return;
  if (socket) {
    socket.auth = { ...socket.auth, token: newToken };
    if (socket.connected) {
      socket.emit('auth:refresh', { token: newToken });
    }
  }
};

export const connectSocket = async () => {
  const token = useAuthStore.getState().accessToken;
  const workspaceId = useWorkspaceStore.getState().activeWorkspaceId || await storage.getItem('active_workspace_id');


  if (!token || !workspaceId) {
    logger.warn('[Socket] Missing token or workspaceId, cannot connect');
    return null;
  }

  // If already connected to the same workspace, return existing socket
  if (socket?.connected && currentWorkspaceId === workspaceId) {
    return socket;
  }

  // If connecting to a different workspace, disconnect first
  if (socket && currentWorkspaceId !== workspaceId) {
    disconnectSocket();
  }

  // Prevent multiple simultaneous connection attempts
  if (isConnecting) {
    return socket;
  }

  isConnecting = true;
  currentWorkspaceId = workspaceId;

  logger.info('[Socket] Creating new socket connection to:', SOCKET_URL);

  socket = io(SOCKET_URL, {
    auth: {
      token,
      workspaceId,
    },
    transports: ['websocket'],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    reconnectionAttempts: Infinity,
  });

  disposeHuddleSocket?.();
  disposeHuddleSocket=bindHuddleSocket(socket,()=>currentWorkspaceId);
  socket.on('connect', () => {
    logger.info('[Socket] ✅ Connected to server');
    isConnecting = false;
    useChatStore.getState().setConnectionStatus('connected');
    useAuthStore.getState().refreshUser().catch(error => logger.warn('[Socket] Profile refresh failed:', error?.message));
    
    // Server auto-joins all accessible channel rooms during handshake (socketManager.js).
    // Skipping the client-side channel:join loop avoids 2 extra DB queries per channel per reconnect.

    // Restore active conversation focus after (re)connect
    try {
      const { conversationPresence } = require('./conversationPresence');
      conversationPresence.reemitFocusIfNeeded();
    } catch (_) { /* noop */ }

    // Sync unread counts on connect/reconnect
    try {
      useChannelStore.getState().fetchUnreads?.();
    } catch (_) { /* noop */ }

    // Sync active channel messages on reconnect so missed delivery/read receipts are fetched
    try {
      const activeChannelId = useChannelStore.getState().activeChannelId;
      if (activeChannelId) {
        queryClient.client.invalidateQueries({ queryKey: queryKeys.keys.messages(activeChannelId) });
      }
    } catch (_) { /* noop */ }
  });

  socket.on('disconnect', (reason) => {
    logger.info('[Socket] ❌ Disconnected:', reason);
    isConnecting = false;
    useChatStore.getState().setConnectionStatus('disconnected');
    
    // Only clear socket reference if it was a server-initiated disconnect
    if (reason === 'io server disconnect') {
      socket = null;
      currentWorkspaceId = null;
    }
  });

  socket.on('connect_error', async (error) => {
    logger.error('[Socket] Connection error:', error?.message);
    isConnecting = false;
    useChatStore.getState().setConnectionStatus('disconnected');

    const msg = error?.message ? error.message.toLowerCase() : '';
    // A socket disconnection or handshake rejection must NEVER trigger application logout!
    // Instead, if the access token expired, attempt silent token refresh and re-authenticate.
    if (msg.includes('token') || msg.includes('auth') || msg.includes('unauthorized')) {
      logger.warn('[Socket] Auth error encountered on socket connection. Attempting silent token refresh without logout...');
      try {
        const { refreshAccessTokenSilently } = require('./tokenRefreshScheduler');
        const newToken = await refreshAccessTokenSilently();
        if (newToken && socket) {
          socket.auth = { ...socket.auth, token: newToken };
          socket.connect();
        }
      } catch (refreshErr) {
        logger.warn('[Socket] Silent refresh from socket connect_error deferred (preserving session):', refreshErr?.message);
      }
    }
  });

  socket.on('auth:expired', async (data) => {
    logger.warn('[Socket] Received auth:expired from server:', data?.message);
    try {
      const { refreshAccessTokenSilently } = require('./tokenRefreshScheduler');
      const newToken = await refreshAccessTokenSilently();
      if (newToken && socket) {
        socket.auth = { ...socket.auth, token: newToken };
        socket.connect();
      }
    } catch (err) {
      logger.warn('[Socket] Silent refresh on auth:expired failed (preserving session):', err?.message);
    }
  });

  // Workspace metadata can change in FlowTask, Chat desktop, web, or another
  // mobile session. Refresh the cached list so the active name/logo follows
  // the server immediately.
  socket.on('workspace:updated', ({ workspaceId: updatedWorkspaceId }) => {
    if (updatedWorkspaceId) {
      queryClient.client.invalidateQueries({ queryKey: queryKeys.keys.workspaces });
      useWorkspaceStore.getState().fetchWorkspaces().catch((error) => {
        logger.warn('[Socket] Failed to refresh workspace metadata:', error?.message);
      });
    }
  });

  // Message Events
  socket.on('message:create', ({ message }) => {
    const currentUserId = useAuthStore.getState().user?._id;
    const cid = message?.channelId?._id || message?.channelId;
    const channelIdStr = cid ? String(cid) : null;

    // Clear typing for the author as soon as their message arrives (before any early returns)
    const authorId = message?.authorId?._id || message?.authorId || message?.author?._id;
    if (channelIdStr && authorId) {
      useChatStore.getState().clearTyping(channelIdStr, authorId);
    }

    // Skip if THIS device's own message is already in cache as a pending optimistic entry
    // (it will be reconciled via message:ack or onSuccess instead)
    if (message.tempId && channelIdStr) {
      const cachedData = queryClient.client.getQueryData(queryKeys.keys.messages(channelIdStr));
      const pages = cachedData?.pages || [];
      const isLocalPending = pages.some(page =>
        page.items?.some(m => m._id === message.tempId)
      );
      if (isLocalPending) return;
    }
    // Safety: don't add thread replies to main chat
    if (message.threadId || !channelIdStr) return;

    addMessageToCache(channelIdStr, message);

    // Notify backend that this message was successfully delivered to this mobile client
    if (message?._id && authorId && String(authorId) !== String(currentUserId)) {
      socket.emit('message:delivered', {
        messageId: message._id,
        channelId: channelIdStr,
      });
    }

    // Presence-aware unread + auto-mark (parity with web UnreadManager)
    try {
      const { unreadManager } = require('./unreadManager');
      unreadManager.handleMessageReceived(message);
    } catch (err) {
      logger.debug('[Socket] unreadManager handleMessageReceived failed:', err?.message);
    }

    useChannelStore.getState().handleNewMessage(message);
  });

  socket.on('message:ack', ({ tempId, message, rootMessageId }) => {
    if (message.threadId) {
      // This ACK is for a thread reply — reconcile ONLY in the threadReplies cache,
      // NOT in the main channel messages cache, to avoid double-posting.
      const resolvedRootId = rootMessageId || message.threadId;
      const { reconcileThreadReplyInCache } = require('../queries/cacheUtils');
      if (reconcileThreadReplyInCache) {
        reconcileThreadReplyInCache(resolvedRootId, tempId, message);
      }
    } else {
      const cid = message.channelId?._id || message.channelId;
      if (cid) reconcileMessageInCache(String(cid), tempId, message);
    }
  });

  socket.on('reporting:leave-access-updated', ({ workspaceId }) => {
    if (workspaceId === useWorkspaceStore.getState().activeWorkspaceId) invalidateReportingAccess();
  });
  socket.on('reporting:access-updated', ({ workspaceId }) => {
    if (workspaceId === useWorkspaceStore.getState().activeWorkspaceId) invalidateReportingAccess();
  });
  socket.on('reporting:activity-updated', ({ workspaceId, channelId, messageId, reportingHistory }) => {
    try {
      if (workspaceId !== useWorkspaceStore.getState().activeWorkspaceId || reportingHistory?.viewerId !== useAuthStore.getState().user?._id) return;
      updateMessageInCache(channelId, { _id: messageId, reportingHistory });
      const store = require('../chat/store')?.useChatStore || require('../stores/chatStore')?.useChatStore;
      store?.getState?.()?.updateMessage?.({ _id: messageId, channelId, reportingHistory });
    } catch (err) {
      logger.warn('[Socket] Failed to update reporting activity:', err?.message);
    }
  });
  // FlowTask reporting corrections use the shared server's message:update event.
  socket.on('message:update', ({ message }) => {
    if (!isVisibleReport(message)) return;
    updateMessageInCache(message.channelId?._id || message.channelId, message);
  });
  socket.on('message:updated', (message) => {
    if (!isVisibleReport(message)) return;
    const channelId = message.channelId?._id || message.channelId;
    updateMessageInCache(channelId, message);
    // Also update if it's a thread reply
    if (message?.threadId) {
      updateThreadReplyInCache(message._id, message);
    }
  });

  socket.on('message:delete', ({ messageId, channelId, isDeleted }) => {
    if (channelId) {
      removeMessageFromCache(channelId, messageId, isDeleted === false);
    }
    // Also remove from thread replies
    removeThreadReplyFromCache(messageId);
  });

  socket.on('message:pinned', (payload) => {
    useChatStore.getState().handleMessagePinned?.(payload);
  });

  socket.on('message:unpinned', (payload) => {
    useChatStore.getState().handleMessageUnpinned?.(payload);
  });

  socket.on('message:status', ({ messageId, messageIds, channelId, status, deliveredAt, seenAt }) => {
    // 1. Update tick marks in TanStack Query messages cache (source of truth for ChatScreen)
    updateMessageStatusInCache(channelId, messageId, messageIds, status, { deliveredAt, seenAt });
    useChatStore.getState().updateMessageStatus?.(channelId, messageId, messageIds, status, { deliveredAt, seenAt });

    // 2. Update new chat receipts store (Message Info modal)
    try {
      const { useChatStore: useNewChatStore } = require('../chat/store');
      const ids = messageIds || (messageId ? [messageId] : []);
      ids.forEach(id => {
        if (status === 'delivered') {
          useNewChatStore.getState().addDeliveryReceipt(id, { userId: 'system', deliveredAt });
        } else if (status === 'seen' || status === 'read') {
          useNewChatStore.getState().addReadReceipt(id, { userId: 'system', readAt: seenAt });
        }
      });
    } catch (e) {}
  });

  // Delivery receipt updates
  socket.on('message:delivered', ({ messageId, channelId, userId, deliveredAt }) => {
    // 1. Update tick marks in TanStack Query messages cache
    updateMessageStatusInCache(channelId, messageId, [messageId], 'delivered', { deliveredAt });
    try {
      const store = useChatStore.getState();
      const messages = store?.messagesByChannel?.[channelId];
      if (messages && store?.updateMessageStatus) {
        store.updateMessageStatus(channelId, messageId, [messageId], 'delivered', { deliveredAt });
      }
    } catch (e) {}
    
    // 2. Update new chat receipts store (Message Info modal)
    try {
      const { useChatStore: useNewChatStore } = require('../chat/store');
      useNewChatStore.getState()?.addDeliveryReceipt?.(messageId, { userId, deliveredAt });
    } catch (e) {
      console.warn('[Socket] Could not update new chat receipts store on delivery:', e);
    }
  });

  // Read receipt updates
  socket.on('message:read', ({ messageId, channelId, userId, readAt }) => {
    // 1. Update tick marks in TanStack Query messages cache (use 'seen' to match MessageStatusTicks)
    updateMessageStatusInCache(channelId, messageId, [messageId], 'seen', { seenAt: readAt });
    try {
      const store = useChatStore.getState();
      const messages = store?.messagesByChannel?.[channelId];
      if (messages && store?.updateMessageStatus) {
        store.updateMessageStatus(channelId, messageId, [messageId], 'seen', { seenAt: readAt });
      }
    } catch (e) {}

    // 2. Update new chat receipts store (Message Info modal)
    try {
      const { useChatStore: useNewChatStore } = require('../chat/store');
      useNewChatStore.getState()?.addReadReceipt?.(messageId, { userId, readAt });
    } catch (e) {
      console.warn('[Socket] Could not update new chat receipts store on read:', e);
    }
  });

  // Typing Events
  socket.on('typing:start', ({ channelId, userId, name }) => {
    useChatStore.getState().setTyping(channelId, userId, name);
  });

  socket.on('typing:stop', ({ channelId, userId }) => {
    useChatStore.getState().clearTyping(channelId, userId);
  });

  // Channel Events
  socket.on('channel:added', ({ channel }) => {
    restoreReportingChannel(channel._id);
    useChannelStore.getState().addChannel(channel);
    socket.emit('channel:join', channel._id);
  });

  const handleChannelRemovedOrDeleted = ({ channelId }) => {
    invalidateReportingAccess({ channelId });
    useChannelStore.getState().removeChannel(channelId);
  };

  socket.on('channel:deleted', handleChannelRemovedOrDeleted);

  socket.on('channel:removed', ({ channelId }) => {
    invalidateReportingAccess({ channelId });
    useChannelStore.getState().removeChannel(channelId);
  });

  socket.on('channel:updated', ({ channelId, updates }) => {
    // Normalise channelId to a string — socket events carry ObjectId-serialised strings
    // but channel._id in the store may be stored differently depending on how it was fetched.
    const cidStr = channelId?.toString ? channelId.toString() : channelId;
    const store = useChannelStore.getState();
    try {
      // Channels live in the TanStack Query cache; updateChannel merges the
      // update into the cache AND syncs the per-user starredIds/pinnedIds when
      // isStarred/isPinned arrive (e.g. star toggles from other devices).
      store.updateChannel(cidStr, updates);
      // Membership-scoped visibility changes may add/remove channels entirely —
      // invalidate so the list refetches.
      if (updates?.visibility !== undefined && currentWorkspaceId) {
        queryClient.client.invalidateQueries({
          queryKey: queryKeys.keys.channels(currentWorkspaceId),
        });
      }
    } catch (err) {
      logger.error('[Socket] Failed to handle channel:updated:', err?.message || err);
    }
  });

  // Favorites (starred channels/messages) — keeps both useStarredStore and the
  // channelStore.starredIds list in sync when stars change on other devices.
  socket.on('favorite:added', ({ favorite }) => {
    try {
      useStarredStore.getState().handleFavoriteAdded(favorite);
      const targetId = favorite?.targetId?._id || favorite?.targetId;
      const targetType = favorite?.targetType;
      if (targetId && (targetType === 'channel' || targetType === 'private_channel' || targetType === 'project' || targetType === 'dm')) {
        useChannelStore.getState().updateStarredChannel(targetId, true);
      }
    } catch (err) {
      logger.error('[Socket] Failed to handle favorite:added:', err?.message || err);
    }
  });

  socket.on('favorite:removed', ({ favoriteId, targetType, targetId }) => {
    try {
      useStarredStore.getState().handleFavoriteRemoved(favoriteId, targetType, targetId);
      const targetIdStr = targetId?._id || targetId;
      if (targetIdStr && (targetType === 'channel' || targetType === 'private_channel' || targetType === 'project' || targetType === 'dm')) {
        useChannelStore.getState().updateStarredChannel(targetIdStr, false);
      }
    } catch (err) {
      logger.error('[Socket] Failed to handle favorite:removed:', err?.message || err);
    }
  });

  socket.on('channel:created', ({ channel }) => {
    if (channel) {
      useChannelStore.getState().addChannel(channel);
      if (socket && channel._id) {
        socket.emit('channel:join', channel._id);
      }
    }
  });

  // Custom Group Events
  socket.on('customGroup:created', ({ customGroup }) => {
    useChannelStore.getState().addCustomGroup(customGroup);
  });

  socket.on('customGroup:updated', ({ customGroup }) => {
    useChannelStore.getState().updateCustomGroup(customGroup);
  });

  socket.on('customGroup:deleted', ({ customGroupId }) => {
    useChannelStore.getState().removeCustomGroup(customGroupId);
  });

  // Category Events
  socket.on('category:created', (category) => {
    try {
      useChannelStore.getState().addCategory(category);
    } catch (err) {
      logger.error('[Socket] category:created error:', err.message);
    }
  });

  socket.on('category:updated', (category) => {
    try {
      useChannelStore.getState().updateCategory(category);
    } catch (err) {
      logger.error('[Socket] category:updated error:', err.message);
    }
  });

  socket.on('category:deleted', (categoryId) => {
    try {
      useChannelStore.getState().removeCategory(categoryId);
    } catch (err) {
      logger.error('[Socket] category:deleted error:', err.message);
    }
  });

  socket.on('category:reordered', (categoryOrders) => {
    try {
      const store = useChannelStore.getState();
      if (Array.isArray(categoryOrders) && store.applyCategoryReorder) {
        store.applyCategoryReorder(categoryOrders);
      } else {
        store.fetchCategories();
      }
    } catch (err) {
      logger.error('[Socket] category:reordered error:', err.message);
    }
  });

  socket.on('channel:list:invalidated', () => {
    try {
      useChannelStore.getState().fetchCategories();
    } catch (err) {
      logger.error('[Socket] channel:list:invalidated error:', err.message);
    }
  });

  // Thread Events
  socket.on('thread:created', ({ thread }) => {
    useThreadStore.getState().addThread(thread);
  });

  socket.on('thread:reply', ({ message, reply, rootMessageId }) => {
    // Server may emit as `message` or `reply` — handle both
    const threadReply = message || reply;
    if (!threadReply) return;
    useThreadStore.getState().handleNewThreadReply(threadReply);
    // Also add to thread replies list if we're viewing that thread
    const resolvedRootId = rootMessageId || threadReply.threadId;
    if (resolvedRootId) {
      addThreadReplyToCache(resolvedRootId, threadReply);
    }
  });

  socket.on('thread:resolved', ({ threadId }) => {
    useThreadStore.getState().updateThread(threadId, { isResolved: true });
  });

  socket.on('thread:unresolved', ({ threadId }) => {
    useThreadStore.getState().updateThread(threadId, { isResolved: false });
  });

  socket.on('thread:stats_updated', ({ rootMessageId, channelId, replyCount, lastReplyAt, participants, stats }) => {
    // Server may send flat fields or a stats object — handle both
    const statsObj = stats || { replyCount, lastReplyAt, participants };
    if (rootMessageId) {
      useThreadStore.getState().updateThreadStats(rootMessageId, statsObj);
    }
  });

  // Saved Message Events (server emits savedMessage:* — NOT saved:*)
  socket.on('savedMessage:added', ({ savedMessage }) => {
    if (savedMessage) {
      useLaterStore.getState().addSavedMessage(savedMessage);
    }
  });

  socket.on('savedMessage:removed', ({ messageId }) => {
    if (messageId) {
      useLaterStore.getState().removeSavedMessage(messageId);
    }
  });

  socket.on('savedMessage:statusUpdated', ({ messageId, status }) => {
    if (messageId && status) {
      // Use local-only update to avoid API feedback loop
      useLaterStore.getState().updateSavedMessageStatus(messageId, status);
    }
  });

  // Scheduled Message Events
  socket.on('scheduled:sent', (payload) => {
    const { scheduledMessageId, message } = payload;
    useScheduledStore.getState().handleScheduledSent(payload);
    // Add the sent message to chat if provided
    if (message) {
      useChatStore.getState().addMessage(message);
    }
  });

  socket.on('scheduled:cancelled', (payload) => {
    useScheduledStore.getState().handleScheduledCancelled(payload);
  });

  socket.on('scheduled:failed', (payload) => {
    const { scheduledMessageId, error } = payload;
    useScheduledStore.getState().handleScheduledFailed(payload);
    logger.error('[Socket] Scheduled message failed:', scheduledMessageId, error);
  });

  socket.on('scheduled:deleted', (payload) => {
    useScheduledStore.getState().handleScheduledCancelled(payload);
  });

  // Reaction Events (server sends userId as string, not user object)
  socket.on('reaction:add', ({ messageId, userId, emoji, channelId }) => {
    const user = useAuthStore.getState().user;
    const reactionUser = userId === user?._id ? { _id: user._id, name: user.name } : { _id: userId };
    addReactionToMessageCache(channelId, messageId, emoji, reactionUser);
    addReactionToThreadReplyCache(messageId, emoji, reactionUser);
    // Keep the open details popup (user list) live.
    invalidateReactionDetails(messageId, emoji);
  });

  socket.on('reaction:remove', ({ messageId, userId, emoji, channelId }) => {
    removeReactionFromMessageCache(channelId, messageId, emoji, userId);
    removeReactionFromThreadReplyCache(messageId, emoji, userId);
    invalidateReactionDetails(messageId, emoji);
  });

  // Notification Events
  socket.on('notification', ({ notification }) => {
    if (!notification) return;
    if (isDuplicateNotificationEvent(notification)) return;

    // Suppress in-app toast/local notification when actively viewing that chat
    // (mirrors web). Critical notifications still surface.
    try {
      const { conversationPresence } = require('./conversationPresence');
      const { useNotificationPrefStore } = require('../stores/notificationPrefStore');
      const notifChannelId =
        notification.channelId?._id || notification.channelId || notification.conversationId;
      const isCritical =
        ['reminder_overdue', 'system', 'bot_alert'].includes(notification.type);


      // Drop notification if channel/user is muted
      const mutedMap = useNotificationPrefStore.getState().mutedChannels || {};
      const notifIdStr = notifChannelId ? String(notifChannelId) : null;
      const senderIdStr = notification.senderId ? String(notification.senderId) : null;
      const isMuted = Boolean(
        (notifIdStr && mutedMap[notifIdStr]) ||
        (senderIdStr && mutedMap[senderIdStr])
      );
      if (isMuted && !isCritical) {
        return; // Suppress notification completely
      }

      if (
        !isCritical &&
        notifChannelId &&
        conversationPresence.isActive(notifChannelId)
      ) {
        return;
      }
    } catch (err) {
      logger.debug('[Socket] presence/mute check for notification failed:', err?.message);
    }

    const { useNotificationStore } = require('../stores/notificationStore');
    useNotificationStore.getState().addNotification(notification);

    // Show a local push notification when app is in the foreground.
    // (Background notifications are handled by the server's Expo Push service.)
    if (AppState.currentState === 'active' && notification.mobilePushEnabled !== false) {
      const { showLocalNotification } = require('./pushNotificationService');
      showLocalNotification({
        title: notification.title || 'New notification',
        body: notification.body || notification.messagePreview || '',
        data: {
          channelId: notification.channelId,
          messageId: notification.sourceId || notification.messageId,
          threadId: notification.threadId,
          type: notification.conversationType || notification.type,
          notificationId: notification._id,
          reportingEventType: notification.reportingEventType,
          workspaceId: notification.workspaceId || notification.deepLink?.workspaceId,
        },
      });
    }
  });

  socket.on('unread:updated', ({ channelId, unreadCount }) => {
    try {
      const { unreadManager } = require('./unreadManager');
      unreadManager.handleUnreadUpdate({ channelId, unreadCount });
    } catch (err) {
      if (channelId != null) {
        useChannelStore.getState().updateUnread(channelId, unreadCount);
      }
    }
    // Also refresh global notification unread count
    try {
      const { useNotificationStore } = require('../stores/notificationStore');
      useNotificationStore.getState().fetchUnreadCount();
    } catch (_) { /* noop */ }
  });

  socket.on('notification:dismiss', ({ notificationId }) => {
    try {
      if (!notificationId) return;
      const { useNotificationStore } = require('../stores/notificationStore');
      useNotificationStore.getState().dismissNotification?.(notificationId);
    } catch (err) {
      logger.error('[Socket] notification:dismiss handler error:', err.message);
    }
  });

  // ─── Notification Sync Events (cross-device) ─────────────────────────
  socket.on('notification:read:sync', (payload) => {
    try {
      const { useNotificationStore } = require('../stores/notificationStore');
      const store = useNotificationStore.getState();
      if (store.syncReadState) store.syncReadState(payload || {});
      else if (payload?.allRead) store.markAllAsReadLocal();
      else if (payload?.notificationId) store.markAsReadLocal(payload.notificationId);
    } catch (err) {
      logger.error('[Socket] notification:read:sync handler error:', err.message);
    }
  });

  // Sync global unread count updates
  socket.on('notification:unread:updated', ({ unreadCount, workspaceId }) => {
    try {
      const { useNotificationStore } = require('../stores/notificationStore');
      if (unreadCount !== undefined) {
        useNotificationStore.getState().setUnreadCount(unreadCount);
      }
    } catch (err) {
      logger.error('[Socket] notification:unread:updated handler error:', err.message);
    }
  });

  // ─── Presence Events ──────────────────────────────────────────────────────
  socket.on('presence:online', ({ userId, name }) => {
    import('../stores/workspaceStore').then(({ useWorkspaceStore }) => {
      useWorkspaceStore.getState().updateMemberProfile(userId, { onlineStatus: 'online' });
    });
  });

  socket.on('presence:offline', ({ userId }) => {
    import('../stores/workspaceStore').then(({ useWorkspaceStore }) => {
      useWorkspaceStore.getState().updateMemberProfile(userId, { onlineStatus: 'offline' });
    });
  });

  socket.on('presence:away', ({ userId }) => {
    import('../stores/workspaceStore').then(({ useWorkspaceStore }) => {
      useWorkspaceStore.getState().updateMemberProfile(userId, { onlineStatus: 'away' });
    });
  });

  socket.on('presence:sync', ({ users }) => {
    if (!users || !Array.isArray(users)) return;
    const presenceUpdates = {};
    users.forEach(u => {
      if (u.userId) {
        presenceUpdates[u.userId] = u.onlineStatus;
      }
      if (u.flowTaskUserId) {
        presenceUpdates[u.flowTaskUserId] = u.onlineStatus;
      }
      if (u._id) {
        presenceUpdates[u._id] = u.onlineStatus;
        // If this is the current user, update authStore
        const currentUser = useAuthStore.getState().user;
        if (currentUser && (currentUser._id === u._id || currentUser.flowTaskUserId === u.flowTaskUserId)) {
          useAuthStore.setState(state => ({
            user: { ...state.user, onlineStatus: u.onlineStatus, customStatus: u.customStatus !== undefined ? u.customStatus : state.user.customStatus }
          }));
        }
      }
    });

    if (Object.keys(presenceUpdates).length > 0) {
      import('../stores/workspaceStore').then(({ useWorkspaceStore }) => {
        useWorkspaceStore.getState().updatePresenceBatch(presenceUpdates);
      });
    }
    logger.log('[Socket] Initial presence synced', users.length, 'users');
  });

  socket.on('user:preferences_updated', ({ chatPreferences }) => {
    const currentUser = useAuthStore.getState().user;
    if (currentUser) {
      const updatedUser = { ...currentUser, chatPreferences: { ...currentUser.chatPreferences, ...chatPreferences } };
      useAuthStore.setState({ user: updatedUser });
      // We don't have direct access to storage here, but state is updated.
      // Next app reload will fetch it from server or it will be persisted if we add a helper.
    }
  });

  socket.on('notification:preferences:updated', ({ preferences }) => {
    try {
      const { useNotificationPrefStore } = require('../stores/notificationPrefStore');
      if (preferences) {
        useNotificationPrefStore.getState().fetchPreferences();
      }
    } catch (e) {
      logger.error('Failed to update notification prefs', e);
    }
  });

  socket.on('user:activated', ({ channelId }) => {
    try {
      const { queryClient } = require('../queries/queryClient');
      const queryKeys = require('../queries/queryKeys').default || require('../queries/queryKeys');
      if (queryClient && queryKeys && channelId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.channelMembers ? queryKeys.channelMembers(channelId) : ['channelMembers', channelId] });
      }
    } catch (err) {
      logger.error('[Socket] user:activated handler error:', err.message);
    }
  });

  // ─── Draft Sync Events (cross-device) ──────────────────────────────────
  socket.on('draft:updated', (draftPayload) => {
    try {
      const { channelId, html, text, workspaceId: wsId, threadId } = draftPayload;
      if (channelId && wsId) {
        const { useDraftStore } = require('../stores/draftStore');
        useDraftStore.getState().setDraft(channelId, html || '', text || '', wsId, threadId || null);
      }
    } catch (err) {
      logger.error('[Socket] draft:updated handler error:', err.message);
    }
  });

  socket.on('draft:deleted', ({ channelId, workspaceId: wsId, threadId }) => {
    try {
      if (channelId && wsId) {
        const { useDraftStore } = require('../stores/draftStore');
        useDraftStore.getState().clearDraft(channelId, wsId, threadId || null);
      }
    } catch (err) {
      logger.error('[Socket] draft:deleted handler error:', err.message);
    }
  });

  // ─── Role & Profile Update Events ──────────────────────────────────────
  socket.on('user:role_updated', ({ userId, oldRole, newRole, workspaceId }) => {
    const currentUserId = useAuthStore.getState().user?._id;
    if (userId === currentUserId) {
      invalidateReportingAccess();
      useAuthStore.getState().updateUserRole(newRole, workspaceId);
      const { queryClient } = require('../queries/queryClient');
      const { queryKeys } = require('../queries/queryKeys');
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces });
      logger.info('[Socket] User role updated', { userId, oldRole, newRole, workspaceId });
    }
  });

  socket.on('workspace:member_updated', ({ userId, newRole, workspaceId }) => {
    const { useWorkspaceStore } = require('../stores/workspaceStore');
    const store = useWorkspaceStore.getState();
    if (store.activeWorkspaceId === workspaceId) {
      store.updateMemberRoleInStore(userId, newRole);
    }
    logger.info('[Socket] Workspace member role updated', { userId, newRole, workspaceId });
  });

  socket.on('user:profile:updated', handleUserProfileUpdated);

  // ─── Canvas Events ──────────────────────────────────────────────────────────
  socket.on('canvas:title-updated', ({ canvasId, title }) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().handleSocketTitleUpdated({ canvasId, title });
    } catch (err) {
      logger.error('[Socket] canvas:title-updated error:', err.message);
    }
  });

  socket.on('canvas:deleted', ({ canvasId }) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().handleSocketDeleted({ canvasId });
    } catch (err) {
      logger.error('[Socket] canvas:deleted error:', err.message);
    }
  });

  socket.on('canvas:comment-created', (comment) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().handleSocketCommentCreated(comment);
    } catch (err) {
      logger.error('[Socket] canvas:comment-created error:', err.message);
    }
  });

  socket.on('canvas:comment-replied', (comment) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().handleSocketCommentReplied(comment);
    } catch (err) {
      logger.error('[Socket] canvas:comment-replied error:', err.message);
    }
  });

  socket.on('canvas:comment-resolved', ({ commentId }) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().handleSocketCommentResolved({ commentId });
    } catch (err) {
      logger.error('[Socket] canvas:comment-resolved error:', err.message);
    }
  });

  socket.on('canvas:saved-later', ({ canvasId }) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().handleSocketSavedLater({ canvasId });
    } catch (err) {
      logger.error('[Socket] canvas:saved-later error:', err.message);
    }
  });

  socket.on('canvas:unsaved-later', ({ canvasId }) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().handleSocketUnsavedLater({ canvasId });
    } catch (err) {
      logger.error('[Socket] canvas:unsaved-later error:', err.message);
    }
  });

  socket.on('canvas:presence', ({ users }) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().setPresence(users);
    } catch (err) {
      logger.error('[Socket] canvas:presence error:', err.message);
    }
  });

  socket.on('canvas:user-joined', ({ user }) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().addPresenceUser(user);
    } catch (err) {
      logger.error('[Socket] canvas:user-joined error:', err.message);
    }
  });

  socket.on('canvas:user-left', ({ userId }) => {
    try {
      const { useCanvasStore } = require('../stores/canvasStore');
      useCanvasStore.getState().removePresenceUser(userId);
    } catch (err) {
      logger.error('[Socket] canvas:user-left error:', err.message);
    }
  });

  // ─── Reconnect re-sync (Socket.IO v4 emits 'reconnect' on socket.io Manager) ─
  socket.io.on('reconnect', () => {
    logger.info('[Socket] Reconnected, re-syncing state...');
    useChatStore.getState().setConnectionStatus('connected');
    
    // Flush the offline message queue
    try {
      const { flushQueue } = require('./offlineQueue');
      flushQueue(
        (tempId, serverMessage) => {
          const store = useChatStore.getState();
          const channelId = serverMessage.channelId?._id || serverMessage.channelId;
          reconcileMessageInCache(channelId, tempId, serverMessage);
          store.updateMessageStatusLocal(tempId, 'sent');
        },
        (tempId, error) => {
          const store = useChatStore.getState();
          store.markMessageFailed(tempId, error);
        }
      ).then((result) => {
        logger.info(`[Socket] Offline queue flushed: ${result.sent} sent, ${result.failed} failed`);
      }).catch((err) => {
        logger.error('[Socket] Failed to flush offline queue:', err.message);
      });
    } catch (err) {
      logger.error('[Socket] Failed to flush offline queue:', err.message);
    }

    try {
      const channelStore = useChannelStore.getState();
      queryClient.client.fetchQuery({
        queryKey: queryKeys.keys.channels(workspaceId),
        queryFn: async () => {
          const { data } = await require('./api').directoriesAPI.getChannels(workspaceId);
          return data?.data || data || [];
        }
      }).then((channels) => {
        channels.forEach(ch => {
          socket.emit('channel:join', ch._id);
        });
        const activeChannelId = channelStore.activeChannelId;
        if (activeChannelId) {
          socket.emit('channel:join', activeChannelId);
          queryClient.client.invalidateQueries({ queryKey: queryKeys.keys.messages(activeChannelId) });
        }
      });

      // Refresh unread badges after reconnect (parity with web)
      channelStore.fetchUnreads?.();
      try {
        const { useNotificationStore } = require('../stores/notificationStore');
        useNotificationStore.getState().fetchUnreadCount?.();
      } catch (_) { /* noop */ }

      // Restore server-side active conversation focus
      try {
        const { conversationPresence } = require('./conversationPresence');
        conversationPresence.reemitFocusIfNeeded();
      } catch (_) { /* noop */ }
    } catch (err) {
      logger.error('[Socket] Failed to re-sync after reconnect:', err.message);
    }
  });

  return socket;
};

export const disconnectSocket = () => {
  disposeHuddleSocket?.();
  disposeHuddleSocket=null;
  useHuddleStore.getState().reset();
  if (socket) {
    logger.info('[Socket] Manually disconnecting socket');
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
    currentWorkspaceId = null;
    isConnecting = false;
  }
};

export const emitTyping = (channelId, isTyping) => {
  if (!channelId || !socket?.connected) return;
  const cid = String(channelId);
  socket.emit(isTyping ? 'typing:start' : 'typing:stop', { channelId: cid });
};

export const getSocket = () => socket;

export const isSocketConnected = () => socket?.connected || false;
