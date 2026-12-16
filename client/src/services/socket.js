import { invalidateReportingHistory } from '../stores/reportingHistoryStore'
import { bindHuddleSocket } from './huddleSocketService'
import { useHuddleStore } from '../stores/huddleStore'
import { authAPI } from './api'
import { io } from 'socket.io-client'
import { queryClient } from '../queries/queryClient'
import { useAuthStore } from '../stores/authStore'
import { useChatStore, restoreReportingChannelHistory } from '../stores/chatStore'
import { useChannelStore } from '../stores/channelStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { useNotificationStore } from '../stores/notificationStore'
import { useDraftStore } from '../stores/draftStore'
import { useLaterStore } from '../stores/laterStore'
import { useScheduledStore } from '../stores/scheduledStore'
import { useFavoritesStore } from '../stores/favoritesStore'
import { throttle } from '../utils/throttle'
import { conversationPresence } from './conversationPresence'
import { usePresenceStore } from '../stores/presenceStore'
import { unreadManager } from './unreadManager'
import logger from '../utils/logger'
import { handleChannelRemoved } from './channelEvents'
import { handleUserProfileUpdated } from './userProfileEvents'
import { useUserProfileStore } from '../stores/userProfileStore'
import { isChannelFollowingLatest } from '../utils/chatScrollUtils'
import { messageTimeline } from '../../../shared/projectActivity.js'

function purgePrivateLeaveReports() {
  const state = useChatStore.getState()
  for (const [channelId, messages] of Object.entries(state.messagesByChannel)) for (const message of messages) {
    if (message.reportingMeta?.eventType === 'leave.daily_report') state.removeMessage(message._id, channelId)
  }
}

let socket = null
let disposeHuddleSocket = null
let _disconnectTime = 0   // timestamp when socket last disconnected
const seenNotificationEvents = new Map()
const BRIEF_DISCONNECT_THRESHOLD_MS = 5000  // under 5s = brief blip, skip full cascade

function isDuplicateNotificationEvent(notification) {
  const id = notification?._id || notification?.notificationId;
  if (!id) return false;
  const now = Date.now();
  for (const [seenId, seenAt] of seenNotificationEvents) {
    if (now - seenAt > 5 * 60 * 1000) seenNotificationEvents.delete(seenId);
  }
  if (seenNotificationEvents.has(String(id))) return true;
  seenNotificationEvents.set(String(id), now);
  return false;
}

function getSocketUrl() {
  const explicit = import.meta.env.VITE_SOCKET_URL
  if (explicit) return explicit

  const apiBase = import.meta.env.VITE_API_BASE_URL
  if (apiBase && /^https?:\/\//i.test(apiBase)) {
    try {
      return new URL(apiBase).origin
    } catch {
      // fall through
    }
  }

  return window.location.origin
}

function getSocketAuth() {
  return {
    token: useAuthStore.getState().accessToken,
    workspaceId: useWorkspaceStore.getState().activeWorkspaceId,
  }
}

const SOCKET_EVENTS = {
  // Messages (renamed to enterprise standard)
  MESSAGE_CREATE: 'message:create',
  MESSAGE_UPDATE: 'message:update',
  MESSAGE_DELETE: 'message:delete',
  MESSAGE_ACK: 'message:ack',
  MESSAGE_PINNED: 'message:pinned',
  MESSAGE_UNPINNED: 'message:unpinned',
  MESSAGE_STATUS: 'message:status',
  MESSAGE_READ: 'message:read',

  // Reactions
  REACTION_ADD: 'reaction:add',
  REACTION_REMOVE: 'reaction:remove',

  // Typing
  TYPING_START: 'typing:start',
  TYPING_STOP: 'typing:stop',

  // Presence
  USER_ONLINE: 'presence:online',
  USER_OFFLINE: 'presence:offline',
  USER_AWAY: 'presence:away',
  PRESENCE_SYNC: 'presence:sync',

  // Workspace
  WORKSPACE_UPDATED: 'workspace:updated',
  WORKSPACE_PLAN_CHANGED: 'workspace:plan:changed',

  // Channels
  CHANNEL_ADDED: 'channel:added',
  CHANNEL_REMOVED: 'channel:removed',
  CHANNEL_UPDATED: 'channel:updated',
  MEMBER_JOINED: 'member:joined',
  MEMBER_LEFT: 'member:left',
  CHANNEL_MEMBERS_UPDATED: 'channel:members:updated',
  CHANNEL_CREATED: 'channel:created',
  CHANNEL_LIST_INVALIDATED: 'channel:list:invalidated',
  DEPARTMENT_LIST_UPDATED: 'department:list:updated',
  CHANNEL_SYNC_PROGRESS: 'channel-sync:progress',
  CHANNEL_SYNC_COMPLETED: 'channel-sync:completed',
  CHANNEL_SYNC_FAILED: 'channel-sync:failed',
  USER_ACTIVATED: 'user:activated',

  // Categories
  CATEGORY_CREATED: 'category:created',
  CATEGORY_UPDATED: 'category:updated',
  CATEGORY_DELETED: 'category:deleted',
  CATEGORY_REORDERED: 'category:reordered',

  // Threads
  THREAD_CREATED: 'thread:created',
  THREAD_UPDATED: 'thread:updated',
  THREAD_REPLY: 'thread:reply',
  THREAD_STATS_UPDATED: 'thread:stats_updated',

  // Other
  NOTIFICATION: 'notification',
  UNREAD_UPDATED: 'unread:updated',

  // Announcements
  ANNOUNCEMENT_DELETED: 'announcement:deleted',
  ANNOUNCEMENT_UPDATED: 'announcement:updated',

  // Tasks
  TASK_DELETED: 'task:deleted',
  TASK_UPDATED: 'task:updated',

  // Drafts
  DRAFT_UPDATED: 'draft:updated',
  DRAFT_DELETED: 'draft:deleted',

  // Scheduled Messages
  SCHEDULED_MESSAGE_SENT: 'scheduledMessage:sent',
  SCHEDULED_MESSAGE_FAILED: 'scheduledMessage:failed',

  // Saved Messages
  SAVED_MESSAGE_ADDED: 'savedMessage:added',
  SAVED_MESSAGE_REMOVED: 'savedMessage:removed',
  SAVED_MESSAGE_STATUS_UPDATED: 'savedMessage:statusUpdated',

  // User & Role Sync
  USER_ROLE_UPDATED: 'user:role_updated',
  USER_PROFILE_UPDATED: 'user:profile:updated',
  WORKSPACE_MEMBER_UPDATED: 'workspace:member_updated',
  PERMISSIONS_UPDATED: 'permissions:updated',

  // Favorites
  FAVORITE_ADDED: 'favorite:added',
  FAVORITE_REMOVED: 'favorite:removed',

  // Custom Groups
  CUSTOM_GROUP_CREATED: 'customGroup:created',
  CUSTOM_GROUP_UPDATED: 'customGroup:updated',
  CUSTOM_GROUP_DELETED: 'customGroup:deleted',
}

