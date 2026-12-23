import { useLiveProfileData } from '../../hooks/useLiveProfileData';
import { useState, useMemo, useEffect } from "react";
import { useNavigate, useParams, useLocation, matchPath } from "react-router-dom";
import { useChannelStore } from "../../stores/channelStore";
import { useAuthStore } from "../../stores/authStore";
import { useChatStore } from "../../stores/chatStore";
import { usePresenceStore } from "../../stores/presenceStore";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { useLaterStore } from '../../stores/laterStore';
import { useScheduledStore } from '../../stores/scheduledStore';
import { useFavoritesStore } from '../../stores/favoritesStore';
import { Hash, Lock, MessageCircle, Users, Volume2, X, MessageSquareText, Globe, Compass, AppWindow, BookMarked, Clock, Star, ChevronDown, ChevronRight, Filter, Search, BellOff } from "lucide-react";
import { Avatar } from "../chat/MemberAvatarGroup";
import CreateChannelModal from "../chat/CreateChannelModal";
import CreateCategoryModal from "../chat/CreateCategoryModal";

import EditCategoryModal from "../chat/EditCategoryModal";
import MoveToCategoryModal from "../chat/MoveToCategoryModal";
import UserPickerModal from "../chat/UserPickerModal";
import CategoryHeader from "./CategoryHeader";
import CategoryList from "./CategoryList";
import { isImplicitDepartmentChannel } from "../../utils/channelOrigin";
import PreferencesModal from "../chat/PreferencesModal";
import SetStatusModal from "../chat/SetStatusModal";
import { formatDistanceToNowStrict } from "date-fns";
import {
  getChannelPath,
  getDMPath,
  getDirectoriesPath,
  getDirectoriesTabPath,
} from "../../utils/chatRoutes";
import { useDraftStore, countWorkspaceDrafts } from "../../stores/draftStore";
import { useNotificationStore } from "../../stores/notificationStore";
import { hasDraftContent } from "../../utils/draftUtils";
import SidebarContainer from "./sidebar/SidebarContainer";
import SidebarItem from "./sidebar/SidebarItem";
import SidebarSection from "./sidebar/SidebarSection";
import { directoriesAPI } from "../../services/directoriesAPI";
import ChannelListItem from "./sidebar/ChannelListItem";
import SidebarHuddleIndicator from "./sidebar/SidebarHuddleIndicator";
import api, { categoryAPI } from "../../services/api";
import { useUIStore } from '../../stores/uiStore';
import toast from "react-hot-toast";

const CHANNEL_ICONS = {
  project: Hash,
  department: Users,
  team: Users,
  dm: MessageCircle,
  system: Volume2,
  public: Hash,
  private: Lock,
  self: BookMarked,
};

