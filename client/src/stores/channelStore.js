import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { channelAPI, readReceiptAPI, categoryAPI } from '../services/api'
import toast from 'react-hot-toast'
import logger from '../utils/logger'
import { useAuthStore } from './authStore'
import { getSocket } from '../services/socket'
import { getCustomCategoryOwners, moveChannelsToCategory, normalizeCategoryAssignments } from '../utils/categoryAssignments'

/**
 * Extract a plain string ID from any id-like value:
 *   - Mongoose ObjectId instances → .toString()
 *   - Populated objects  → ._id (recursive)
 *   - Plain strings      → returned as-is
 *   - null/undefined     → null
 *
 * Always returns null | string (never an object).
 */
function toStringId(val) {
  if (!val) return null
  if (typeof val === 'string') return val !== '[object Object]' ? val : null
  if (typeof val.toString === 'function') {
    const s = val.toString()
    if (s !== '[object Object]') return s
  }
  if (val._id) return toStringId(val._id)
  if (val.id) return toStringId(val.id)
  return null
}

/** Normalise a single channel object so its _id is always a string. */
function normalizeChannel(ch) {
  if (!ch) return ch
  return { ...ch, _id: toStringId(ch._id) ?? ch._id }
}

// Module-level in-flight dedupe map (never persisted to localStorage)
const _inFlightChannels = new Map()