export function connectSocket() {
  const { token, workspaceId } = getSocketAuth()
  if (!token || !workspaceId) return
  if (socket?.connected) return socket

  const explicitSocketUrl = import.meta.env.VITE_SOCKET_URL
  if (!explicitSocketUrl) {
    logger.error(
      '[Socket] VITE_SOCKET_URL is not set. Deriving socket origin from VITE_API_BASE_URL/window.origin. ' +
      'For production, set VITE_SOCKET_URL explicitly to avoid cross-domain websocket failures.'
    )
  }

  const socketUrl = getSocketUrl()

  // Reuse existing disconnected instance instead of creating duplicate clients.
  if (socket && !socket.connected) {
    socket.auth = getSocketAuth()
    useChatStore.getState().setConnectionStatus('connecting')
    socket.connect()
    return socket
  }

  useChatStore.getState().setConnectionStatus('connecting')

  socket = io(socketUrl, {
    auth: (cb) => cb(getSocketAuth()),
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  })


  disposeHuddleSocket?.()
  disposeHuddleSocket = bindHuddleSocket(socket, () => useWorkspaceStore.getState().activeWorkspaceId)

  let hasConnectedOnce = false
  socket.on('connect', () => {
    const isReconnect = hasConnectedOnce
    hasConnectedOnce = true
    const disconnectDuration = isReconnect && _disconnectTime > 0
      ? Date.now() - _disconnectTime
      : Infinity
    const needsFullResync = isReconnect && disconnectDuration >= BRIEF_DISCONNECT_THRESHOLD_MS

    logger.log('[Socket] Connected:', socket.id, { isReconnect, needsFullResync })
    useChatStore.getState().setConnectionStatus('connected')

    try {
      // The page owns initial loading; every reconnect catches up the open conversation.
      const activeChannelId = useChannelStore.getState().activeChannelId
      if (isReconnect && activeChannelId) void useChatStore.getState().fetchMessages(activeChannelId)
      if (isReconnect && !needsFullResync) {
        useChannelStore.getState().fetchUnreads()
      } else if (needsFullResync) {
        purgePrivateLeaveReports()
        invalidateReportingHistory()
        useUserProfileStore.getState().clearProfiles()
        useWorkspaceStore.getState().fetchMembers()
        authAPI.me().then(({ data }) => {
          const currentUser = data.data.user || data.data
          useAuthStore.setState({ user: currentUser })
        }).catch((error) => logger.warn('Profile refresh on reconnect failed', { error: error.message }))

        useChannelStore.getState().fetchChannels()
        useAuthStore.getState().fetchChannelSyncStatus()
      }

      // Sync active conversation focus with the server upon connect
      if (activeChannelId && document.visibilityState === 'visible') {
        socket.emit('window:focus', {
          channelId: activeChannelId,
          atBottom: isChannelFollowingLatest(activeChannelId),
        })
      }
    } catch (err) {
      logger.error('[Socket] Failed to reconcile on connect:', err.message)
    }
  })

  // ─── Favorites Events ──────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.FAVORITE_ADDED, ({ favorite }) => {
    try {
      useFavoritesStore.getState().handleFavoriteAdded(favorite)
    } catch (err) {
      logger.error('[Socket] Failed to handle favorite:added:', err.message)
    }
  })

  socket.on(SOCKET_EVENTS.FAVORITE_REMOVED, ({ favoriteId, targetType, targetId }) => {
    try {
      useFavoritesStore.getState().handleFavoriteRemoved(favoriteId, targetType, targetId)
    } catch (err) {
      logger.error('[Socket] Failed to handle favorite:removed:', err.message)
    }
  })

  socket.on('disconnect', (reason) => {
    purgePrivateLeaveReports()
    invalidateReportingHistory()
    logger.log('[Socket] Disconnected:', reason)
    _disconnectTime = Date.now()
    useChatStore.getState().setConnectionStatus('disconnected')
  })

  socket.on('reconnect_attempt', (attempt) => {
    socket.auth = getSocketAuth()
    logger.log('[Socket] Reconnecting... attempt', attempt)
    useChatStore.getState().setConnectionStatus('connecting')
  })

  socket.on('auth:expired', async () => {
    logger.warn('[Socket] Server reported auth expired, attempting token sync')
    try {
      const { data } = await authAPI.sync()
      if (data?.data) {
        const fresh = getSocketAuth()
        socket.auth = fresh
        socket.emit('auth:refresh', { token: fresh.token })
      }
    } catch (e) {
      logger.error('[Socket] auth:expired recovery failed:', e.message)
    }
  })

  socket.on('connect_error', (err) => {
    const freshAuth = getSocketAuth()
    socket.auth = freshAuth

    logger.error('[Socket] Connection error:', err.message)

    if (!freshAuth.token || !freshAuth.workspaceId) {
      logger.warn('[Socket] Missing token/workspace for socket auth, disconnecting')
      socket.disconnect()
      useChatStore.getState().setConnectionStatus('disconnected')
      return
    }

    // If auth failed (often due stale token), retry with latest auth payload.
    if (err.message?.includes('auth') || err.message?.includes('token') || err.message?.includes('unauthorized')) {
      logger.warn('[Socket] Auth error detected, retrying with fresh auth context')
      useChatStore.getState().setConnectionStatus('connecting')
      setTimeout(() => {
        if (socket && !socket.connected) {
          socket.connect()
        }
      }, 600)
    }
  })

  // ─── Message Events ──────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.MESSAGE_CREATE, ({ message }) => {
    const currentUserId = useAuthStore.getState().user?._id

    // Clear typing for the author as soon as their message arrives (before any early returns)
    const authorId = message?.authorId || message?.author?._id
    if (message?.channelId && authorId) {
      useChatStore.getState().clearTyping(message.channelId, authorId)
    }

    const channelId = message?.channelId != null ? String(message.channelId) : null
    const channelMessages = channelId
      ? useChatStore.getState().messagesByChannel[channelId] || []
      : []

    // Skip only if THIS exact device sent it (handled via optimistic UI + ACK)
    const isLocalPending =
      message?.tempId && channelMessages.some((m) => m._id === message.tempId)
    if (isLocalPending) return

    // Safety guard: never add thread replies to main chat via MESSAGE_CREATE
    if (message.threadId) return

    useChatStore.getState().addMessage(message)

    // Notify backend that this message was successfully delivered to this client
    if (message?._id && authorId && String(authorId) !== String(currentUserId)) {
      socket.emit('message:delivered', {
        messageId: message._id,
        channelId: message.channelId,
      })
    }

    // ── Instant read status for active viewer ────────────────────────────
    // FlowTask project activities are marked read by ChatPanel only while the
    // Activity timeline is visible, so a Messages view does not clear them.
    if (channelId && authorId && String(authorId) !== String(currentUserId)) {
      const activeChannelId = useChannelStore.getState().activeChannelId
      const channel = useChannelStore.getState().channels.find((item) => String(item._id) === channelId)
      const isProjectActivity = messageTimeline(
        channel,
        message,
        message.workspaceId || useWorkspaceStore.getState().activeWorkspaceId,
      ) === 'activity'
      const hasExistingUnreads = (useChannelStore.getState().unreads?.[channelId] || 0) > 0
      if (!hasExistingUnreads && !isProjectActivity && activeChannelId === channelId && isChannelFollowingLatest(channelId) && typeof document !== 'undefined' && document.visibilityState === 'visible') {
        socket.emit('message:read', { messageId: message._id, channelId })
        useNotificationStore.getState().syncReadState({ messageId: message._id })
        const channels = useChannelStore.getState().channels
        const channel = channels.find((c) => c._id === channelId)
        if (channel?.type === 'dm') {
          socket.emit('dm:markSeen', { channelId })
        }
      }
    }

    // Update sidebar: lastMessageAt, lastMessagePreview, and unread count.
    // UnreadManager handles presence-based filtering to prevent unread increment
    // when user is actively viewing the conversation.
    unreadManager.handleMessageReceived(message)
    useChannelStore.getState().handleNewMessage(message)
  })

  // ─── Thread Reply Events ──────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.THREAD_REPLY, ({ message, rootMessageId }) => {
    const currentUserId = useAuthStore.getState().user?._id
    const channelId = message?.channelId != null ? String(message.channelId) : null
    const channelMessages = channelId
      ? useChatStore.getState().messagesByChannel[channelId] || []
      : []
    // Skip only if THIS exact device sent it (handled via optimistic UI + ACK)
    const isLocalPending =
      message?.tempId && channelMessages.some((m) => m._id === message.tempId)
    if (isLocalPending) return

    const resolvedRootId = rootMessageId || message.threadId
    if (resolvedRootId) {
      useChatStore.getState().addThreadReply(resolvedRootId, message)
      // Increment reply count on root message in main channel
      if (message.channelId) {
        useChatStore.getState().incrementReplyCount(resolvedRootId, message.channelId)
      }

      // If active thread is currently viewing this reply, mark as read immediately
      const authorId = message?.authorId?._id || message?.authorId
      const activeThread = useChatStore.getState().activeThread
      if (
        authorId &&
        String(authorId) !== String(currentUserId) &&
        activeThread &&
        String(activeThread.rootMessageId) === String(resolvedRootId) &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        socket.emit('message:read', { messageId: message._id, channelId })
        useNotificationStore.getState().syncReadState({ messageId: message._id })
      }
    }
  })

  // Thread stats update — carries populated participant data for replier avatars
  socket.on(SOCKET_EVENTS.THREAD_STATS_UPDATED, ({ rootMessageId, channelId, replyCount, lastReplyAt, participants }) => {
    if (rootMessageId) {
      useChatStore.getState().updateThreadStats(rootMessageId, channelId, {
        replyCount,
        lastReplyAt,
        threadParticipants: participants || [],
      })
    }
  })

  socket.on(SOCKET_EVENTS.MESSAGE_READ, ({ messageId, userId, readAt }) => {
    if (messageId && userId) {
      useChatStore.getState().addMessageReadReceipt(messageId, userId, readAt)
    }
  })

  socket.on(SOCKET_EVENTS.MESSAGE_ACK, ({ tempId, message, rootMessageId }) => {
    // Reconcile optimistic message with server-confirmed message
    if (message.threadId) {
      // Use rootMessageId from ACK payload (matches threadRepliesByRoot store key)
      // Fallback to message.threadId only if rootMessageId not provided
      const resolvedRootId = rootMessageId || message.threadId
      useChatStore.getState().reconcileThreadReply(resolvedRootId, tempId, message)
    } else {
      useChatStore.getState().reconcileMessage(tempId, message)
    }
  })

  socket.on('reporting:leave-access-updated', ({ workspaceId }) => {
    if (workspaceId !== useWorkspaceStore.getState().activeWorkspaceId) return
    invalidateReportingHistory()
    purgePrivateLeaveReports()
    const state = useChatStore.getState()
    const active = useChannelStore.getState().activeChannelId
    if (active) void state.fetchMessages(active)
  })
  socket.on('reporting:access-updated', ({ workspaceId }) => {
    if (workspaceId === useWorkspaceStore.getState().activeWorkspaceId) invalidateReportingHistory()
  })
  socket.on('reporting:activity-updated', ({ workspaceId, channelId, messageId, reportingHistory }) => {
    if (workspaceId !== useWorkspaceStore.getState().activeWorkspaceId || reportingHistory?.viewerId !== useAuthStore.getState().user?._id) return
    const state = useChatStore.getState()
    const existing = state.messagesByChannel[channelId]?.find(message => message._id === messageId)
    if (existing) state.updateMessage({ ...existing, reportingHistory })
  })
  socket.on(SOCKET_EVENTS.MESSAGE_UPDATE, ({ message }) => {
    useChatStore.getState().updateMessage(message)
  })

  socket.on(SOCKET_EVENTS.MESSAGE_DELETE, ({ messageId, channelId, isDeleted }) => {
    useLaterStore.getState().removeSavedMessage(messageId)
    if (isDeleted) {
      // Soft delete — render tombstone UI
      useChatStore.getState().softDeleteMessage(messageId, channelId)
    } else {
      useChatStore.getState().removeMessage(messageId, channelId)
    }
  })

  // ─── Message Delivery Status Events ──────────────────────────────────────
  socket.on(SOCKET_EVENTS.MESSAGE_STATUS, ({ messageId, messageIds, channelId, status, deliveredAt, seenAt }) => {
    useChatStore.getState().updateMessageStatus(channelId, messageId, messageIds, status, { deliveredAt, seenAt })
  })

  // ─── Pin Events ─────────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.MESSAGE_PINNED, (payload) => {
    useChatStore.getState().handleMessagePinned(payload)
  })

  socket.on(SOCKET_EVENTS.MESSAGE_UNPINNED, (payload) => {
    useChatStore.getState().handleMessageUnpinned(payload)
  })

    // ─── Reaction Events ────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.REACTION_ADD, ({ messageId, userId, emoji, channelId }) => {
    useChatStore.getState().addReactionLocal(messageId, userId, emoji, channelId)
    // Keep the open reaction-details popup (user list) live.
    queryClient.invalidateQueries({
      queryKey: ['reactionDetails', String(messageId), emoji],
    })
  })

  socket.on(SOCKET_EVENTS.REACTION_REMOVE, ({ messageId, userId, emoji, channelId }) => {
    useChatStore.getState().removeReactionLocal(messageId, userId, emoji, channelId)
    queryClient.invalidateQueries({
      queryKey: ['reactionDetails', String(messageId), emoji],
    })
  })

  // ─── Typing Events ──────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.TYPING_START, ({ channelId, userId, name }) => {
    useChatStore.getState().setTyping(channelId, userId, name)
  })

  socket.on(SOCKET_EVENTS.TYPING_STOP, ({ channelId, userId }) => {
    useChatStore.getState().clearTyping(channelId, userId)
  })

  // ─── Channel Events ─────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.CHANNEL_ADDED, ({ channel }) => {
    if (channel?.flowTaskRef?.entityType === 'attendance_department') restoreReportingChannelHistory(channel._id)
    useChannelStore.getState().addChannel(channel)
    // Subscribe to the new channel's message room so we receive real-time messages
    if (socket && channel?._id) {
      socket.emit('channel:join', channel._id)
    }
  })

  socket.on(SOCKET_EVENTS.CHANNEL_REMOVED, data => { invalidateReportingHistory(); handleChannelRemoved(data) })
  socket.on(SOCKET_EVENTS.CHANNEL_DELETED, handleChannelRemoved)

  socket.on(SOCKET_EVENTS.CHANNEL_UPDATED, ({ channelId, updates }) => {
    const store = useChannelStore.getState()
    const exists = store.channels.some((c) => c._id === channelId)
    if (exists) {
      store.updateChannel(channelId, updates)
      if (updates?.visibility !== undefined) {
        store.fetchChannels()
      }
    } else if (updates?.visibility !== undefined) {
      // Channel not in local list (e.g. non-member received workspace-wide
      // visibility change). Refetch to pick up the newly-visible channel.
      store.fetchChannels()
    }
  })

  // ─── Member Events ──────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.MEMBER_JOINED, ({ channelId }) => {
    const activeId = useChannelStore.getState().activeChannelId
    if (channelId === activeId) {
      useChannelStore.getState().fetchMembers(channelId)
    }
  })

  socket.on(SOCKET_EVENTS.MEMBER_LEFT, ({ channelId }) => {
    const activeId = useChannelStore.getState().activeChannelId
    if (channelId === activeId) {
      useChannelStore.getState().fetchMembers(channelId)
    }
  })

  socket.on(SOCKET_EVENTS.CHANNEL_MEMBERS_UPDATED, ({ channelId }) => {
    const activeId = useChannelStore.getState().activeChannelId
    if (channelId === activeId) {
      useChannelStore.getState().fetchMembers(channelId)
    }
  })

  // ─── Custom Group Events ──────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.CUSTOM_GROUP_CREATED, ({ customGroup }) => {
    if (customGroup) {
      useChannelStore.getState().addCustomGroup(customGroup)
    }
  })

  socket.on(SOCKET_EVENTS.CUSTOM_GROUP_UPDATED, ({ customGroup }) => {
    if (customGroup) {
      useChannelStore.getState().updateCustomGroup(customGroup)
    }
  })

  socket.on(SOCKET_EVENTS.CUSTOM_GROUP_DELETED, ({ customGroupId }) => {
    if (customGroupId) {
      useChannelStore.getState().removeCustomGroup(customGroupId)
    }
  })

  // ─── Categories ──────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.CATEGORY_CREATED, (category) => {
    if (category) {
      useChannelStore.getState().addCategory(category)
    }
  })

  socket.on(SOCKET_EVENTS.CATEGORY_UPDATED, (category) => {
    if (category) {
      useChannelStore.getState().updateCategory(category)
    }
  })

  socket.on(SOCKET_EVENTS.CATEGORY_DELETED, (categoryId) => {
    if (categoryId) {
      useChannelStore.getState().removeCategory(categoryId)
    }
  })

  socket.on(SOCKET_EVENTS.CATEGORY_REORDERED, (categoryOrders) => {
    if (categoryOrders) {
      const store = useChannelStore.getState()
      if (store.applyCategoryReorder) {
        store.applyCategoryReorder(categoryOrders)
      } else if (store.fetchCategories) {
        store.fetchCategories()
      }
    }
  })

  // ─── FlowTask Sync Events ─────────────────────────────────────────
  // Handles real-time channel creation from FlowTask board syncs
  socket.on(SOCKET_EVENTS.CHANNEL_CREATED, ({ channel }) => {
    if (channel) {
      useChannelStore.getState().addChannel(channel)
      if (socket && channel._id) {
        socket.emit('channel:join', channel._id)
      }
    }
  })

  socket.on(SOCKET_EVENTS.CHANNEL_SYNC_PROGRESS, (payload) => {
    useAuthStore.getState().setChannelSync(payload)
  })

  socket.on(SOCKET_EVENTS.CHANNEL_SYNC_COMPLETED, (payload) => {
    useAuthStore.getState().setChannelSync(payload)
    useChannelStore.getState().fetchChannels()
  })

  socket.on(SOCKET_EVENTS.CHANNEL_SYNC_FAILED, (payload) => {
    useAuthStore.getState().setChannelSync(payload)
    useChannelStore.getState().fetchChannels()
  })

  socket.on(SOCKET_EVENTS.DEPARTMENT_LIST_UPDATED, ({ workspaceId } = {}) => {
    if (workspaceId && String(workspaceId) !== String(useWorkspaceStore.getState().activeWorkspaceId)) return
    useChannelStore.getState().fetchDepartments()
    useChannelStore.getState().fetchCategories()
  })

  socket.on(SOCKET_EVENTS.CHANNEL_LIST_INVALIDATED, () => {
    useChannelStore.getState().fetchChannels()
  })

  // Fired when FlowTask syncs a plan change (self-serve upgrade/downgrade
  // or a Super Admin billing change) — see the server's
  // workspaceEventHandler.js#WORKSPACE_PLAN_CHANGED handler, which already
  // persisted Workspace.plan before emitting this. Re-fetching (rather than
  // trusting the socket payload as the full truth) keeps this consistent
  // with fetchWorkspace's existing merge-into-store behavior used
  // elsewhere in this file.
  socket.on(SOCKET_EVENTS.WORKSPACE_PLAN_CHANGED, ({ workspaceId }) => {
    if (workspaceId) {
      useWorkspaceStore.getState().fetchWorkspace(workspaceId)
    }
  })

  socket.on(SOCKET_EVENTS.WORKSPACE_UPDATED, ({ workspaceId }) => {
    if (workspaceId) {
      useWorkspaceStore.getState().fetchWorkspace(workspaceId)
    }
  })

  // Handles faded → active user transitions (re-fetches member list)
  socket.on(SOCKET_EVENTS.USER_ACTIVATED, ({ channelId }) => {
    const activeId = useChannelStore.getState().activeChannelId
    if (channelId === activeId) {
      useChannelStore.getState().fetchMembers(channelId)
    }
  })

  // ─── Presence Events ────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.USER_ONLINE, ({ userId, flowTaskUserId, name }) => {
    usePresenceStore.getState().setUserPresence(userId, 'online')
    if (flowTaskUserId) {
      usePresenceStore.getState().setUserPresence(flowTaskUserId, 'online')
    }
  })

  socket.on(SOCKET_EVENTS.USER_OFFLINE, ({ userId, flowTaskUserId }) => {
    usePresenceStore.getState().setUserPresence(userId, 'offline')
    if (flowTaskUserId) {
      usePresenceStore.getState().setUserPresence(flowTaskUserId, 'offline')
    }
  })

  socket.on(SOCKET_EVENTS.USER_AWAY, ({ userId, flowTaskUserId }) => {
    usePresenceStore.getState().setUserPresence(userId, 'away')
    if (flowTaskUserId) {
      usePresenceStore.getState().setUserPresence(flowTaskUserId, 'away')
    }
  })

  socket.on(SOCKET_EVENTS.PRESENCE_SYNC, ({ users }) => {
    if (!users || !Array.isArray(users)) return
    const store = usePresenceStore.getState()
    for (const u of users) {
      const id = u.userId || u._id
      if (id) {
        store.setUserPresence(id, u.onlineStatus)
      }
      if (u.flowTaskUserId) {
        store.setUserPresence(u.flowTaskUserId, u.onlineStatus)
      }
      
      // If this is the current user, update authStore
      const currentUser = useAuthStore.getState().user;
      if (currentUser && (currentUser._id === id || currentUser.flowTaskUserId === u.flowTaskUserId)) {
        useAuthStore.setState(state => ({
          user: { 
            ...state.user, 
            onlineStatus: u.onlineStatus, 
            customStatus: u.customStatus !== undefined ? u.customStatus : state.user.customStatus 
          }
        }))
      }
    }
    logger.log('[Socket] Initial presence synced', users.length, 'users')
  })

  socket.on('user:preferences_updated', ({ chatPreferences }) => {
    const currentUser = useAuthStore.getState().user;
    if (currentUser) {
      useAuthStore.setState({ 
        user: { ...currentUser, chatPreferences: { ...currentUser.chatPreferences, ...chatPreferences } }
      })
    }
  })

  // ─── User Role Update Events ────────────────────────────────────────
  socket.on(SOCKET_EVENTS.USER_ROLE_UPDATED, ({ userId, oldRole, newRole, flowTaskRole, workspaceId }) => {
    const currentUserId = useAuthStore.getState().user?._id
    
    console.log('[Socket] USER_ROLE_UPDATED received', { userId, oldRole, newRole, workspaceId, currentUserId })
    
    // Only update if this is the current user
    if (userId === currentUserId) {
      console.log('[Socket] Updating role for current user', { newRole })
      
      // Update auth store user object
      invalidateReportingHistory()
      useAuthStore.getState().updateUserRole(newRole, workspaceId, flowTaskRole)
      
      // Refresh workspace memberships to get updated role
      useWorkspaceStore.getState().fetchWorkspaces()
      
      logger.info('[Socket] User role updated', { userId, oldRole, newRole, workspaceId })
    } else {
      console.log('[Socket] Role update for different user, skipping', { userId, currentUserId })
    }
  })

  // ─── Workspace Member Updated (for other members seeing role changes) ─
  socket.on(SOCKET_EVENTS.WORKSPACE_MEMBER_UPDATED, ({ userId, newRole, flowTaskRole, workspaceId, updatedBy }) => {
    // Update workspaceStore members array if viewing this workspace
    const store = useWorkspaceStore.getState()
    if (store.activeWorkspaceId === workspaceId) {
      store.updateMemberRoleInStore(userId, newRole, flowTaskRole)
    }
    
    logger.info('[Socket] Workspace member role updated', { userId, newRole, workspaceId })
  })

  // ─── User Profile Updated Events ────────────────────────────────────
  socket.on(SOCKET_EVENTS.USER_PROFILE_UPDATED, handleUserProfileUpdated)

  // ─── Unread Events ──────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.UNREAD_UPDATED, ({ channelId, unreadCount, lastReadMessageId, messageId }) => {
    // UnreadManager validates against active conversation before applying update
    unreadManager.handleUnreadUpdate({ channelId, unreadCount, lastReadMessageId, messageId })
  })

  // ─── Notification Events ────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.NOTIFICATION, ({ notification }) => {
    if (!notification) return
    if (isDuplicateNotificationEvent(notification)) return

    const notificationPreferences = useNotificationStore.getState().preferences
    if (notificationPreferences?.global?.enabled === false) return

    // Suppress notification if user is actively viewing the channel, EXCEPT for critical system notifications
    const activeChannelId = useChannelStore.getState().activeChannelId
    const notifChannelId = notification.channelId?._id || notification.channelId || notification.conversationId
    const isCriticalNotification = ['reminder_overdue', 'system', 'bot_alert', 'channel_invite'].includes(notification.type) || notification.priority === 'high'

    // Drop notification if channel/user is muted (matches chat-mobile)
    const store = useNotificationStore.getState();
    const mutedMap = store.mutedChannels || {};
    const notifIdStr = notifChannelId ? String(notifChannelId) : null;
    const senderIdStr = notification.senderId ? String(notification.senderId) : null;
    const isMuted = Boolean(
      (notifIdStr && mutedMap[notifIdStr]) ||
      (senderIdStr && mutedMap[senderIdStr])
    );
    if (isMuted && !isCriticalNotification) {
      return // Suppress notification completely
    }
    
    if (
      !isCriticalNotification &&
      notifChannelId &&
      activeChannelId &&
      String(notifChannelId) === String(activeChannelId) &&
      document.hasFocus()
    ) {
      return
    }
    
    // Persist to notification store
    useNotificationStore.getState().addNotification(notification)
    // Keep the legacy in-memory history in sync; this method no longer
    // presents an in-app toast.
    useChatStore.getState().addNotification(notification)

    // Foreground web sessions still receive an OS-level alert over the socket.
    // Background and closed sessions use the existing Web Push service worker.
    if (
      notification.desktopPushEnabled !== false &&
      notificationPreferences?.global?.desktopPush !== false &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    ) {
      try {
        new Notification(notification.title || 'New notification', {
          body: notification.body || notification.messagePreview || '',
          tag: notification.bundleKey || `notif:${notification._id}`,
          icon: notification.senderAvatar || '/icon-192x192.png',
          data: notification.deepLink || { workspaceId: notification.workspaceId, channelId: notifChannelId },
        })
      } catch (error) {
        logger.debug('[Socket] Could not show system notification', { error: error?.message })
      }
    }
  })

  // ─── Multi-Device Notification Sync ──────────────────────────────────
  socket.on('notification:dismiss', ({ notificationId }) => {
    if (notificationId) {
      useNotificationStore.getState().dismissNotification(notificationId)
    }
  })

  socket.on('notification:read:sync', (payload) => {
    if (payload) {
      useNotificationStore.getState().syncReadState(payload)
    }
  })

  socket.on('notification:unread:updated', ({ unreadCount }) => {
    if (unreadCount !== undefined) {
      useNotificationStore.getState().setUnreadCount?.(unreadCount)
    }
  })

  socket.on('notification:preferences:updated', ({ preferences }) => {
    if (preferences) {
      useNotificationStore.getState().applyPreferences(preferences)
      // Sync pause state into authStore so Avatar isDnd reflects correctly
      const currentUser = useAuthStore.getState().user
      if (currentUser) {
        const pauseActive = preferences.pause?.active === true
        const endAt = preferences.pause?.resumeAt || null
        useAuthStore.setState({
          user: {
            ...currentUser,
            chatPreferences: {
              ...currentUser.chatPreferences,
              dnd: {
                ...(currentUser.chatPreferences?.dnd || {}),
                enabled: pauseActive,
                endAt: pauseActive ? endAt : null,
              },
            },
          },
        })
      }
    }
  })

  // ─── Scheduled Message Events ────────────────────────────────────────
  socket.on('scheduledMessage:sent', (payload) => {
    const { scheduledMessageId, message } = payload
    useScheduledStore.getState().handleScheduledSent(payload)
    
    // The scheduled message was sent successfully — add to chat if in the channel
    if (message) {
      useChatStore.getState().addMessage(message)
    }
    logger.log('[Socket] Scheduled message sent:', scheduledMessageId)
  })

  socket.on('scheduledMessage:failed', (payload) => {
    const { scheduledMessageId, error } = payload
    useScheduledStore.getState().handleScheduledFailed(payload)
    logger.error('[Socket] Scheduled message failed:', scheduledMessageId, error)
  })

  socket.on('scheduledMessage:cancelled', (payload) => {
    const { scheduledMessageId } = payload
    useScheduledStore.getState().handleScheduledCancelled(payload)
    logger.log('[Socket] Scheduled message cancelled:', scheduledMessageId)
  })

  socket.on('scheduledMessage:deleted', (payload) => {
    const { scheduledMessageId } = payload
    useScheduledStore.getState().handleScheduledCancelled(payload) // same logic
    logger.log('[Socket] Scheduled message deleted:', scheduledMessageId)
  })

  // ─── Saved Message Events ────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.SAVED_MESSAGE_ADDED, ({ savedMessage }) => {
    if (savedMessage) {
      useLaterStore.getState().addSavedMessage(savedMessage)
    }
  })

  socket.on(SOCKET_EVENTS.SAVED_MESSAGE_REMOVED, ({ messageId }) => {
    if (messageId) {
      useLaterStore.getState().removeSavedMessage(messageId)
    }
  })

  socket.on(SOCKET_EVENTS.SAVED_MESSAGE_STATUS_UPDATED, ({ messageId, status }) => {
    if (messageId && status) {
      useLaterStore.getState().updateSavedMessageStatus(messageId, status)
    }
  })

  // ─── Announcement Events ─────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.ANNOUNCEMENT_DELETED, ({ announcementId, workspaceId }) => {
    if (!announcementId) return
    const activeWsId = useWorkspaceStore.getState().activeWorkspaceId
    if (workspaceId && workspaceId !== activeWsId) return
    // Remove any message in the chat store that has this announcementId in activityMeta
    useChatStore.getState().removeAnnouncementMessages?.(announcementId)
    logger.log('[Socket] Announcement deleted:', announcementId)
  })  

  socket.on(SOCKET_EVENTS.ANNOUNCEMENT_UPDATED, ({ announcementId, title, description }) => {
    if (!announcementId) return
    logger.log('[Socket] Announcement updated:', announcementId, title)
  })

  // ─── Task Events ─────────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.TASK_DELETED, ({ taskId, cardId, channelId, workspaceId }) => {
    const id = taskId || cardId
    if (!id) return
    const activeWsId = useWorkspaceStore.getState().activeWorkspaceId
    if (workspaceId && workspaceId !== activeWsId) return
    useChatStore.getState().handleTaskDeleted?.(id, channelId)
    logger.log('[Socket] Task deleted:', id)
  })

  // ─── Draft Sync Events (cross-device) ───────────────────────────────
  socket.on(SOCKET_EVENTS.DRAFT_UPDATED, (draftPayload) => {
    try {
      const { channelId, html, text, workspaceId: wsId, threadId, mentions, attachments, fileReferences } = draftPayload
      if (channelId && wsId) {
        useDraftStore.getState().setDraft(channelId, html || '', text || '', wsId, threadId || null, {
          mentions: mentions || [],
          attachments: attachments || [],
          fileReferences: fileReferences || [],
        })
      }
    } catch (err) {
      logger.error('[Socket] draft:updated handler error:', err.message)
    }
  })

  socket.on(SOCKET_EVENTS.DRAFT_DELETED, ({ channelId, workspaceId: wsId, threadId }) => {
    try {
      if (channelId && wsId) {
        useDraftStore.getState().clearDraft(channelId, wsId, threadId || null)
      }
    } catch (err) {
      logger.error('[Socket] draft:deleted handler error:', err.message)
    }
  })

  return socket
}