export default function NavigationSidebar({
  mode = "home",
  onClose,
  onToggleAllThreads,
  onToggleNotifications,
  showAllThreads = false,
  isCollapsed = false,
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { workspaceId } = useParams();
  const {
    channels: storedChannels,
    categories,
    departments,
    activeChannelId,
    setActiveChannel,
    unreads,
    createDM,
  } = useChannelStore();
  const liveChannels = useLiveProfileData(storedChannels);
  const channels = useMemo(() => liveChannels.filter((channel) => !isImplicitDepartmentChannel(channel)), [liveChannels]);
  const { user, channelSync } = useAuthStore();
  const drafts = useDraftStore((s) => s.drafts);
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const isEnterpriseOrPro = activeWorkspace?.plan === 'enterprise' || activeWorkspace?.plan === 'pro';
  const onlineUsers = usePresenceStore((s) => s.presence);
  const {
    favorites,
    isLoading: favoritesLoading,
    fetchFavorites,
    removeFavorite,
    isFavorited,
  } = useFavoritesStore();

  const activeWorkspacePanel = useUIStore((s) => s.activeWorkspacePanel);

  const isWorkspaceAdmin = activeWorkspace?.role === 'owner' || activeWorkspace?.role === 'admin';
  // Check if we're on the Later page or have the Later panel open to avoid conflicting highlighting
  const isLaterRoute = !!matchPath('/workspace/:workspaceId/later', location.pathname);
  const isLaterPage = isLaterRoute || activeWorkspacePanel === 'later';

  // Derive whether we're on the Directories page
  const path = location.pathname.replace(`/workspace/${workspaceId}`, "");
  const isDirectoriesPage = path.startsWith("/directories");
  const isExternalPage = path.startsWith("/directories") && window.location.search.includes("tab=external");

  const hasDraft = (channelId) => {
    const key = `${activeWorkspaceId}:${channelId}:root`;
    const draft = drafts[key];
    if (!draft) return false;
    return hasDraftContent(draft);
  };

  const [expandedSections, setExpandedSections] = useState({
    unreads: true,
    starred: true,
    channels: true,
    privateChannels: true,
    dms: true,
    system: true,
    external: true,
  });
  
  const [expandedGroups, setExpandedGroups] = useState(() => {
    try {
      const saved = localStorage.getItem('flowtask_expanded_categories');
      return saved ? JSON.parse(saved) : {};
    } catch (e) {
      return {};
    }
  });

  const handleToggleCategory = (categoryId) => {
    setExpandedGroups(prev => {
      const isCurrentlyExpanded = prev[categoryId] !== false;
      const nextState = { ...prev, [categoryId]: !isCurrentlyExpanded };
      try {
        localStorage.setItem('flowtask_expanded_categories', JSON.stringify(nextState));
      } catch (e) {}
      return nextState;
    });
  };

  const [showCreateChannel, setShowCreateChannel] = useState(false);
  const [showCreateCategory, setShowCreateCategory] = useState(false);
  const [dmSearchQuery, setDMSearchQuery] = useState("");

  const [categoryToEdit, setCategoryToEdit] = useState(null);
  const [channelToMove, setChannelToMove] = useState(null);
  const [activeCategoryMenu, setActiveCategoryMenu] = useState(null);

  // We no longer need inline fetch logic for departments in NavigationSidebar as it's handled in CreateDepartmentCategoryModal
  // removing loadDepartments()rkspaceId]);

  // Close category dropdown on outside click
  useEffect(() => {
    if (!activeCategoryMenu) return;
    const handleClick = () => setActiveCategoryMenu(null);
    document.addEventListener("click", handleClick);
    return () => document.removeEventListener("click", handleClick);
  }, [activeCategoryMenu]);
  const [showUserPicker, setShowUserPicker] = useState(false);
  const [showPreferences, setShowPreferences] = useState(false);
  const [showStatusModal, setShowStatusModal] = useState(false);

  // Fetch favorites when workspace changes
  useEffect(() => {
    if (activeWorkspaceId) {
      fetchFavorites();
    }
  }, [activeWorkspaceId, fetchFavorites]);

  const [externalUsers, setExternalUsers] = useState([]);
  useEffect(() => {
    if (activeWorkspaceId && isWorkspaceAdmin) {
      directoriesAPI.getExternalUsers({ status: 'active', limit: 50 })
        .then(({ data }) => {
          const payload = data?.data ?? data;
          const users = Array.isArray(payload)
            ? payload
            : (payload?.users || payload?.data?.users || []);
          setExternalUsers(Array.isArray(users) ? users : []);
        })
        .catch(err => {
          console.error("Failed to fetch external users for sidebar:", err);
        });
    }
  }, [activeWorkspaceId]);

  const [selfDmLoading, setSelfDmLoading] = useState(false);

  const activeFlowTaskRole = activeWorkspace?.flowTaskRole;
  const isManagerOrAdmin = ['admin', 'owner', 'manager'].includes(
    activeFlowTaskRole || activeWorkspace?.role,
  );

  const toggleSection = (section) => {
    setExpandedSections((s) => ({ ...s, [section]: !s[section] }));
  };

  const categorizedChannelIds = useMemo(() => {
    const ids = new Set();
    
    // Add channels from custom categories
    categories?.forEach(cat => {
      if (cat.type === 'custom' && cat.channelIds) {
        cat.channelIds.forEach(ch => {
          const chId = typeof ch === 'object' ? ch._id || ch : ch;
          ids.add(String(chId));
        });
      }
    });

    // Add channels mapped to department categories
    const deptCategories = categories?.filter(c => c.type === 'department') || [];
    deptCategories.forEach(dept => {
      channels.forEach(c => {
        const targetDeptId = dept.departmentId?.externalId || dept.departmentId?._id || dept.departmentId;
        if (!targetDeptId) return;
        const isDepartmentChannel = c.flowTaskRef?.entityType === "department" && String(c.flowTaskRef?.entityId) === String(targetDeptId);
        const isProjectInDepartment = c.departmentRef?.departmentId && String(c.departmentRef.departmentId) === String(targetDeptId);
        if (isDepartmentChannel || isProjectInDepartment) {
          ids.add(String(c._id));
        }
      });
    });
    return ids;
  }, [categories, channels]);

  const isDMMode = mode === "dms";

  const selfChannel = useMemo(
    () => channels.find((c) => c.isSelfDM || c.isSelf || c.type === "self"),
    [channels],
  );

  const dmChannels = useMemo(() => {
    const currentChatId = user?._id?.toString?.();
    const currentFlowTaskId = user?.flowTaskUserId?.toString?.();
    const selfIds = new Set([currentChatId, currentFlowTaskId].filter(Boolean));

    const regularDMs = channels.filter((c) => {
      if (c.type !== "dm" || c.isArchived || c.isAI || c.isSelf || c.isSelfDM) {
        return false;
      }
      
      // Hide premature 1-to-1 DMs from the recipient until the first message is sent,
      // but always show multi-participant group DMs to all members.
      const isCreator = c.createdBy && c.createdBy.toString() === currentChatId;
      const hasMessages = !!c.lastMessageAt;
      const isGroupDM = Array.isArray(c.dmParticipants) && c.dmParticipants.length > 2;
      return hasMessages || isCreator || isGroupDM;
    });

    const aiDMs = channels.filter(
      (c) => c.type === "dm" && !c.isArchived && c.isAI
    );

    // Keep only the most recent AI DM if multiple exist
    const validAiDM = aiDMs.sort((a, b) => {
      const aTime = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
      const bTime = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
      return bTime - aTime;
    })[0];

    const mergedDMs = [...regularDMs];
    if (validAiDM) {
      mergedDMs.push(validAiDM);
    }

    return mergedDMs
      .map((c) => {
        const participants = Array.isArray(c.dmParticipants)
          ? c.dmParticipants.map((p) => p?.toString?.() || String(p))
          : [];

        const isGroupDM = participants.length > 2 || c.isGroupDM;
        const recipientId = isGroupDM
          ? null
          : c.dmRecipientId ||
            participants.find((p) => p && !selfIds.has(p)) ||
            null;

        let displayName = c.name;
        if (!c.dmRecipientId && c.dmParticipantNames && Array.isArray(c.dmParticipantNames)) {
          const otherNames = c.dmParticipantNames.filter(name => {
            const userName = user?.name || '';
            return name !== userName;
          });
          if (otherNames.length > 0) {
            displayName = otherNames.join(', ');
          }
        } else if (!c.dmRecipientId && c.name && c.name.includes(',')) {
          const names = c.name.split(',').map(n => n.trim());
          const userName = user?.name || '';
          const otherNames = names.filter(name => name !== userName);
          if (otherNames.length > 0) {
            displayName = otherNames.join(', ');
          }
        }

        return { ...c, dmRecipientId: recipientId, name: displayName };
      });
  }, [channels, user]);

  const sortChannels = (list) => {
    return [...list].sort((a, b) => {
      const aUnread = unreads[a._id] || 0;
      const bUnread = unreads[b._id] || 0;
      if (aUnread > 0 && bUnread === 0) return -1;
      if (aUnread === 0 && bUnread > 0) return 1;
      const aTime = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
      const bTime = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
      if (aTime !== bTime) return bTime - aTime;
      return (a.name || "").localeCompare(b.name || "");
    });
  };

  // Channels and DMs with unread messages (shown in UNREAD section at the top)
  const unreadConversations = useMemo(() => {
    if (isDMMode) return [];
    const dmMap = new Map(dmChannels.map((dm) => [dm._id, dm]));
    const unreadList = channels
      .filter((c) => {
        if (c.isArchived) return false;
        const cid = c._id?.toString ? c._id.toString() : String(c._id);
        return (unreads[cid] || 0) > 0;
      })
      .map((c) => {
        if (c.type === "dm" && dmMap.has(c._id)) {
          return dmMap.get(c._id);
        }
        return c;
      });

    return sortChannels(unreadList);
  }, [channels, unreads, dmChannels, isDMMode]);

  const unreadIds = useMemo(() => {
    return new Set(unreadConversations.map((c) => String(c._id)));
  }, [unreadConversations]);

  // Resolve favorite targets to channel objects for sidebar rendering
  const favoriteChannels = useMemo(() => {
    if (isDMMode) return [];
    const favChannelIds = new Set();
    const favDMIds = new Set();

    for (const fav of favorites) {
      if (fav.targetType === 'channel' || fav.targetType === 'private_channel' || fav.targetType === 'project') {
        favChannelIds.add(fav.targetId);
      } else if (fav.targetType === 'dm') {
        favDMIds.add(fav.targetId);
      }
    }

    const dmMap = new Map(dmChannels.map((dm) => [dm._id, dm]));
    const resolved = [];
    for (const ch of channels) {
      if (favChannelIds.has(ch._id) || favDMIds.has(ch._id)) {
        // If it's already showing in unreadConversations above, don't duplicate it in Starred
        if (unreadIds.has(String(ch._id))) continue;
        if (ch.type === "dm" && dmMap.has(ch._id)) {
          resolved.push(dmMap.get(ch._id));
        } else {
          resolved.push(ch);
        }
      }
    }
    return resolved;
  }, [favorites, channels, unreadIds, dmChannels, isDMMode]);

  // All channel/DM IDs currently showing in the top sections (Unread, Starred)
  const topChannelIds = useMemo(() => {
    if (isDMMode) return new Set();
    const ids = new Set();
    unreadConversations.forEach((c) => ids.add(String(c._id)));
    favoriteChannels.forEach((c) => ids.add(String(c._id)));
    return ids;
  }, [unreadConversations, favoriteChannels, isDMMode]);

  // Regular channel sections below (excluding channels already visible in top sections)
  const projectChannels = channels.filter(
    (c) =>
      c.type === "project" &&
      !c.isArchived &&
      !categorizedChannelIds.has(String(c._id)) &&
      !topChannelIds.has(String(c._id)),
  );
  
  const publicChannels = channels.filter(
    (c) =>
      (c.visibility === "public" || (c.type === "public" && c.visibility !== "private")) &&
      !c.isArchived &&
      c.type !== "project" &&
      c.type !== "department" &&
      c.type !== "team" &&
      c.type !== "dm" &&
      c.type !== "system" &&
      c.type !== "self" &&
      !categorizedChannelIds.has(String(c._id)) &&
      !topChannelIds.has(String(c._id)),
  );
  
  const privateChannels = channels.filter(
    (c) =>
      (c.visibility === "private" || (c.type === "private" && c.visibility !== "public")) &&
      !c.isArchived &&
      c.type !== "project" &&
      c.type !== "department" &&
      c.type !== "team" &&
      c.type !== "dm" &&
      c.type !== "system" &&
      c.type !== "self" &&
      !categorizedChannelIds.has(String(c._id)) &&
      !topChannelIds.has(String(c._id)),
  );

  const systemChannels = channels.filter(
    (c) => c.type === "system" && !c.isArchived && !topChannelIds.has(String(c._id)),
  );

  const deptChannels = channels.filter(
    (c) => (c.type === "department" || c.type === "team") && !c.isArchived && !topChannelIds.has(String(c._id)),
  );

    const selfMatches = useMemo(() => {
    if (!selfChannel) return false;
    if (!isDMMode) return true;
    const query = dmSearchQuery.trim().toLowerCase();
    if (!query) return true;
    const searchable = [
      user?.name,
      "you",
      "saved messages",
      selfChannel.name,
    ].filter(Boolean);
    return searchable.some((n) => n.toLowerCase().includes(query));
  }, [selfChannel, user, dmSearchQuery, isDMMode]);

  const displayedDMs = useMemo(() => {
    const query = isDMMode ? dmSearchQuery.trim().toLowerCase() : "";
    return dmChannels.filter((channel) => {
      if (topChannelIds.has(String(channel._id))) return false;
      if (!query) return true;
      const searchableNames = [
        channel.name,
        channel.dmRecipientName,
        ...(Array.isArray(channel.dmParticipantNames) ? channel.dmParticipantNames : []),
      ].filter(Boolean);
      return searchableNames.some((name) => name.toLowerCase().includes(query));
    });
  }, [dmChannels, topChannelIds, dmSearchQuery, isDMMode]);

  const nonTopChannels = useMemo(() => {
    return channels.filter((c) => !topChannelIds.has(String(c._id)));
  }, [channels, topChannelIds]);

  const handleSelectChannel = (channelId) => {
    // Don't proceed if we're on the Later page - user needs to explicitly navigate away
    if (isLaterPage) {
      useUIStore.getState().clearActiveLaterPage();
    }

    const channel = channels.find((c) => c._id === channelId);
    setActiveChannel(channelId);

    useUIStore.getState().clearActiveWorkspacePanel();

    if (workspaceId && channel) {
      const nextPath =
        channel.type === "dm" || channel.type === "self"
          ? getDMPath(workspaceId, channelId)
          : getChannelPath(workspaceId, channelId);
      navigate(nextPath);
    }

    onClose?.();
  };



  const handleSavedMessages = async () => {
    if (selfChannel) {
      handleSelectChannel(selfChannel._id);
      return;
    }

    setSelfDmLoading(true);
    try {
      const channel = await createDM(user?._id);
      if (!channel) return;
      setActiveChannel(channel._id);
      navigate(getDMPath(workspaceId, channel._id));
      onClose?.();
    } catch (err) {
      console.error("Saved Messages error:", err);
    } finally {
      setSelfDmLoading(false);
    }
  };

  // Combined count: drafts + scheduled messages
  const scheduledCount = useScheduledStore((s) => s.getScheduledCount());
  const workspaceDraftCount = useDraftStore((s) => countWorkspaceDrafts(s.drafts, workspaceId));
  const fetchUnreadCount = useNotificationStore((s) => s.fetchUnreadCount);
  const laterTotalCount = workspaceDraftCount + scheduledCount;

  const header = onClose ? (
    <div className="w-full flex items-center justify-end">
      <button
        onClick={onClose}
        className="p-1.5 rounded-md cursor-pointer transition-colors mobile-menu-btn"
        style={{
          color: "var(--sidebar-text-dim, var(--text-muted))",
          background: "transparent",
          border: "none",
          flexShrink: 0,
        }}
        aria-label="Close navigation"
      >
        <X size={18} />
      </button>
    </div>
  ) : null;

  const handleDeleteCategory = async (categoryId) => {
    const channelStore = useChannelStore.getState();
    const originalIndex = channelStore.categories.findIndex((category) => category._id === categoryId);
    const category = channelStore.categories[originalIndex];
    if (!category || category.type !== "custom") return;

    channelStore.removeCategory(categoryId);
    setActiveCategoryMenu(null);

    try {
      await categoryAPI.delete(categoryId);
      toast.success("Category deleted");
    } catch (err) {
      useChannelStore.getState().restoreCategory(category, originalIndex);
      toast.error("Failed to delete category. It has been restored.");
    }
  };



  return (
    <>
      <SidebarContainer header={header} isCollapsed={isCollapsed} aria-label="Channels sidebar">
        {channelSync?.workspaceId === activeWorkspaceId
          && ['partial', 'failed'].includes(channelSync.status) && (
          <div
            className="mx-2 mt-2 rounded-md px-3 py-2 text-xs"
            style={{ color: 'var(--accent-red)', background: 'color-mix(in srgb, var(--accent-red) 12%, transparent)' }}
            role="status"
          >
            Some project channels could not be synchronized. They will be retried during reconciliation.
          </div>
        )}
        {/* ── Quick Nav Items (Home mode only) ── */}
        {!isDMMode && (
          <>
          <div className="sidebar-quick-nav">
            <NavButton
              icon={MessageSquareText}
              label="Threads"
              active={showAllThreads}
              onClick={() => onToggleAllThreads?.()}
            />
            {/* Drafts & Scheduled — navigates to Later Page only, never opens panel */}
                <NavButton
                  icon={Clock}
                  label="Drafts & Scheduled"
                  badge={laterTotalCount}
                  active={isLaterPage}
                  onClick={() => {
                    // Ensure the Later Panel is never opened — clear it first
                    useUIStore.getState().clearActiveWorkspacePanel();
                    // Set the correct default tab
                    useUIStore.getState().setActiveLaterPage(
                      workspaceDraftCount > 0 ? 'drafts' : 'scheduled'
                    );
                    navigate(`/workspace/${workspaceId}/later`);
                    onClose?.();
                  }}
                />
            <NavButton
              icon={Compass}
              label="Directories"
              active={isDirectoriesPage && !isExternalPage}
              onClick={() => {
                // Clear active channel so channel highlighting doesn't overlap
                // with the Directories view.
                setActiveChannel(null);
                useUIStore.getState().clearActiveWorkspacePanel();
                navigate(getDirectoriesPath(workspaceId));
                onClose?.();
              }}
            />
          </div>
            {isWorkspaceAdmin && (
              <SidebarSection
                title="External Connections"
                icon={<Globe size={15} />}
                expanded={expandedSections.external}
                onToggle={() => toggleSection("external")}
              >
                {externalUsers.length > 0 ? (
                  externalUsers.map((extUser) => (
                    <SidebarItem
                      key={extUser._id}
                      icon={
                        <div className="relative shrink-0">
                          <Avatar
                            member={{
                              name: extUser.name || extUser.email || "Unknown",
                              avatar: extUser.avatar,
                              onlineStatus: onlineUsers[extUser._id] || "offline",
                            }}
                            size={20}
                            showStatus={false}
                          />
                          <span
                            className="absolute rounded-full"
                            style={{
                              width: 8,
                              height: 8,
                              background: onlineUsers[extUser._id] === "online" ? "var(--status-online)" : "var(--status-offline, transparent)",
                              border: "2px solid var(--sidebar-bg-inner, var(--bg-sidebar))",
                              bottom: -2,
                              right: -2,
                            }}
                          />
                        </div>
                      }
                      label={
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="truncate">{extUser.name || extUser.email || "Unknown"}</span>
                          {extUser.ownWorkspaceName && (
                            <span
                              className="truncate text-[10px] shrink-0"
                              style={{
                                color: 'var(--sidebar-text-dim)',
                                background: 'var(--sidebar-chip-bg)',
                                border: '1px solid var(--sidebar-chip-border)',
                                padding: '1px 6px',
                                borderRadius: '4px',
                                fontWeight: 500
                              }}
                              title={`Owner of ${extUser.ownWorkspaceName}`}
                            >
                              {extUser.ownWorkspaceName}
                            </span>
                          )}
                        </div>
                      }
                      meta={
                        <span
                          className="text-[10px]"
                          style={{
                            color: "var(--sidebar-text-dim)",
                            background: "var(--sidebar-chip-bg)",
                            padding: "2px 6px",
                            borderRadius: "4px",
                            fontWeight: 500,
                          }}
                        >
                          Guest
                        </span>
                      }
                      onClick={() => {
                        useChatStore.getState().handleDirectMessage(extUser._id);
                        onClose?.();
                      }}
                    />
                  ))
                ) : (
                  <p className="sidebar-nested-empty">
                    No external connections
                  </p>
                )}
              </SidebarSection>
            )}

            {/* ── Category Header Option ── */}
            {isEnterpriseOrPro && (
              <CategoryHeader 
                onCreateCategory={() => setShowCreateCategory(true)}
              />
            )}
          </>
        )}

        {/* ── Unread Section ── */}
        {!isDMMode && unreadConversations.length > 0 && (
          <SidebarSection
            title="Unread"
            icon={<Filter size={15} />}
            expanded={expandedSections.unreads}
            onToggle={() => toggleSection("unreads")}
          >
            {unreadConversations.map((channel) => {
              if (channel.type === "dm") {
                return (
                  <DMListItem
                    key={channel._id}
                    channel={channel}
                    isActive={!isLaterPage && channel._id === activeChannelId}
                    unread={unreads[channel._id] || 0}
                    onClick={() => handleSelectChannel(channel._id)}
                    hasDraft={hasDraft(channel._id)}
                  />
                );
              }
              if (channel.type === "self" || channel.isSelf || channel.isSelfDM) {
                return (
                  <SavedMessagesItem
                    key={channel._id}
                    user={user}
                    channel={channel}
                    isActive={!isLaterPage && channel._id === activeChannelId}
                    unread={unreads[channel._id] || 0}
                    isLoading={selfDmLoading}
                    hasDraft={hasDraft(channel._id)}
                    onClick={() => handleSelectChannel(channel._id)}
                  />
                );
              }
              return (
                <ChannelListItem
                  key={channel._id}
                  channel={channel}
                  isActive={!isLaterPage && channel._id === activeChannelId}
                  unread={unreads[channel._id] || 0}
                  onClick={() => handleSelectChannel(channel._id)}
                  onlineUsers={onlineUsers}
                  hasDraft={hasDraft(channel._id)}
                />
              );
            })}
          </SidebarSection>
        )}

        {/* ── Favorites Section ── */}
        {!isDMMode && favoriteChannels.length > 0 && (
          <SidebarSection
            title="Starred"
            icon={<Star size={15} />}
            expanded={expandedSections.starred}
            onToggle={() => toggleSection("starred")}
          >
            {sortChannels(favoriteChannels).map((channel) => {
              const favId = favorites.find(
                (f) => f.targetId === channel._id
              )?._id;
              return (
                <div
                  key={channel._id}
                  className="flex items-center group"
                  style={{ position: 'relative' }}
                >
                  <div className="flex-1 min-w-0">
                    {channel.type === "dm" ? (
                      <DMListItem
                        channel={channel}
                        isActive={!isLaterPage && channel._id === activeChannelId}
                        unread={unreads[channel._id] || 0}
                        onClick={() => handleSelectChannel(channel._id)}
                        hasDraft={hasDraft(channel._id)}
                      />
                    ) : (
                      <ChannelListItem
                      channel={channel}
                      isActive={!isLaterPage && channel._id === activeChannelId}
                      unread={unreads[channel._id] || 0}
                      onClick={() => handleSelectChannel(channel._id)}
                      onlineUsers={onlineUsers}
                      hasDraft={hasDraft(channel._id)}
                    />
                    )}
                  </div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      if (favId) removeFavorite(favId);
                    }}
                    className="shrink-0 p-1 rounded opacity-0 group-hover:opacity-100 transition-opacity"
                    style={{
                      color: 'var(--accent-yellow)',
                      background: 'transparent',
                      border: 'none',
                      cursor: 'pointer',
                      marginRight: 8,
                    }}
                    title="Remove from favorites"
                  >
                    <Star size={14} fill="currentColor" />
                  </button>
                </div>
              );
            })}
          </SidebarSection>
        )}

        {/* Channel Sections */}
        <div>
          {!isDMMode && systemChannels.length > 0 && (
            <SidebarSection
              title="System"
              icon={<Volume2 size={15} />}
              expanded={expandedSections.system}
              onToggle={() => toggleSection("system")}
            >
              {sortChannels(systemChannels).map((channel) => (
                <ChannelListItem
                  key={channel._id}
                  channel={channel}
                  isActive={!isLaterPage && channel._id === activeChannelId}
                  unread={unreads[channel._id] || 0}
                  onClick={() => handleSelectChannel(channel._id)}

                  hasDraft={hasDraft(channel._id)}
                />
              ))}
            </SidebarSection>
          )}

          {/* ── User-Specific Categories ── */}
          {!isDMMode && isEnterpriseOrPro && (
            <CategoryList
              categories={categories}
              channels={nonTopChannels}
              expandedGroups={expandedGroups}
              onToggleCategory={handleToggleCategory}
              isLaterPage={isLaterPage}
              activeChannelId={activeChannelId}
              unreads={unreads}
              handleSelectChannel={handleSelectChannel}
              hasDraft={hasDraft}
              setCategoryToEdit={setCategoryToEdit}
              setChannelToMove={setChannelToMove}
              handleDeleteCategory={handleDeleteCategory}
              activeCategoryMenu={activeCategoryMenu}
              setActiveCategoryMenu={setActiveCategoryMenu}
              sortChannels={sortChannels}
            />
          )}

          {!isDMMode && [...publicChannels, ...projectChannels, ...deptChannels].length > 0 && (
            <SidebarSection
              title="Channels"
              icon={<Hash size={15} />}
              expanded={expandedSections.channels}
              onToggle={() => toggleSection("channels")}
              showAdd
              onAdd={() => setShowCreateChannel(true)}
              addTitle="Create channel"
            >
              {sortChannels([
                ...publicChannels,
                ...projectChannels,
                ...deptChannels,
              ]).map((channel) => (
                <ChannelListItem
                  key={channel._id}
                  channel={channel}
                  isActive={!isLaterPage && channel._id === activeChannelId}
                  unread={unreads[channel._id] || 0}
                  onClick={() => handleSelectChannel(channel._id)}

                  hasDraft={hasDraft(channel._id)}
                />
              ))}
              {[...publicChannels, ...projectChannels, ...deptChannels]
                .length === 0 && (
                <p
                  className="text-xs px-4 py-2"
                  style={{ color: "var(--sidebar-text-dim, var(--text-muted))" }}
                >
                  No channels yet
                </p>
              )}
            </SidebarSection>
          )}



          {!isDMMode && privateChannels.length > 0 && (
            <SidebarSection
              title="Private Channels"
              icon={<Lock size={15} />}
              expanded={expandedSections.privateChannels}
              onToggle={() => toggleSection("privateChannels")}
            >
              {sortChannels(privateChannels).map((channel) => (
                <ChannelListItem
                  key={channel._id}
                  channel={channel}
                  isActive={!isLaterPage && channel._id === activeChannelId}
                  unread={unreads[channel._id] || 0}
                  onClick={() => handleSelectChannel(channel._id)}
                  hasDraft={hasDraft(channel._id)}
                />
              ))}
            </SidebarSection>
          )}

          {/* ── Direct Messages section ── */}
          <SidebarSection
            className={`sidebar-section--dms ${isDMMode ? 'is-dm-mode' : ''}`}
            title={isDMMode ? "Direct messages" : "Direct Messages"}
            icon={<MessageCircle size={15} />}
            expanded={isDMMode ? true : expandedSections.dms}
            onToggle={() => { if (!isDMMode) toggleSection("dms"); }}
            collapsible={!isDMMode}
            showAdd
            onAdd={() => setShowUserPicker(true)}
            addTitle="Start direct message"
            sticky={isDMMode}
            subHeader={isDMMode ? (
              <div className="dm-search-bar">
                <div className="dm-search-bar__inner">
                  <Search size={14} className="dm-search-bar__icon" />
                  <input
                    type="text"
                    className="dm-search-bar__input"
                    placeholder="Search direct messages"
                    value={dmSearchQuery}
                    onChange={(e) => setDMSearchQuery(e.target.value)}
                    aria-label="Search direct messages"
                  />
                  {dmSearchQuery && (
                    <button
                      type="button"
                      className="dm-search-bar__clear"
                      onClick={() => setDMSearchQuery("")}
                      aria-label="Clear search"
                      title="Clear search"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              </div>
            ) : null}
          >
            {/* ── SAVED MESSAGES (self-DM) — pinned at top ── */}
            {selfMatches && (
              <SavedMessagesItem
                user={user}
                channel={selfChannel}
                isActive={!isLaterPage && selfChannel?._id === activeChannelId}
                unread={selfChannel ? unreads[selfChannel._id] || 0 : 0}
                isLoading={selfDmLoading}
                hasDraft={selfChannel ? hasDraft(selfChannel._id) : false}
                onClick={handleSavedMessages}
              />
            )}
            {/* ── CHATBOT ── */}
            {/* <SidebarItem
              icon={<Bot size={18} />}
              label="ChatBot"
              onClick={handleChatBot}
            /> */}

            {/* ── Regular DM list ── */}
            {sortChannels(displayedDMs).map((channel) => (
              <DMListItem
                key={channel._id}
                channel={channel}
                isActive={!isLaterPage && channel._id === activeChannelId}
                unread={unreads[channel._id] || 0}
                onClick={() => handleSelectChannel(channel._id)}
                hasDraft={hasDraft(channel._id)}
              />
            ))}

            {dmChannels.length === 0 && !selfChannel && (
              <p
                className="text-xs px-4 py-2"
                style={{ color: "var(--sidebar-text-dim, var(--text-muted))" }}
              >
                {dmSearchQuery
                  ? "No direct messages found"
                  : isDMMode
                  ? "Start a direct message to begin private conversations."
                  : "No conversations yet"}
              </p>
            )}
            {isDMMode && dmSearchQuery.trim() && !selfMatches && displayedDMs.length === 0 && (
              <p className="text-xs px-4 py-3 text-center" style={{ color: "var(--sidebar-text-dim, var(--text-muted))" }}>
                No direct messages found
              </p>
            )}
          </SidebarSection>
        </div>

        {/* ── Apps footer ── */}
        {!isDMMode && (
          <div className="sidebar-footer-nav">
            <NavButton icon={AppWindow} label="Apps" onClick={() => {}} />
          </div>
        )}
      </SidebarContainer>

      {/* Modals */}
      {showCreateChannel && (
        <CreateChannelModal onClose={() => setShowCreateChannel(false)} />
      )}
      {showCreateCategory && (
        <CreateCategoryModal
          onClose={() => setShowCreateCategory(false)}
        />
      )}
      {categoryToEdit && (
        <EditCategoryModal
          category={categoryToEdit}
          onClose={() => setCategoryToEdit(null)}
        />
      )}
      {channelToMove && (
        <MoveToCategoryModal
          initialCategory={channelToMove.categoryId}
          onClose={() => setChannelToMove(null)}
        />
      )}
      {showUserPicker && (
        <UserPickerModal
          onClose={() => setShowUserPicker(false)}
          onSelect={(channelId) => {
            setShowUserPicker(false);
            handleSelectChannel(channelId);
          }}
        />
      )}
      {showPreferences && (
        <PreferencesModal onClose={() => setShowPreferences(false)} />
      )}
      {showStatusModal && (
        <SetStatusModal onClose={() => setShowStatusModal(false)} />
      )}
    </>
  );
}

/* ─── Nav Button ──────────────────────────────────────────────────────── */

function NavButton({ icon: Icon, label, onClick, badge, active, hasDropdown, expanded }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`sidebar-item ${active ? "active" : ""}`}
      aria-current={active ? "page" : undefined}
      title={label}
    >
      <span className="sidebar-item-icon">
        <Icon size={16} />
      </span>
      <span className="sidebar-item-content">
        <span className="sidebar-item-label" style={{ fontWeight: 500 }}>
          {label}
        </span>
      </span>
      {(badge > 0 || hasDropdown) && (
        <span className="sidebar-item-meta">
          {badge > 0 && <span className="badge badge-red">{badge}</span>}
          {hasDropdown && (
            <span style={{ opacity: 0.6, display: 'flex', alignItems: 'center' }}>
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
          )}
        </span>
      )}
    </button>
  );
}