export const useChannelStore = create(
  persist(
    (set, get) => ({
  channels: [],
  categories: [],
  departments: [],
  activeChannelId: null,
  unreads: {},
  isLoading: false,

  // Members per channel
  membersByChannel: {},
  isMembersLoading: false,

  // Channel info panel
  showInfoPanel: false,

  // Replace the channel list and drop `activeChannelId` if it no longer
  // appears in it. `activeChannelId` is persisted to localStorage (see the
  // `persist` config below) and shared across tabs/sessions of the same
  // origin — if the workspace being loaded is the same one the user was
  // last on, workspaceStore#switchWorkspace's reset never fires (see
  // WorkspaceLayout.jsx's `workspaceId !== activeWorkspaceId` guard), so a
  // stale channel id from an earlier session/workspace can survive
  // untouched and get used as ChatLayout's fallback "current channel" (see
  // localSearchConversationId) — firing read/members/pins/messages
  // requests for a channel that isn't in THIS list ("Channel not found"
  // 403s). Call this instead of setting `channels` directly anywhere new
  // channels are loaded, exactly like workspaceStore already validates
  // activeWorkspaceId against freshly-fetched workspaces.
  setChannels: (channels) => {
    const { activeChannelId } = get()
    const stillValid = activeChannelId && channels.some((c) => c._id === activeChannelId)
    set({
      channels,
      ...(stillValid ? {} : { activeChannelId: null }),
    })
  },

  fetchChannels: async (overrideWorkspaceId = null) => {
    const { useWorkspaceStore } = await import('./workspaceStore')
    const activeWorkspaceId = useWorkspaceStore.getState().activeWorkspaceId
    const workspaceId = overrideWorkspaceId || activeWorkspaceId
    if (!workspaceId || workspaceId !== activeWorkspaceId) return
    const identity = state => state.user?._id ?? state.user?.id ?? state.accessToken
    const viewer = identity(useAuthStore.getState())
    const previous = _inFlightChannels.get(workspaceId)
    if (previous?.isCurrent()) return previous.promise

    let obsolete = false
    const stopWorkspace = useWorkspaceStore.subscribe(state => {
      if (state.activeWorkspaceId !== workspaceId) obsolete = true
    })
    const stopSession = useAuthStore.subscribe(state => {
      if (identity(state) !== viewer || !state.accessToken) obsolete = true
    })
    const request = { isCurrent: () => !obsolete }
    const options = { headers: { 'X-Workspace-Id': workspaceId } }
    request.promise = Promise.resolve().then(async () => {
      if (obsolete) return
      set({ isLoading: true })
      try {
        const { data } = await channelAPI.list(options)
        if (obsolete) return
        const channels = (data.data.channels || []).map(normalizeChannel)
        get().setChannels(channels)
        set({ isLoading: false })
        await Promise.all([
          get().fetchUnreads(request.isCurrent),
          get().fetchCategories(request.isCurrent),
          get().fetchDepartments(request.isCurrent),
        ])
      } catch (error) {
        if (obsolete) return
        set({ isLoading: false })
        logger.error('Failed to fetch channels:', error)
      }
    }).finally(() => {
      stopWorkspace()
      stopSession()
      if (_inFlightChannels.get(workspaceId) === request) _inFlightChannels.delete(workspaceId)
    })
    _inFlightChannels.set(workspaceId, request)
    return request.promise
  },
  
  fetchCategories: async (isCurrent = () => true) => {
    try {
      const { data } = await categoryAPI.list();
      if (!isCurrent()) return;
      set({ categories: normalizeCategoryAssignments(data.data || []) });
    } catch (err) {
      logger.error('Failed to fetch categories:', err);
    }
  },

  applyCategoryReorder: (categoryOrders) => {
    if (!Array.isArray(categoryOrders)) return;
    const orderMap = new Map(categoryOrders.map(o => [String(o.id), Number(o.order) || 0]));
    set((state) => {
      const updated = state.categories.map((c) => {
        const id = String(c._id);
        if (orderMap.has(id)) {
          return { ...c, order: orderMap.get(id) };
        }
        return c;
      });
      const sorted = [...updated].sort((a, b) => {
        const orderA = a.order ?? 999;
        const orderB = b.order ?? 999;
        return orderA - orderB;
      });
      return { categories: normalizeCategoryAssignments(sorted) };
    });
  },

  reorderCategories: async (categoryOrders) => {
    if (!Array.isArray(categoryOrders)) return;
    get().applyCategoryReorder(categoryOrders);

    try {
      await categoryAPI.reorder(categoryOrders);
    } catch (err) {
      logger.error('Failed to reorder categories:', err);
      get().fetchCategories();
      throw err;
    }
  },

  fetchDepartments: async (isCurrent = () => true) => {
    try {
      const { data } = await categoryAPI.getDepartments();
      if (!isCurrent()) return;
      set({ departments: data.data || [] });
    } catch (err) {
      logger.error('Failed to fetch departments:', err);
    }
  },

  fetchUnreads: async (isCurrent = () => true) => {
    const requestStartedAt = Date.now()
    try {
      const { data } = await readReceiptAPI.getUnread()
      if (!isCurrent()) return
      const unreads = {}
      const lastReadByChannel = {}
      const channelsUpdates = {} // Collect fresh timestamps from unread receipts

      for (const item of data.data.unreads) {
        // channelId might be an object if populated by backend, or just the string ID
        const cid = toStringId(item.channelId) || toStringId(item._id)
        if (!cid) continue
          
        unreads[cid] = item.unreadCount || 0
        const normalizedLastRead = toStringId(item.lastReadMessageId)
        if (normalizedLastRead) {
          lastReadByChannel[cid] = normalizedLastRead
        }

        // If backend populated the channel details (to bypass the 60s cache during initial load), process them
        if (typeof item.channelId === 'object' && item.channelId !== null && item.channelId.lastMessageAt) {
          channelsUpdates[cid] = {
            lastMessageAt: item.channelId.lastMessageAt,
            lastMessagePreview: item.channelId.lastMessagePreview
          }
        }
      }

      set((state) => {
        let newChannels = state.channels
        if (Object.keys(channelsUpdates).length > 0) {
          newChannels = state.channels.map((c) =>
            channelsUpdates[c._id] ? { ...c, ...channelsUpdates[c._id] } : c
          )
        }
        const mergedUnreads = { ...unreads }
        const mergedLastRead = { ...state.lastReadByChannel }
        for (const [cid, msgId] of Object.entries(lastReadByChannel)) {
          if (msgId) mergedLastRead[cid] = msgId
        }
        // Preserve newer socket/local updates that occurred while fetchUnreads was in flight
        const socketTimes = state._unreadSocketUpdatedAt || {}
        for (const [cid, updatedAt] of Object.entries(socketTimes)) {
          if (updatedAt >= requestStartedAt) {
            if (state.unreads?.[cid] !== undefined) {
              mergedUnreads[cid] = state.unreads[cid]
            }
            if (state.lastReadByChannel?.[cid]) {
              mergedLastRead[cid] = state.lastReadByChannel[cid]
            }
          }
        }
        return {
          unreads: mergedUnreads,
          lastReadByChannel: mergedLastRead,
          channels: newChannels,
          hasFetchedUnreads: true,
        }
      })
    } catch (error) {
      logger.error('Failed to fetch unreads:', error)
    }
  },

  markChannelAsRead: (channelId, lastReadMessageId = null) => {
    const id = toStringId(channelId)
    if (!id) return
    set((state) => ({
      unreads: { ...state.unreads, [id]: 0 },
      _unreadSocketUpdatedAt: { ...state._unreadSocketUpdatedAt, [id]: Date.now() },
      ...(lastReadMessageId
        ? { lastReadByChannel: { ...state.lastReadByChannel, [id]: lastReadMessageId } }
        : {}),
    }))
    readReceiptAPI.markRead(id, lastReadMessageId || undefined).catch(() => {})

    const activeChannel = get().channels.find((c) => c._id === id)
    if (activeChannel?.type === 'dm') {
      try {
        const socket = getSocket()
        if (socket?.connected) {
          socket.emit('dm:markSeen', { channelId: id })
        }
      } catch (err) {
        logger.debug('Failed to emit dm:markSeen on markChannelAsRead', { error: err?.message })
      }
    }
  },

  setLastReadMessageId: (channelId, messageId) => {
    const id = toStringId(channelId)
    const msgId = toStringId(messageId)
    if (!id || !msgId) return
    set((state) => ({
      lastReadByChannel: { ...state.lastReadByChannel, [id]: msgId },
    }))
  },

  setActiveChannel: (channelId) => {
    // Always store a plain string — never an ObjectId or populated object.
    const id = toStringId(channelId)
    set({ activeChannelId: id, showInfoPanel: false })
    if (id) {
      get().fetchMembers(id)
    }
  },

  fetchMembers: async (channelId) => {
    const id = toStringId(channelId) || channelId
    if (!id || typeof id !== 'string') return
    // Reassign channelId to the sanitised id for all downstream use
    channelId = id
    set({ isMembersLoading: true })
    try {
      const { data } = await channelAPI.getMembers(channelId)
      const memberCount = data.data.memberCount ?? data.data.total ?? data.data.members?.length ?? 0
      set((state) => ({
        membersByChannel: {
          ...state.membersByChannel,
          [channelId]: data.data.members,
        },
        channels: state.channels.map((channel) =>
          channel._id === channelId
            ? { ...channel, memberCount }
            : channel,
        ),
        isMembersLoading: false,
      }))
    } catch (error) {
      set({ isMembersLoading: false })
      logger.error('Failed to fetch members:', error)
    }
  },

  toggleInfoPanel: () => {
    set((state) => ({ showInfoPanel: !state.showInfoPanel }))
  },

  setShowInfoPanel: (show) => {
    set({ showInfoPanel: show })
  },

  addChannel: (channel) => {
    const normalized = normalizeChannel(channel)
    set((state) => {
      if (state.channels.some((c) => c._id === normalized._id)) return state
      return { channels: [...state.channels, normalized] }
    })
  },

  removeChannel: (channelId) => {
    const id = toStringId(channelId)
    if (!id) return
    set((state) => {
      const membersByChannel = { ...state.membersByChannel }
      const unreads = { ...state.unreads }
      const lastReadByChannel = { ...state.lastReadByChannel }
      delete membersByChannel[id]
      delete unreads[id]
      delete lastReadByChannel[id]
      const wasActive = state.activeChannelId === id
      return {
        channels: state.channels.filter((c) => c._id !== id),
        activeChannelId: wasActive ? null : state.activeChannelId,
        membersByChannel, unreads, lastReadByChannel,
        ...(wasActive ? { showInfoPanel: false } : {}),
      }
    })
  },

  addCategory: (category) => {
    set((state) => {
      const exists = state.categories.some((g) => g._id === category._id);
      if (exists) return state;
      return { categories: normalizeCategoryAssignments([...state.categories, category], category._id) };
    });
  },

  updateCategory: (category) => {
    set((state) => ({
      categories: normalizeCategoryAssignments(
        state.categories.map((g) => g._id === category._id ? category : g),
        category._id,
      ),
    }));
  },

  moveChannelsToCategory: (categoryId, channelIds, serverCategory = null) => {
    set((state) => ({
      categories: moveChannelsToCategory(state.categories, categoryId, channelIds, serverCategory),
    }));
  },

  removeCategory: (categoryId) => {
    set((state) => ({
      categories: state.categories.filter((g) => g._id !== categoryId),
    }));
  },

  restoreCategory: (category, originalIndex) => {
    if (!category?._id) return;
    set((state) => {
      if (state.categories.some((item) => item._id === category._id)) return state;
      const existingOwners = getCustomCategoryOwners(state.categories);
      const restoredCategory = category.type === 'custom'
        ? {
          ...category,
          channelIds: (category.channelIds || []).filter((channelId) => !existingOwners.has(toStringId(channelId))),
        }
        : category;
      const categories = [...state.categories];
      const insertAt = Math.max(0, Math.min(originalIndex ?? categories.length, categories.length));
      categories.splice(insertAt, 0, restoredCategory);
      return { categories };
    });
  },

  updateChannel: (channelId, updates) => {
    set((state) => ({
      channels: state.channels.map((c) =>
        c._id === channelId ? { ...c, ...updates } : c,
      ),
    }))
  },

  updateUnread: (channelId, count, { fromSocket = false } = {}) => {
    const id = toStringId(channelId);
    if (!id) return;
    set((state) => ({
      unreads: { ...state.unreads, [id]: count },
      ...((fromSocket || count === 0)
        ? { _unreadSocketUpdatedAt: { ...state._unreadSocketUpdatedAt, [id]: Date.now() } }
        : {}),
    }))
  },

  /**
   * Called when a new message:create socket event arrives.
   * Updates sidebar lastMessageAt + lastMessagePreview only.
   * Unread count management is now handled by UnreadManager with
   * presence-based filtering (prevents unread increment when user
   * is actively viewing the conversation).
   */
  handleNewMessage: (message) => {
    const channelId = toStringId(message.channelId)
    if (!channelId) return

    // Derive a plain-text preview (strip HTML tags, cap at 80 chars)
    const rawText = (message.content || '').replace(/<[^>]*>/g, '').trim()
    let preview = rawText.length > 80 ? rawText.substring(0, 80) + '\u2026' : rawText

    if (!preview) {
      if (message.contentType === 'gif' || message.gifMeta) {
        preview = 'GIF'
      } else if (message.audioMeta) {
        preview = '\u{1F3B5} Audio'
      } else if (message.videoMeta) {
        preview = '\u{1F3A5} Video'
      } else if (message.attachments?.length) {
        const name = message.attachments[0]?.originalName || message.attachments[0]?.fileName
        preview = name ? `\u{1F4CE} ${name}` : '\u{1F4CE} File'
      } else if (message.fileReferences?.length) {
        const asset = message.fileReferences[0]?.fileId
        const name = asset?.originalName || asset?.fileName
        preview = name ? `\u{1F4CE} ${name}` : '\u{1F4CE} File'
      }
    }

    const timestamp = message.createdAt || new Date().toISOString()

    set((state) => {
      // Update the channel's lastMessageAt + lastMessagePreview in the channels array
      const channels = state.channels.map((c) =>
        toStringId(c._id) === channelId
          ? { ...c, lastMessageAt: timestamp, lastMessagePreview: preview }
          : c
      )

      // Unread logic removed — now handled by UnreadManager with presence tracking
      return { channels }
    })
  },

  updateMembersForChannel: (channelId, members) => {
    set((state) => ({
      membersByChannel: {
        ...state.membersByChannel,
        [channelId]: members,
      },
    }))
  },

  getActiveChannel: () => {
    const { channels, activeChannelId } = get()
    return channels.find((c) => c._id === activeChannelId) || null
  },

  getChannelsByType: (type) => {
    return get().channels.filter((c) => c.type === type)
  },

  createChannel: async (data) => {
    const { data: res } = await channelAPI.create(data)
    set((state) => ({ channels: [...state.channels, res.data.channel] }))
    return res.data.channel
  },

  createDM: async (targetUserId) => {
    const target = targetUserId?.toString?.() || String(targetUserId)
    const currentUserId = useAuthStore.getState().user?._id?.toString?.() || null
    const isTargetSelf = currentUserId && target === currentUserId

    // Deduplication guard: check if DM already exists locally
    // For self-target, ONLY match channels explicitly marked as self-DM
    let existing = null
    if (isTargetSelf) {
      existing = get().channels.find((c) => {
        if (c.type !== 'dm') return false
        const participants = (c.dmParticipants || []).map((p) => p?.toString?.() || String(p))
        return (c.isSelfDM || c.isSelf) && participants.length === 1 && participants[0] === target
      })
    } else {
      existing = get().channels.find((c) => {
        if (c.type !== 'dm') return false
        const participants = (c.dmParticipants || []).map((p) => p?.toString?.() || String(p))
        const recipient = c.dmRecipientId?.toString?.() || (c.dmRecipientId ? String(c.dmRecipientId) : null)
        return participants.includes(target) || recipient === target
      })
    }

    if (existing) {
      get().setActiveChannel(existing._id)
      return existing
    }

    try {
      const { data: res } = await channelAPI.createDM(targetUserId)
      const channel = res.data.channel
      // Mark as self-DM locally for immediate UI consistency
      if (isTargetSelf) channel.isSelfDM = true
      set((state) => {
        if (state.channels.some((c) => c._id === channel._id)) return state
        return { channels: [...state.channels, channel] }
      })
      get().setActiveChannel(channel._id)
      return channel
    } catch (error) {
      // Handle USER_NOT_IN_WORKSPACE error with user-friendly message
      const errorCode = error.response?.data?.error?.code
      const errorMsg = error.response?.data?.error?.message
      if (errorCode === 'USER_NOT_IN_WORKSPACE') {
        toast.error(errorMsg || 'This user has not joined Chat yet.')
      } else {
        toast.error(errorMsg || 'Failed to start conversation')
      }
      throw error
    }
  },

  // ─── Channel Management ─────────────────────────────────────────────
  editChannel: async (channelId, data) => {
    // Optimistic merge: immediately apply the sent data to the store so the
    // UI (header, info panel, sidebar groups) updates before the API returns.
    set((state) => ({
      channels: state.channels.map((c) =>
        c._id === channelId ? { ...c, ...data } : c,
      ),
    }))

    try {
      const { data: res } = await channelAPI.update(channelId, data)
      const updated = res.data.channel
      // Reconcile with the server response (authoritative source of truth).
      set((state) => ({
        channels: state.channels.map((c) =>
          c._id === channelId ? { ...c, ...updated } : c,
        ),
      }))
      toast.success('Channel updated')
      return updated
    } catch (error) {
      // Revert the optimistic update on failure by fetching fresh channel list.
      get().fetchChannels()
      toast.error(error.response?.data?.message || 'Failed to update channel')
      throw error
    }
  },

  deleteChannel: async (channelId) => {
    try {
      await channelAPI.delete(channelId)
      get().removeChannel(channelId)
      try {
        const { useChatStore } = await import('./chatStore')
        const chat = useChatStore.getState()
        const threadChannelId = chat.activeThread?.channelId?._id || chat.activeThread?.channelId
        if (String(threadChannelId) === String(channelId)) chat.closeThread()
      } catch {}
      toast.success('Channel deleted')
    } catch (error) {
      toast.error(error.response?.data?.error?.message || error.response?.data?.message || 'Failed to delete channel')
      throw error
    }
  },

  archiveChannel: async (channelId) => {
    try {
      await channelAPI.archive(channelId)
      set((state) => {
        // Also remove from any category local state isn't strictly necessary as it removes the channel entirely
        return {
          channels: state.channels.filter((c) => c._id !== channelId),
          activeChannelId: state.activeChannelId === channelId ? null : state.activeChannelId,
        }
      })
      toast.success('Channel archived')
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to archive channel')
      throw error
    }
  },

  addMember: async (channelId, userId) => {
    try {
      await channelAPI.addMember(channelId, userId)
      // Refresh members list
      get().fetchMembers(channelId)
      toast.success('Member added')
    } catch (error) {
      toast.error(error.response?.data?.error?.message || error.response?.data?.message || 'Failed to add member')
      throw error
    }
  },

  removeMember: async (channelId, userId) => {
    try {
      await channelAPI.removeMember(channelId, userId)
      get().fetchMembers(channelId)
      toast.success('Member removed')
    } catch (error) {
      toast.error(error.response?.data?.error?.message || error.response?.data?.message || 'Failed to remove member')
      throw error
    }
  },

  leaveChannel: async (channelId) => {
    try {
      await channelAPI.leave(channelId)
      set((state) => ({
        channels: state.channels.filter((c) => c._id !== channelId),
        activeChannelId: state.activeChannelId === channelId ? null : state.activeChannelId,
      }))
      toast.success('Left channel')
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to leave channel')
      throw error
    }
  },

  // ─── Pin / Star ─────────────────────────────────────────────────────

  pinChannel: async (channelId) => {
    // Optimistic update
    set((state) => ({
      channels: state.channels.map((c) =>
        c._id === channelId ? { ...c, isPinned: !c.isPinned } : c,
      ),
    }))
    try {
      await channelAPI.pin(channelId)
    } catch (error) {
      // Revert
      set((state) => ({
        channels: state.channels.map((c) =>
          c._id === channelId ? { ...c, isPinned: !c.isPinned } : c,
        ),
      }))
      toast.error('Failed to pin channel')
    }
  },

  starChannel: async (channelId) => {
    set((state) => ({
      channels: state.channels.map((c) =>
        c._id === channelId ? { ...c, isStarred: !c.isStarred } : c,
      ),
    }))
    try {
      await channelAPI.star(channelId)
    } catch (error) {
      set((state) => ({
        channels: state.channels.map((c) =>
          c._id === channelId ? { ...c, isStarred: !c.isStarred } : c,
        ),
      }))
      toast.error('Failed to star channel')
    }
  },

  // ─── Selectors ─────────────────────────────────────────────────────

  getPinnedChannels: () => {
    return get().channels
      .filter((c) => c.isPinned)
      .sort((a, b) => (a.pinnedOrder || 0) - (b.pinnedOrder || 0))
  },

  getStarredChannels: () => {
    return get().channels.filter((c) => c.isStarred)
  },

  getDMChannels: () => {
    return get().channels.filter((c) => c.type === 'dm')
  },

  /**
   * Group project channels by department for sidebar rendering.
   * Returns: { [departmentName]: Channel[] }
   */
  getDepartmentGroups: () => {
    const projectChannels = get().channels.filter((c) => c.type === 'project')
    const groups = {}
    for (const ch of projectChannels) {
      const dept = ch.departmentRef?.departmentName || 'Other'
      if (!groups[dept]) groups[dept] = []
      groups[dept].push(ch)
    }
    // Sort each group by name
    for (const dept of Object.keys(groups)) {
      groups[dept].sort((a, b) => (a.name || '').localeCompare(b.name || ''))
    }
    return groups
  },

  // ─── Unread with lastReadMessageId ──────────────────────────────────
  lastReadByChannel: {},
  _unreadSocketUpdatedAt: {},
  hasFetchedUnreads: false,
}),
{
  name: 'flowtask-channel-storage',
  partialize: (state) => ({
    activeChannelId: state.activeChannelId,
    channels: state.channels,
  }),
  onRehydrateStorage: () => (state) => {
    if (state && state.activeChannelId) {
      const cleaned = toStringId(state.activeChannelId)
      if (cleaned !== state.activeChannelId) {
        state.activeChannelId = cleaned
      }
    }
  },
}
)
)