export function disconnectSocket() {
  disposeHuddleSocket?.()
  disposeHuddleSocket = null
  useHuddleStore.getState().reset()
  if (socket) {
    socket.disconnect()
    socket = null
  }
}

/**
 * Reconnect socket with a new workspace context.
 * Tries server-side workspace:switch first (no disconnect needed).
 * Falls back to full reconnect if socket is not connected.
 */
export function reconnectWithWorkspace() {
  useHuddleStore.getState().reset()
  const workspaceId = useWorkspaceStore.getState().activeWorkspaceId

  // Clear transient state across all stores
  useNotificationStore.getState().clearNotifications()
  useChatStore.getState().clearAllTyping?.()

  // If socket is connected, try in-place workspace switch
  if (socket?.connected && workspaceId) {
    const onSwitched = () => {
      socket.off('workspace:switched', onSwitched)
      useChannelStore.getState().fetchChannels()
      useNotificationStore.getState().fetchNotifications(true)
      useNotificationStore.getState().fetchUnreadCount()
    }
    socket.on('workspace:switched', onSwitched)
    socket.emit('workspace:switch', workspaceId)
    return
  }

  // Fallback: full disconnect/reconnect
  disconnectSocket()
  connectSocket()

  if (socket) {
    const onConnect = () => {
      useChannelStore.getState().fetchChannels()
      useNotificationStore.getState().fetchNotifications(true)
      useNotificationStore.getState().fetchUnreadCount()
      socket.off('connect', onConnect)
    }
    if (socket.connected) {
      onConnect()
    } else {
      socket.on('connect', onConnect)
    }
  }
}