/* ─── Saved Messages Item ─────────────────────────────────────────────── */
function SavedMessagesItem({
  user,
  channel,
  isActive,
  unread,
  isLoading,
  hasDraft,
  onClick,
}) {
  const timeAgo = channel?.lastMessageAt
    ? (() => {
        const d = new Date(channel.lastMessageAt);
        return isNaN(d.getTime())
          ? ""
          : formatDistanceToNowStrict(d, { addSuffix: false });
      })()
    : "";

  return (
    <SidebarItem
      className="sidebar-item--conversation"
      icon={
        <div className="relative shrink-0">
          {isLoading ? (
            <div
              className="flex items-center justify-center"
              style={{
                width: 32,
                height: 32,
                borderRadius: "50%",
                background: "var(--sidebar-chip-bg)",
              }}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 15 15"
                fill="none"
                style={{
                  animation: "spin 700ms linear infinite",
                  color: "var(--accent-primary)",
                }}
              >
                <circle
                  cx="7.5"
                  cy="7.5"
                  r="6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeDasharray="28"
                  strokeDashoffset="10"
                  strokeLinecap="round"
                />
              </svg>
            </div>
          ) : (
            <>
              <Avatar
                member={{
                  name: user?.name || "You",
                  avatar: user?.avatar,
                  onlineStatus: "online",
                }}
                size={32}
                showStatus={false}
              />
              <span
                className="absolute rounded-full"
                style={{
                  width: 10,
                  height: 10,
                  background: "var(--status-online)",
                  border: "2px solid var(--sidebar-bg-inner, var(--bg-sidebar))",
                  bottom: -1,
                  right: -1,
                }}
              />
            </>
          )}
        </div>
      }
      label={
        <span className="sidebar-self-label">
          <span>{user?.name || "You"}</span>
          <span
            style={{
              fontSize: 9,
              fontWeight: 700,
              letterSpacing: "0.04em",
              textTransform: "uppercase",
              padding: "1px 5px",
              borderRadius: 4,
              background: isActive
                ? "var(--sidebar-active-chip-bg)"
                : "var(--sidebar-chip-bg)",
              color: isActive ? "var(--sidebar-active-text)" : "var(--sidebar-text)",
              lineHeight: "14px",
            }}
          >
            you
          </span>
        </span>
      }
      sublabel={
        hasDraft ? (
          <span
            className="flex items-center gap-1"
            style={{
              color: isActive ? "var(--sidebar-active-subtext)" : "var(--sidebar-text-dim)",
              fontSize: 11,
            }}
          >
            <span style={{ fontSize: 10 }}>✏️</span> Draft
          </span>
        ) : (
          channel?.lastMessagePreview
        )
      }
      meta={
        timeAgo && (
          <span
            className="text-[11px]"
            style={{
              color: isActive ? "var(--sidebar-active-subtext)" : "var(--sidebar-text-muted)",
            }}
          >
            {timeAgo}
          </span>
        )
      }
      isActive={isActive}
      isBold={unread > 0 || hasDraft}
      badge={unread}
      onClick={onClick}
    />
  );
}