// ─── Throttled typing emission (max 1 per 2 seconds) ────────────────────────
const _throttledTypingEmitters = new Map()

export function emitTypingStart(channelId) {
  if (!channelId || !socket) return
  const cid = String(channelId)

  if (!_throttledTypingEmitters.has(cid)) {
    _throttledTypingEmitters.set(
      cid,
      throttle(() => {
        socket?.emit('typing:start', { channelId: cid })
      }, 2000),
    )
  }
  _throttledTypingEmitters.get(cid)()
}

export function emitTypingStop(channelId) {
  if (!channelId || !socket) return
  const cid = String(channelId)

  // Cancel any pending throttled typing start so a trailing start cannot
  // fire after the user has already stopped typing / sent / cleared.
  const throttled = _throttledTypingEmitters.get(cid)
  if (throttled) {
    throttled.cancel()
    _throttledTypingEmitters.delete(cid)
  }

  socket.emit('typing:stop', { channelId: cid })
}

export function joinChannel(channelId) {
  socket?.emit('channel:join', channelId)
}

export function leaveChannel(channelId) {
  socket?.emit('channel:leave', channelId)
}

export function emitPresenceUpdate(status) {
  socket?.emit('presence:update', { status })
}

if (typeof window !== 'undefined' && !window.__socketOnlineHandlerBound) {
  window.__socketOnlineHandlerBound = true
  window.addEventListener('online', () => {
    logger.log('[Socket] Network back online, ensuring connection')
    if (socket && !socket.connected) {
      socket.connect()
    }
  })
}

export function getSocket() {
  return socket
}