/* ─── DM List Item ─────────────────────────────────────────────────────── */

function DMListItem({
  channel,
  isActive,
  unread,
  onClick,
  hasDraft,
}) {
  const status = usePresenceStore((s) => s.presence[channel.dmRecipientId]) || "offline";
  const isMuted = useNotificationStore((s) => !!(channel?._id && s.mutedChannels?.[String(channel._id)]));
  const isOnline = status === "online";
  const isAway = status === "away";

  const timeAgo = channel.lastMessageAt
    ? (() => {
        const d = new Date(channel.lastMessageAt);
        return isNaN(d.getTime())
          ? ""
          : formatDistanceToNowStrict(d, { addSuffix: false });
      })()
    : "";

  return (
    <SidebarItem
      className="sidebar-item--conversation"
      icon={
        <div className="relative shrink-0">
          <Avatar
            member={{
              name: channel.name,
              avatar: channel.avatar,
              onlineStatus: isOnline ? (isAway ? "away" : "online") : "offline",
            }}
            size={32}
            showStatus={false}
          />
          {isOnline && (
            <span
              className="absolute rounded-full"
              style={{
                width: 10,
                height: 10,
                background: isAway
                  ? "var(--status-away)"
                  : "var(--status-online)",
                border: "2px solid var(--sidebar-bg-inner, var(--bg-sidebar))",
                bottom: -1,
                right: -1,
              }}
            />
          )}
        </div>
      }
      label={channel.name}
      sublabel={
        hasDraft ? (
          <span
            className="flex items-center gap-1"
            style={{
              color: isActive ? "var(--sidebar-active-subtext)" : "var(--sidebar-text-dim)",
              fontSize: 11,
            }}
          >
            <span style={{ fontSize: 10 }}>✏️</span> Draft
          </span>
        ) : (
          channel.lastMessagePreview || undefined
        )
      }
      meta={
        timeAgo && (
          <span
            className="text-[11px]"
            style={{
              color: isActive ? "var(--sidebar-active-subtext)" : "var(--sidebar-text-muted)",
            }}
          >
            {timeAgo}
          </span>
        )
      }
      isActive={isActive}
      isBold={unread > 0 || hasDraft}
      badge={unread}
      indicator={
        <>
          <SidebarHuddleIndicator channelId={channel._id} isActive={isActive} />
          {isMuted && (
            <BellOff
              size={13}
              title="Muted"
              style={{ color: "var(--sidebar-text-dim, var(--text-muted))", opacity: 0.75, flexShrink: 0 }}
            />
          )}
        </>
      }
      onClick={onClick}
    />
  );
}
