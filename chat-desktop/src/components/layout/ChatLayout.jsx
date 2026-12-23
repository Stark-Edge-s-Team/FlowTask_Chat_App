import {
  useEffect,
  useState,
  useMemo,
  useRef,
  useCallback,
  lazy,
  Suspense,
} from "react";
import {
  useLocation,
  matchPath,
  useNavigate,
  useParams,
} from "react-router-dom";
import { useChannelStore } from "../../stores/channelStore";
import { useChatStore } from "../../stores/chatStore";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { useNotificationStore } from "../../stores/notificationStore";
import { useLaterStore } from "../../stores/laterStore";
import { emitPresenceUpdate, getSocket } from "../../services/socket";
import { conversationPresence } from "../../services/conversationPresence";
import usePushSubscription from "../../hooks/usePushSubscription";
import useResponsive from "../../hooks/useResponsive";
import ErrorBoundary from "../ErrorBoundary";
import WorkspaceSidebar from "./WorkspaceSidebar";
import NavigationSidebar from "./NavigationSidebar";
import SetStatusModal from "../chat/SetStatusModal";
import ActivityContextSidebar from "./context/ActivityContextSidebar";
import FilesContextSidebar from "./context/FilesContextSidebar";
import ToolsContextSidebar from "./context/ToolsContextSidebar";
import ChatPanel from "../chat/ChatPanel";
import ThreadPanel from "../chat/ThreadPanel";
import ChannelInfoPanel from "../chat/ChannelInfoPanel";
import PreferencesModal from "../chat/PreferencesModal";
import UpdateNotificationBanner from "../notifications/UpdateNotificationBanner";
import ProfileSidePanel from "../chat/ProfileSidePanel";
import UnifiedSearch from "../search/UnifiedSearch";
import WorkspaceSwitcher from "../workspace/WorkspaceSwitcher";
import CreateWorkspaceModal from "../workspace/CreateWorkspaceModal";
import JoinWorkspaceModal from "../workspace/JoinWorkspaceModal";
import WorkspaceSettingsModal from "../workspace/WorkspaceSettingsModal";
import InviteMembersModal from "../workspace/InviteMembersModal";
import { useProfileStore } from "../../stores/profileStore";
import { useAuthStore } from "../../stores/authStore";
import FilePreviewModal from "../chat/FilePreviewModal";
import FilePreviewRenderer, {
  FilePreviewKindIcon,
  getFileDisplayName,
  getPreviewAccent,
} from "../chat/FilePreviewRenderer";
import PinnedMessagesPanel from "../chat/PinnedMessagesPanel";
import AllThreadsPanel from "../chat/AllThreadsPanel";
import NotificationPanel from "../notifications/NotificationPanel";
import KeyboardShortcutsModal from "../chat/KeyboardShortcutsModal";
import SavedMessagesPanel from "../chat/SavedMessagesPanel";
import PushNotificationPrompt from "../notifications/PushNotificationPrompt";
import LaterPanel from "../chat/LaterPanel";
import { useUIStore } from '../../stores/uiStore';
import { useKeyboardShortcuts } from "../../utils/keyboardShortcuts";
import { messageAPI, savedMessageAPI } from "../../services/api";
import {
  getActivityPath,
  getFilesPath,
  getChannelPath,
  getDMPath,
  getSearchPath,
} from "../../utils/chatRoutes";
import {
  getNotificationText,
  normalizeNotification,
} from "../../utils/notificationFormat";
import { Activity, ArrowLeft, ArrowRight, ChevronRight, Download, Info, FolderOpen, Eye, ExternalLink, Minus, Square, Copy, CircleHelp, X } from "lucide-react";
import toast from "react-hot-toast";
import DownloadsModalWrapper from "../modals/DownloadsModalWrapper";
import { useDownloadStore } from "../../stores/downloadStore";
import { onPreviewRequest } from "../../services/previewService";
import { CHAT_FEATURE_FLAGS } from "../../config/featureFlags";
import { handleDownload } from "../../utils/handleDownload";
import { useAppHistory } from "../../hooks/useAppHistory";
import { setWindowControlsColor, hasNativeWindowControls, isDesktopApp, updateWindowControlsContrast } from "../../services/desktopService";

const EMPTY_LIST = [];

/* ─── Injected styles ─────────────────────────────────────────────────────── */
const LAYOUT_STYLES = `
@keyframes cl-fadeUp {
  from { opacity: 0; transform: translateY(12px); }
  to   { opacity: 1; transform: translateY(0); }
}
@keyframes cl-fadeIn {
  from { opacity: 0; }
  to   { opacity: 1; }
}
@keyframes cl-scaleIn {
  from { opacity: 0; transform: scale(0.94); }
  to   { opacity: 1; transform: scale(1); }
}
@keyframes cl-shimmer {
  0%   { background-position: -400% 0; }
  100% { background-position:  400% 0; }
}
@keyframes cl-spin {
  to { transform: rotate(360deg); }
}
@keyframes cl-pulse-dot {
  0%, 100% { opacity: 1; transform: scale(1); }
  50%       { opacity: 0.6; transform: scale(0.85); }
}
@keyframes cl-float {
  0%, 100% { transform: translateY(0px); }
  50%       { transform: translateY(-6px); }
}

.cl-topbar {
  height: 48px;
  display: grid;
  grid-template-columns:
    calc(var(--workspace-sidebar-width, 48px) + var(--cl-nav-sidebar-width, var(--nav-sidebar-width)))
    auto
    minmax(0, 1fr)
    auto;
  align-items: center;
  gap: 12px;
  padding: 0 12px 0 0;
  background: var(--bg-workspace-sidebar, var(--sidebar-bg-dark));
  flex-shrink: 0;
  position: relative;
  z-index: 100;
  box-sizing: border-box;
  overflow: visible;
  -webkit-app-region: drag;
}

.cl-topbar__search-wrap {
  -webkit-app-region: drag;
}

.cl-topbar__nav-btn,
.cl-topbar__workspace,
.cl-topbar__actions,
.cl-topbar__action-btn,
.cl-topbar__win-btn,
.cl-topbar__window-controls {
  -webkit-app-region: no-drag;
}

.cl-topbar__workspace {
  min-width: 0;
  width: 100%;
  align-self: stretch;
  display: flex;
  align-items: center;
  overflow: hidden;
}

.cl-topbar__workspace .wss-root {
  min-width: 0;
  overflow: hidden;
}

.cl-topbar__workspace .wss-trigger {
  height: 44px;
  display: grid;
  grid-template-columns: var(--workspace-sidebar-width) minmax(0, 1fr) auto;
  gap: 0;
  padding: 4px 8px 4px 0;
  min-width: 0;
}

.cl-topbar__workspace .wss-trigger__avatar-wrap {
  justify-self: center;
  flex-shrink: 0;
}

.cl-topbar__workspace .wss-trigger__text {
  /* Match the navigation rows: 3px left border + 13px content inset. */
  padding-left: 16px;
  min-width: 0;
  overflow: hidden;
}

.cl-topbar__workspace .wss-trigger__name {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cl-topbar__workspace .wss-menu {
  top: 44px;
  left: 8px;
}

.cl-topbar__nav {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.cl-topbar__nav-btn {
  width: 30px; height: 30px;
  border-radius: 8px; border: none;
  background: transparent;
  color: var(--sidebar-text-dim, var(--text-muted));
  display: flex; align-items: center; justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 140ms ease, color 140ms ease, transform 160ms cubic-bezier(0.34,1.56,0.64,1);
}
.cl-topbar__nav-btn:hover {
  background: var(--sidebar-icon-hover, var(--surface-hover, var(--bg-hover)));
  color: var(--sidebar-text, var(--text-primary));
  transform: scale(1.08);
}
.cl-topbar__nav-btn:active { transform: scale(0.95); }

.cl-topbar__search-wrap {
  flex: 1;
  min-width: 0;
  display: flex;
  justify-content: center;
  align-items: center;
  overflow: visible;
  position: relative;
  padding: 0 8px;
}

.cl-topbar__search-wrap .global-search {
  width: clamp(320px, 30vw, 460px);
  max-width: 460px;
  min-width: 220px;
  margin: 0 auto;
  transition: width 160ms ease, max-width 160ms ease;
}

.cl-topbar__actions {
  display: flex;
  align-items: center;
  gap: 4px;
  justify-content: flex-end;
  flex-shrink: 0;
  margin-left: auto;
  position: relative;
  z-index: 10;
}

.cl-topbar__window-controls {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  margin-left: 2px;
}

.cl-topbar__action-btn {
  position: relative;
  width: 34px; height: 34px;
  border-radius: 8px; border: none;
  background: transparent;
  color: var(--sidebar-text-dim, var(--text-secondary));
  display: flex; align-items: center; justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 140ms ease, color 140ms ease, transform 160ms cubic-bezier(0.34,1.56,0.64,1);
}
.cl-topbar__action-btn:hover {
  background: var(--sidebar-icon-hover, var(--surface-hover, var(--bg-hover)));
  color: var(--sidebar-text, var(--text-primary));
  transform: scale(1.06);
}
.cl-topbar__action-btn:active { transform: scale(0.95); }

/* Medium desktop window: reduce width proportionally and prevent crowding */
@media (max-width: 1199px) {
  .cl-topbar {
    grid-template-columns:
      minmax(0, calc(var(--workspace-sidebar-width, 48px) + var(--cl-nav-sidebar-width, var(--nav-sidebar-width))))
      auto
      minmax(0, 1fr)
      auto;
    gap: 10px;
  }
  .cl-topbar__workspace .wss-trigger__name {
    max-width: 140px;
  }
  .cl-topbar__search-wrap .global-search {
    width: clamp(210px, 24vw, 290px);
    max-width: 290px;
    min-width: 200px;
  }
}

/* Small / Minimized desktop window: compact search bar matching target design */
@media (max-width: 879px) {
  .cl-topbar {
    grid-template-columns:
      minmax(0, auto)
      auto
      minmax(0, 1fr)
      auto;
    gap: 8px;
    padding: 0 8px 0 0;
  }
  .cl-topbar__workspace .wss-trigger__name {
    max-width: 110px;
  }
  .cl-topbar__workspace .wss-trigger__text {
    padding-left: 10px;
  }
  .cl-topbar__search-wrap {
    display: flex !important;
    padding: 0 4px;
  }
  .cl-topbar__search-wrap .global-search {
    width: clamp(170px, 22vw, 220px);
    max-width: 220px;
    min-width: 160px;
  }
  .cl-topbar .global-search__control {
    min-height: 30px;
    padding: 0 9px;
    gap: 6px;
  }
  .cl-topbar .global-search__control input {
    font-size: 12px;
    text-overflow: ellipsis;
    overflow: hidden;
    white-space: nowrap;
  }
  .cl-topbar .global-search__control input::placeholder {
    font-size: 11.5px;
    text-overflow: ellipsis;
    overflow: hidden;
    white-space: nowrap;
  }
  .cl-topbar .global-search__kbd {
    display: inline-flex !important;
    min-width: 32px;
    padding: 2px 5px;
    font-size: 10px;
    flex-shrink: 0;
  }
}

/* Ultra-compact minimized desktop window (down to 600px min width) */
@media (max-width: 680px) {
  .cl-topbar {
    gap: 6px;
    padding: 0 6px 0 0;
  }
  .cl-topbar__workspace .wss-trigger__name {
    max-width: 85px;
  }
  .cl-topbar__workspace .wss-trigger__text {
    padding-left: 6px;
  }
  .cl-topbar__search-wrap .global-search {
    width: clamp(145px, 20vw, 180px);
    max-width: 180px;
    min-width: 140px;
  }
  .cl-topbar .global-search__control {
    min-height: 28px;
    padding: 0 7px;
    gap: 4px;
  }
  .cl-topbar .global-search__kbd {
    min-width: 28px;
    padding: 1px 4px;
    font-size: 9.5px;
  }
}

.cl-notif-badge {
  position: absolute;
  top: 1px; right: 1px;
  min-width: 16px; height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--danger-color, #e01e5a);
  color: #fff;
  font-size: 9.5px; font-weight: 900;
  display: flex; align-items: center; justify-content: center;
  box-shadow: 0 0 0 2px var(--sidebar-bg-dark, var(--surface-primary, var(--bg-primary)));
  line-height: 1;
  animation: cl-scaleIn 200ms cubic-bezier(0.34,1.56,0.64,1);
}

.cl-topbar__action-btn.has-notif svg {
  animation: cl-bellShake 500ms ease;
}
@keyframes cl-bellShake {
  0%,100% { transform: rotate(0); }
  20%      { transform: rotate(-14deg); }
  40%      { transform: rotate(12deg); }
  60%      { transform: rotate(-8deg); }
  80%      { transform: rotate(6deg); }
}

.cl-spinner {
  width: 32px; height: 32px;
  border: 3px solid var(--border-secondary, rgba(255,255,255,0.12));
  border-top-color: var(--accent-color, var(--accent-primary));
  border-radius: 50%;
  animation: cl-spin 700ms linear infinite;
}

.cl-welcome {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  animation: cl-fadeUp 400ms ease both;
}
.cl-welcome__card {
  max-width: 420px;
  width: 100%;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0;
}
.cl-welcome__logo {
  display: block;
  width: 100px;
  height: 100px;
  object-fit: contain;
}
.cl-welcome__orb {
  width: 72px; height: 72px;
  border-radius: 20px;
  display: flex; align-items: center; justify-content: center;
  margin-bottom: 22px;
  background: linear-gradient(135deg, var(--accent-color, var(--accent-primary)) 0%, var(--accent-purple, #7c3aed) 100%);
  box-shadow:
    0 12px 32px color-mix(in srgb, var(--accent-color, var(--accent-primary)) 35%, transparent),
    0 4px 12px rgba(0,0,0,0.15);
  animation: cl-float 3s ease-in-out infinite;
}
.cl-welcome__title {
  font-size: 22px;
  font-weight: 800;
  letter-spacing: -0.03em;
  color: var(--text-white, var(--text-primary));
  margin: 0 0 10px;
  line-height: 1.2;
}
.cl-welcome__desc {
  font-size: 14px;
  line-height: 1.65;
  color: var(--text-secondary);
  margin: 0 0 28px;
  max-width: 320px;
}
.cl-welcome__pills {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 24px;
}
.cl-welcome__pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid var(--border-secondary, rgba(255,255,255,0.1));
  color: var(--text-secondary);
  background: var(--bg-secondary, rgba(255,255,255,0.04));
  letter-spacing: -0.01em;
}
.cl-welcome__pill-dot {
  width: 6px; height: 6px;
  border-radius: 50%;
  animation: cl-pulse-dot 2.2s ease infinite;
}
.cl-welcome__mobile-btn {
  display: none;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 9px 18px;
  border-radius: 10px;
  border: 1px solid var(--border-primary);
  background: var(--bg-secondary, var(--bg-hover));
  color: var(--text-secondary);
  font-size: 13px; font-weight: 600;
  cursor: pointer; font-family: inherit;
  transition: background 140ms ease, transform 160ms ease;
  margin-bottom: 20px;
}
.cl-welcome__mobile-btn:hover { background: var(--bg-hover); transform: translateY(-1px); }
@media (max-width: 768px) { .cl-welcome__mobile-btn { display: flex; } }

.cl-empty-pane {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
  animation: cl-fadeUp 320ms ease both;
}
.cl-empty-pane__inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  text-align: center;
  max-width: 280px;
}
.cl-empty-pane__icon-wrap {
  width: 60px; height: 60px;
  border-radius: 18px;
  display: flex; align-items: center; justify-content: center;
  margin-bottom: 4px;
  border: 1px solid var(--border-secondary, rgba(255,255,255,0.08));
  background: var(--bg-secondary, rgba(255,255,255,0.04));
}
.cl-empty-pane__title {
  font-size: 15px; font-weight: 700;
  color: var(--text-white, var(--text-primary));
  letter-spacing: -0.02em;
  margin: 0;
}
.cl-empty-pane__sub {
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.55;
  margin: 0;
}
.cl-empty-pane__mobile-btn {
  display: none;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 9px;
  border: 1px solid var(--border-primary);
  background: var(--bg-hover);
  color: var(--text-secondary);
  font-size: 12px; font-weight: 600;
  cursor: pointer; font-family: inherit;
  margin-bottom: 4px;
  transition: background 140ms ease;
}
.cl-empty-pane__mobile-btn:hover { background: var(--bg-secondary); }
@media (max-width: 768px) { .cl-empty-pane__mobile-btn { display: flex; } }

.cl-breadcrumb-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 16px;
  height: 44px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border-primary, var(--border-color));
  background: var(--surface-primary, var(--bg-secondary));
}
.cl-breadcrumb-bar__left {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  min-width: 0;
  flex: 1;
}
.cl-breadcrumb-bar__label {
  color: var(--text-muted);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}
.cl-breadcrumb-bar__arrow {
  color: var(--text-muted);
  flex-shrink: 0;
}
.cl-breadcrumb-bar__name {
  color: var(--text-white, var(--text-primary));
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cl-file-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.cl-file-btn {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 6px 12px;
  border-radius: 8px; border: none;
  font-size: 12px; font-weight: 600;
  cursor: pointer; font-family: inherit;
  white-space: nowrap;
  transition: background 140ms ease, color 140ms ease, transform 160ms cubic-bezier(0.34,1.56,0.64,1), box-shadow 140ms ease;
}
.cl-file-btn:hover { transform: translateY(-1px); }
.cl-file-btn:active { transform: scale(0.97); }
.cl-file-btn--ghost {
  background: var(--surface-secondary, var(--bg-hover));
  color: var(--text-secondary);
  border: 1px solid var(--border-secondary);
}
.cl-file-btn--ghost:hover { background: var(--surface-hover, var(--bg-hover)); color: var(--text-primary); box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
.cl-file-btn--primary {
  background: var(--accent-color, var(--accent-primary));
  color: #fff;
  box-shadow: 0 2px 8px color-mix(in srgb, var(--accent-color, var(--accent-primary)) 35%, transparent);
}
.cl-file-btn--primary:hover {
  background: color-mix(in srgb, var(--accent-color, var(--accent-primary)) 88%, #000);
  box-shadow: 0 4px 14px color-mix(in srgb, var(--accent-color, var(--accent-primary)) 42%, transparent);
}

.cl-file-preview-shell {
  flex: 1;
  overflow: hidden;
  padding: 16px;
  animation: cl-fadeIn 250ms ease;
}
.cl-file-preview-card {
  height: 100%;
  border-radius: 14px;
  border: 1px solid var(--border-secondary, var(--border-primary));
  background: var(--surface-secondary, var(--bg-secondary));
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: 0 2px 12px rgba(0,0,0,0.06);
}
.cl-file-preview-card__header {
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-secondary);
  background: var(--surface-primary, var(--bg-primary));
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}
.cl-file-preview-card__icon {
  width: 32px; height: 32px;
  border-radius: 8px;
  display: flex; align-items: center; justify-content: center;
  flex-shrink: 0;
}
.cl-file-preview-card__title {
  font-size: 13px; font-weight: 700;
  color: var(--text-white, var(--text-primary));
  letter-spacing: -0.01em;
}
.cl-file-preview-card__meta {
  font-size: 11px;
  color: var(--text-muted);
  margin-top: 1px;
}
.cl-file-preview-card__body {
  flex: 1;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--bg-primary);
}
.cl-file-preview-card__body img {
  max-width: 100%; max-height: 100%;
  border-radius: 10px;
  box-shadow: 0 8px 32px rgba(0,0,0,0.16);
  object-fit: contain;
}
.cl-file-preview-card__body video,
.cl-file-preview-card__body audio {
  max-width: 100%;
  border-radius: 10px;
}

.cl-file-no-preview {
  display: flex; flex-direction: column; align-items: center;
  gap: 12px; text-align: center;
}
.cl-file-no-preview__icon {
  width: 64px; height: 64px; border-radius: 18px;
  display: flex; align-items: center; justify-content: center;
  background: var(--bg-secondary, var(--bg-hover));
  border: 1px solid var(--border-secondary);
}
.cl-file-no-preview__title {
  font-size: 14px; font-weight: 600;
  color: var(--text-secondary);
  margin: 0;
}
.cl-file-no-preview__sub {
  font-size: 12px;
  color: var(--text-muted);
  margin: 0;
}

/* Inline text/code preview for Files pane */
.cl-file-code-preview {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  overflow: hidden;
}
.cl-file-code-preview__header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border-secondary);
  background: var(--bg-secondary);
  flex-shrink: 0;
}
.cl-file-code-preview__badge {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--accent-green, #10b981);
  background: rgba(16, 185, 129, 0.12);
  padding: 2px 7px;
  border-radius: 4px;
  text-transform: uppercase;
}
.cl-file-code-preview__lines {
  font-size: 11px;
  color: var(--text-muted);
}
.cl-file-code-preview__body {
  flex: 1;
  overflow: auto;
  margin: 0;
  padding: 14px 16px;
  font-size: 13px;
  font-family: 'JetBrains Mono', 'Fira Code', 'Consolas', monospace;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-primary);
  background: var(--bg-primary);
}
.cl-file-code-preview__loading {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  font-size: 13px;
}
.cl-file-code-preview__error {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-secondary);
  font-size: 13px;
  text-align: center;
}

.cl-activity-context-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 16px;
  height: 36px;
  font-size: 12px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border-secondary);
  background: color-mix(in srgb, var(--accent-color, var(--accent-primary)) 6%, var(--surface-primary, var(--bg-secondary)));
}
.cl-activity-context-bar__tag {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 8px; border-radius: 999px;
  font-size: 11px; font-weight: 700;
  background: color-mix(in srgb, var(--accent-color, var(--accent-primary)) 14%, transparent);
  color: var(--accent-color, var(--accent-primary));
  border: 1px solid color-mix(in srgb, var(--accent-color, var(--accent-primary)) 25%, transparent);
  white-space: nowrap;
  flex-shrink: 0;
}
.cl-activity-context-bar__name {
  color: var(--text-secondary);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

@media (max-width: 768px) {
  .cl-file-actions { gap: 4px; }
  .cl-file-btn span { display: none; }
  .cl-file-btn { padding: 6px 8px; }
}
`;

function useLayoutStylesInjected() {
  const ref = useRef(false);
  useEffect(() => {
    if (ref.current) return;
    ref.current = true;
    if (document.getElementById("cl-layout-styles")) return;
    const el = document.createElement("style");
    el.id = "cl-layout-styles";
    el.textContent = LAYOUT_STYLES;
    document.head.appendChild(el);
  }, []);
}

/* ─── Helpers ─────────────────────────────────────────────────────────────── */

const PAGE_ROUTES = {
  home: lazy(() => import("../../pages/HomePage")),
  later: lazy(() => import("../../pages/LaterPage")),
  tools: lazy(() => import("../../pages/ToolsPage")),
  search: lazy(() => import("../../pages/SearchResultsPage")),
  directories: lazy(() => import("../directories/DirectoriesPanel")),
};

const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 400;
const SIDEBAR_DEFAULT = 268;
const SIDEBAR_COLLAPSED = 60;
const SIDEBAR_STORAGE_KEY = "chat-sidebar-width";

function getSavedSidebarWidth() {
  try {
    const v = localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (v) {
      const n = Number(v);
      if (n === SIDEBAR_COLLAPSED || (n >= SIDEBAR_MIN && n <= SIDEBAR_MAX))
        return n;
    }
  } catch {
    /* ignore */
  }
  return SIDEBAR_DEFAULT;
}

function asId(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  return (value._id || value.id || null)?.toString?.() || null;
}

function resolveNotificationChannelId(notification) {
  return asId(notification?.channelId);
}

function formatSize(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes,
    i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/* ─── Main ChatLayout ─────────────────────────────────────────────────────── */

export default function ChatLayout() {

  const {
    fetchChannels,
    fetchMembers,
    activeChannelId,
    channels,
    showInfoPanel,
    setActiveChannel,
    unreads,
  } = useChannelStore();
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const notifications = useNotificationStore((s) => s.notifications);
  const unreadNotifications = useNotificationStore((s) => s.unreadCount);
  const location = useLocation();
  const navigate = useNavigate();
  const { workspaceId } = useParams();
  const activeThread = useChatStore((s) => s.activeThread);
  const openThreadAction = useChatStore((s) => s.openThread);
  const closeThread = useChatStore((s) => s.closeThread);
  const showPins = useChatStore((s) => s.isPinnedPanelOpen);
  const setShowPins = useChatStore((s) => s.setIsPinnedPanelOpen);
  const togglePinnedPanel = useChatStore((s) => s.togglePinnedPanel);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [showAllThreads, setShowAllThreads] = useState(false);
  const [showSaved, setShowSaved] = useState(false);
  const profileUser = useProfileStore((s) => s.profileUser);
  const [previewFile, setPreviewFile] = useState(null);
  const [previewFiles, setPreviewFiles] = useState([]);
  const [showMobileSidebar, setShowMobileSidebar] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);
  const [filesForModule, setFilesForModule] = useState([]);
  const [showTopPreferences, setShowTopPreferences] = useState(false);
  const [showTopSetStatus, setShowTopSetStatus] = useState(false);
  const addDownload = useDownloadStore((state) => state.addDownload);
  const user = useAuthStore((s) => s.user);

  const { canGoBack, canGoForward, goBack, goForward } = useAppHistory();
  const responsive = useResponsive();

  useEffect(() => {
    if (responsive && !responsive.isMobile) {
      setShowMobileSidebar(false);
    }
  }, [responsive]);

  useLayoutStylesInjected();

  // Coordinate right-side panel exclusivity (Thread, Profile, Channel Info, Pins, Notifications, All Threads)
  const lastOpenedPanelRef = useRef(null);
  const threadOpen = !!activeThread;
  const profileOpen = !!profileUser;
  const infoOpen = !!showInfoPanel;
  const pinsOpen = !!showPins;

  useEffect(() => {
    const openPanels = [];
    if (threadOpen) openPanels.push("thread");
    if (profileOpen) openPanels.push("profile");
    if (infoOpen) openPanels.push("info");
    if (pinsOpen) openPanels.push("pins");
    if (showAllThreads) openPanels.push("allThreads");
    if (showNotifications) openPanels.push("notifications");

    if (openPanels.length > 1) {
      const newest = openPanels.find((p) => p !== lastOpenedPanelRef.current) || openPanels[openPanels.length - 1];
      if (newest) {
        lastOpenedPanelRef.current = newest;
        if (newest !== "thread" && threadOpen) closeThread();
        if (newest !== "profile" && profileOpen) useProfileStore.getState().closeProfile();
        if (newest !== "info" && infoOpen) useChannelStore.getState().setShowInfoPanel(false);
        if (newest !== "pins" && pinsOpen) setShowPins(false);
        if (newest !== "allThreads" && showAllThreads) setShowAllThreads(false);
        if (newest !== "notifications" && showNotifications) setShowNotifications(false);
      }
    } else if (openPanels.length === 1) {
      lastOpenedPanelRef.current = openPanels[0];
    } else {
      lastOpenedPanelRef.current = null;
    }
  }, [
    threadOpen,
    profileOpen,
    infoOpen,
    pinsOpen,
    showAllThreads,
    showNotifications,
    closeThread,
    setShowPins,
  ]);

  const globalSearchRef = useRef(null);

  const channelMessageRoute = matchPath(
    "/workspace/:workspaceId/channel/:channelId/message/:messageId",
    location.pathname,
  );
  const channelRoute = matchPath(
    "/workspace/:workspaceId/channel/:channelId",
    location.pathname,
  );
  const dmsMessageRoute = matchPath(
    "/workspace/:workspaceId/dms/:dmId/message/:messageId",
    location.pathname,
  );
  const dmsRoute = matchPath(
    "/workspace/:workspaceId/dms/:dmId",
    location.pathname,
  );
  const dmsHomeRoute = matchPath(
    "/workspace/:workspaceId/dms",
    location.pathname,
  );
  const legacyDmMessageRoute = matchPath(
    "/workspace/:workspaceId/dm/:dmId/message/:messageId",
    location.pathname,
  );
  const legacyDmRoute = matchPath(
    "/workspace/:workspaceId/dm/:dmId",
    location.pathname,
  );
  const activityWithSelectionRoute = matchPath(
    "/workspace/:workspaceId/activity/:notificationId",
    location.pathname,
  );
  const activityRoute = matchPath(
    "/workspace/:workspaceId/activity",
    location.pathname,
  );
  const filesWithSelectionRoute = matchPath(
    "/workspace/:workspaceId/files/:fileRefId",
    location.pathname,
  );
  const filesRoute = matchPath(
    "/workspace/:workspaceId/files",
    location.pathname,
  );

  // Detect the Later page route — when on this route, the Later Panel
  // must NEVER be shown in the sidebar; LaterPage renders the full content.
  const isLaterRoute = !!matchPath('/workspace/:workspaceId/later', location.pathname);

  const routeConversationId =
    channelMessageRoute?.params?.channelId ||
    channelRoute?.params?.channelId ||
    dmsMessageRoute?.params?.dmId ||
    dmsRoute?.params?.dmId ||
    null;
  const routeMessageId =
    channelMessageRoute?.params?.messageId ||
    dmsMessageRoute?.params?.messageId ||
    null;
  const activityNotificationId =
    activityWithSelectionRoute?.params?.notificationId || null;
  const filesSelectedFileId =
    filesWithSelectionRoute?.params?.fileRefId || null;
  const isActivityRoute = !!(activityRoute || activityWithSelectionRoute);
  const isFilesRoute = !!(filesRoute || filesWithSelectionRoute);
  const isToolsRoute = !!matchPath("/workspace/:workspaceId/tools", location.pathname);
  const isDMRoute = !!(dmsHomeRoute || dmsRoute || dmsMessageRoute);
  const localSearchConversationId = routeConversationId || activeChannelId || null;
  const localSearchChannel = useMemo(
    () => channels.find((candidate) => candidate._id === localSearchConversationId) || null,
    [channels, localSearchConversationId],
  );
  const legacyLocalSearchMessages = useChatStore((state) => (
    localSearchConversationId
      ? state.messagesByChannel?.[localSearchConversationId] || EMPTY_LIST
      : EMPTY_LIST
  ));
  const localSearchMessageIds = useChatStore((state) => (
    localSearchConversationId
      ? state.channelMessageIds?.[localSearchConversationId] || EMPTY_LIST
      : EMPTY_LIST
  ));
  const localSearchMessagesById = useChatStore((state) => state.messagesById);
  const localSearchMessages = useMemo(() => {
    if (!CHAT_FEATURE_FLAGS.normalizedMessageStore) return legacyLocalSearchMessages;
    if (!localSearchMessageIds.length) return EMPTY_LIST;
    return localSearchMessageIds
      .map((id) => localSearchMessagesById[id])
      .filter(Boolean);
  }, [legacyLocalSearchMessages, localSearchMessageIds, localSearchMessagesById]);

  const openDirectMessageFromSearch = useCallback(
    async (targetUserId) => {
      if (!workspaceId || !targetUserId) return;
      try {
        const channel = await useChannelStore.getState().createDM(targetUserId);
        if (channel?._id) {
          navigate(getDMPath(workspaceId, channel._id));
        }
      } catch {
        // createDM already handles user-facing toasts.
      }
    },
    [navigate, workspaceId],
  );

  const handleOpenSearchResult = useCallback(
    (item) => {
      if (!workspaceId) return;
      switch (item.type) {
        case "user":
          void openDirectMessageFromSearch(item.id);
          break;
        case "message":
          navigate(
            item.channelType === "dm"
              ? getDMPath(workspaceId, item.channelId, item.id)
              : getChannelPath(workspaceId, item.channelId, item.id),
          );
          break;
        case "channel":
          navigate(getChannelPath(workspaceId, item.id));
          break;
        case "dm":
          navigate(getDMPath(workspaceId, item.id));
          break;
        case "file":
          navigate(getFilesPath(workspaceId, item.referenceId));
          break;
        case "link":
          navigate(
            item.channelType === "dm"
              ? getDMPath(workspaceId, item.channelId, item.messageId)
              : getChannelPath(workspaceId, item.channelId, item.messageId),
          );
          break;
        case "page":
          if (item.path === "profile")
            useProfileStore.getState().openProfile(user);
          else if (item.path === "settings") setShowTopPreferences(true);
          else if (item.path === "activity") setShowNotifications(true);
          else if (item.path === "threads") setShowAllThreads(true);
          else if (item.path === "starred") setShowSaved(true);
          else {
            // Navigating to workspace pages (e.g. directories) should clear
            // the active channel so sidebar highlighting doesn't overlap.
            setActiveChannel(null);
            navigate(`/workspace/${workspaceId}/${item.path}`);
          }
          break;
        default:
          break;
      }
    },
    [workspaceId, navigate, user, openDirectMessageFromSearch],
  );

  const closeSearch = useCallback(() => {
    globalSearchRef.current?.close();
    setIsSearchOpen(false);
  }, []);

  // Stable handlers to pass down to ChatPanel (avoid recreating inline functions)
  const handleTogglePins = useCallback(() => {
    togglePinnedPanel();
    closeSearch();
  }, [togglePinnedPanel, closeSearch]);

  const handleOpenMobileSidebar = useCallback(() => setShowMobileSidebar(true), []);

  const openGlobalSearch = useCallback(() => {
    globalSearchRef.current?.open({ mode: "global" });
    setShowPins(false);
    setShowAllThreads(false);
    setShowNotifications(false);
    useProfileStore.getState().closeProfile();
    closeThread();
  }, [closeThread]);

  const toggleLocalSearch = useCallback(() => {
    if (!localSearchConversationId) return;
    globalSearchRef.current?.open({
      mode: localSearchChannel?.type === "dm" ? "dm" : "channel",
      channelId: localSearchConversationId,
    });
    setShowPins(false);
    setShowAllThreads(false);
    setShowNotifications(false);
    useProfileStore.getState().closeProfile();
    closeThread();
  }, [closeThread, localSearchChannel?.type, localSearchConversationId]);

  const openLocalSearchResultsPage = useCallback(
    (query, scopeId) => {
      if (!workspaceId || !scopeId || !query?.trim()) return;
      navigate(getSearchPath(workspaceId, scopeId, query.trim()));
      closeSearch();
    },
    [closeSearch, navigate, workspaceId],
  );

  // Resizable Sidebar
  const [sidebarWidth, setSidebarWidth] = useState(getSavedSidebarWidth);
  const isResizingRef = useRef(false);
  const [isResizing, setIsResizing] = useState(false);
  const [hasResized, setHasResized] = useState(() => {
    try {
      return !!localStorage.getItem(SIDEBAR_STORAGE_KEY);
    } catch {
      return false;
    }
  });
  const widthBeforeCollapseRef = useRef(SIDEBAR_DEFAULT);
  const sidebarCollapsed = sidebarWidth === SIDEBAR_COLLAPSED;
  const persistWidth = useCallback((w) => {
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, String(w));
    } catch { }
  }, []);

  const handleResizeStart = useCallback(
    (e) => {
      e.preventDefault();
      isResizingRef.current = true;
      setIsResizing(true);
      const startX = e.clientX,
        startW = sidebarCollapsed ? SIDEBAR_MIN : sidebarWidth;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      const onMove = (ev) => {
        const delta = ev.clientX - startX;
        setSidebarWidth(
          Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, startW + delta)),
        );
        setHasResized(true);
      };
      const onUp = () => {
        isResizingRef.current = false;
        setIsResizing(false);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        setSidebarWidth((w) => {
          persistWidth(w);
          return w;
        });
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    },
    [sidebarWidth, sidebarCollapsed, persistWidth],
  );

  const handleResizeDoubleClick = useCallback(() => {
    setHasResized(true);
    if (sidebarCollapsed) {
      const r = widthBeforeCollapseRef.current;
      setSidebarWidth(r);
      persistWidth(r);
    } else {
      widthBeforeCollapseRef.current = sidebarWidth;
      setSidebarWidth(SIDEBAR_COLLAPSED);
      persistWidth(SIDEBAR_COLLAPSED);
    }
  }, [sidebarCollapsed, sidebarWidth, persistWidth]);

  const shortcutHandlers = useMemo(
    () => ({
      toggleSearch: () => {
        openGlobalSearch();
      },
      toggleLocalSearch: () => {
        if (!localSearchConversationId) return;
        toggleLocalSearch();
      },
      toggleThreads: () => {
        setShowAllThreads((s) => !s);
        closeSearch();
        setShowPins(false);
        setShowNotifications(false);
        closeThread();
        useProfileStore.getState().closeProfile();
      },
      showShortcuts: () => setShowShortcuts((s) => !s),
      escape: () => {
        if (showShortcuts) setShowShortcuts(false);
        else if (isSearchOpen) closeSearch();
        else if (showPins) setShowPins(false);
        else if (showNotifications) setShowNotifications(false);
        else if (showAllThreads) setShowAllThreads(false);
        else if (profileUser) useProfileStore.getState().closeProfile();
      },
    }),
    [
      closeSearch,
      showShortcuts,
      isSearchOpen,
      showPins,
      showAllThreads,
      showNotifications,
      openGlobalSearch,
      profileUser,
      closeThread,
      localSearchConversationId,
      toggleLocalSearch,
    ],
  );
  useKeyboardShortcuts(shortcutHandlers);

  const idleTimerRef = useRef(null);
  const isIdleRef = useRef(false);
  const resetIdleTimer = useCallback(() => {
    if (isIdleRef.current) {
      isIdleRef.current = false;
      emitPresenceUpdate("online");
    }
    clearTimeout(idleTimerRef.current);
    idleTimerRef.current = setTimeout(
      () => {
        isIdleRef.current = true;
        emitPresenceUpdate("away");
      },
      5 * 60 * 1000,
    );
  }, []);
  useEffect(() => {
    const events = ["mousemove", "keydown", "click", "scroll", "touchstart"];
    events.forEach((e) =>
      window.addEventListener(e, resetIdleTimer, { passive: true }),
    );
    resetIdleTimer();
    return () => {
      events.forEach((e) => window.removeEventListener(e, resetIdleTimer));
      clearTimeout(idleTimerRef.current);
    };
  }, [resetIdleTimer]);

  const { prompt } = usePushSubscription({ enabled: !!user });

  useEffect(() => {
    const handleFocus = () => {
      const cId = useChannelStore.getState().activeChannelId;
      if (cId) getSocket()?.emit("window:focus", { channelId: cId });
    };
    const handleBlur = () => {
      getSocket()?.emit("window:blur", {});
    };
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);
    if (document.hasFocus()) handleFocus();
    return () => {
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  useEffect(() => {
    if (activeWorkspaceId) {
      fetchChannels(activeWorkspaceId);
      useNotificationStore.getState().fetchPreferences();
    }
  }, [fetchChannels, activeWorkspaceId]);

  useEffect(() => {
    closeSearch();
  }, [closeSearch, localSearchConversationId]);

  const selectedNotification = useMemo(
    () => notifications.find((n) => n._id === activityNotificationId) || null,
    [notifications, activityNotificationId],
  );
  const selectedFile = useMemo(
    () =>
      filesForModule.find((f) => f.referenceId === filesSelectedFileId) || null,
    [filesForModule, filesSelectedFileId],
  );

  useEffect(() => {
    if (!workspaceId) return;
    if (legacyDmMessageRoute?.params?.dmId) {
      navigate(
        getDMPath(
          workspaceId,
          legacyDmMessageRoute.params.dmId,
          legacyDmMessageRoute.params.messageId,
        ),
        { replace: true },
      );
      return;
    }
    if (legacyDmRoute?.params?.dmId) {
      navigate(getDMPath(workspaceId, legacyDmRoute.params.dmId), {
        replace: true,
      });
    }
  }, [workspaceId, legacyDmMessageRoute, legacyDmRoute, navigate]);

  useEffect(() => {
    if (!routeConversationId) return;
    const currentActiveChannelId = useChannelStore.getState().activeChannelId;
    if (routeConversationId === currentActiveChannelId) {
      fetchMembers(routeConversationId);
      return;
    }
    setActiveChannel(routeConversationId);
  }, [routeConversationId, workspaceId, fetchMembers, setActiveChannel]);

  useEffect(() => {
    if (activeChannelId && document.hasFocus())
      getSocket()?.emit("window:focus", { channelId: activeChannelId });
  }, [activeChannelId]);

  const lastRouteMessageRef = useRef(null);
  useEffect(() => {
    if (!routeMessageId || lastRouteMessageRef.current === routeMessageId)
      return;
    lastRouteMessageRef.current = routeMessageId;
    useChatStore.getState().setHighlightMessageId(routeMessageId);
    const t = setTimeout(
      () => useChatStore.getState().setHighlightMessageId(null),
      3500,
    );
    return () => clearTimeout(t);
  }, [routeMessageId]);

  useEffect(() => {
    if (!workspaceId || !routeMessageId) return;
    let cancelled = false;
    const syncDeepLinkMessage = async () => {
      try {
        const preferredChannelId = routeConversationId;
        if (preferredChannelId) {
          try {
            const aroundRes = await messageAPI.around(
              preferredChannelId,
              routeMessageId,
              { limit: 24 },
            );
            const aroundItems = aroundRes?.data?.data?.items || [];
            const highlighted =
              aroundRes?.data?.data?.highlightedMessageId || routeMessageId;
            if (!cancelled && aroundItems.length > 0) {
              useChatStore
                .getState()
                .upsertChannelMessages(preferredChannelId, aroundItems);
              useChatStore.getState().setHighlightMessageId(highlighted);
              if (preferredChannelId !== activeChannelId)
                setActiveChannel(preferredChannelId);
              return;
            }
          } catch { }
        }
        const { data } = await messageAPI.get(routeMessageId);
        const message = data?.data?.message || data?.data || null;
        if (!message || cancelled) return;
        const messageChannelId = asId(message.channelId);
        if (!messageChannelId) return;
        const routeChannelId = routeConversationId;
        if (routeChannelId && routeChannelId !== messageChannelId) {
          const isDM =
            message.channelId?.type === "dm" ||
            channels.find((c) => c._id === messageChannelId)?.type === "dm";
          navigate(
            isDM
              ? getDMPath(workspaceId, messageChannelId, routeMessageId)
              : getChannelPath(workspaceId, messageChannelId, routeMessageId),
            { replace: true },
          );
          return;
        }
        useChatStore
          .getState()
          .addMessage({ ...message, channelId: messageChannelId });
        if (messageChannelId !== activeChannelId)
          setActiveChannel(messageChannelId);
      } catch { }
    };
    syncDeepLinkMessage();
    return () => {
      cancelled = true;
    };
  }, [
    workspaceId,
    routeMessageId,
    routeConversationId,
    channels,
    navigate,
    activeChannelId,
    setActiveChannel,
  ]);

  useEffect(() => {
    if (!workspaceId || !dmsHomeRoute) return;
    const currentChatId = user?._id?.toString?.();
    const dmChannels = channels.filter((c) => {
      if (c.type !== "dm" || c.isArchived) return false;
      const isCreator = c.createdBy && c.createdBy.toString() === currentChatId;
      return !!c.lastMessageAt || isCreator;
    });
    if (!dmChannels.length) return;
    const nextDM = [...dmChannels].sort((a, b) => {
      const aU = unreads[a._id] || 0,
        bU = unreads[b._id] || 0;
      if (aU > 0 && bU === 0) return -1;
      if (aU === 0 && bU > 0) return 1;
      return (
        (b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0) -
        (a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0)
      );
    })[0];
    if (nextDM?._id)
      navigate(getDMPath(workspaceId, nextDM._id), { replace: true });
  }, [workspaceId, dmsHomeRoute, channels, navigate, unreads]);

  useEffect(() => {
    setShowMobileSidebar(false);
  }, [activeChannelId]);

  // Track conversation presence for unread count management.
  // IMPORTANT: 'channels' is intentionally NOT in the dependency array.
  // Adding it would cause clearActive() + setActive() to fire on every incoming
  // message (because handleNewMessage mutates the channels array), which creates
  // a race condition where isActive() returns false exactly when MESSAGE_CREATE fires.
  useEffect(() => {
    if (activeChannelId) {
      const channel = useChannelStore.getState().channels.find(c => c._id === activeChannelId);
      const type = channel?.type === 'dm' ? 'dm' : 'channel';
      conversationPresence.setActive(activeChannelId, type);
    } else {
      conversationPresence.clearActive();
    }

    return () => {
      // Only clear on unmount, not on every channels array mutation
      conversationPresence.clearActive();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChannelId]);

  /**
   * Open a thread panel.
   *
   * When `withHighlight` is true (called from AllThreadsPanel / mentions / search):
   *   - Navigate to the correct channel.
   *   - Scroll the parent message into view.
   *   - Apply a temporary highlight (3–5 second fade).
   *   - Open the thread panel.
   *
   * When `withHighlight` is false / undefined (called from MessageItem "View Thread"):
   *   - Just open the thread panel.
   *   - Do NOT highlight or auto-scroll in the main chat.
   */
  const openThread = (thread, withHighlight = false) => {
    const channelId =
      typeof thread.channelId === "object"
        ? thread.channelId._id
        : thread.channelId;
    if (channelId && channelId !== activeChannelId)
      useChannelStore.getState().setActiveChannel(channelId);

    const rootMessageId =
      typeof thread.rootMessageId === "object"
        ? thread.rootMessageId._id
        : thread.rootMessageId;

    // Highlight & scroll parent message when opening from AllThreads / search / mentions.
    // Use requestAnimationFrame + timeout to ensure the channel switch has completed
    // and messages have loaded before setting the highlight/scroll.
    if (withHighlight && rootMessageId) {
      requestAnimationFrame(() => {
        setTimeout(() => {
          useChatStore.getState().setScrollAndHighlightMessage(rootMessageId);
        }, 600);
      });
    }

    openThreadAction(thread);
    useProfileStore.getState().closeProfile();
    setShowAllThreads(false);
  };

  /**
   * Jump to a message in the main chat from a thread reply context.
   * This triggers scroll + yellow highlight + auto-dismiss after 3s.
   */
  const jumpToMessage = useCallback((messageId, channelId) => {
    if (channelId && channelId !== activeChannelId) {
      useChannelStore.getState().setActiveChannel(channelId);
    }
    useChatStore.getState().setScrollAndHighlightMessage(messageId);
  }, [activeChannelId]);

  const openProfile = (u) => {
    useProfileStore.getState().openProfile(u);
    closeThread();
    useChannelStore.getState().setShowInfoPanel(false);
  };

  const openFilePreview = useCallback((file, allFiles = []) => {
    setPreviewFile(file);
    setPreviewFiles(allFiles.length > 0 ? allFiles : [file]);
  }, []);

  useEffect(() => {
    const unsub = onPreviewRequest((file, files) => {
      if (!file) return;
      openFilePreview(file, files);
    });
    return () => unsub && unsub();
  }, [openFilePreview]);

  const handleSaveMessage = useCallback(async (messageId) => {
    if (!messageId) return;

    const laterStore = useLaterStore.getState();
    const wasSaved = laterStore.savedMessageIds.has(messageId);
    const prevIds = new Set(laterStore.savedMessageIds);
    const prevSavedMessages = [...laterStore.savedMessages];

    // ── Optimistic update: toggle saved state instantly ──
    const newIds = new Set(prevIds);
    if (wasSaved) {
      newIds.delete(messageId);
      useLaterStore.setState({
        savedMessageIds: newIds,
        savedMessages: prevSavedMessages.filter((m) => m.messageId?._id !== messageId),
      });
    } else {
      newIds.add(messageId);
      useLaterStore.setState({ savedMessageIds: newIds });
    }

    try {
      const { data } = await savedMessageAPI.toggle(messageId);
      const { saved, savedMessage } = data.data;
      toast.success(saved ? "Message saved" : "Message unsaved", {
        duration: 1500,
      });
      // Reconcile full saved-message record from server response
      if (saved && savedMessage) {
        useLaterStore.getState().addSavedMessage(savedMessage);
      } else if (!saved) {
        useLaterStore.getState().removeSavedMessage(messageId);
      }
    } catch {
      // Rollback on failure
      useLaterStore.setState({
        savedMessageIds: prevIds,
        savedMessages: prevSavedMessages,
      });
      toast.error("Failed to save message");
    }
  }, []);

  const handleSelectActivityNotification = useCallback(
    (notification) => {
      const data = normalizeNotification(notification);
      if (!workspaceId || !data?._id) return;
      const channelId = resolveNotificationChannelId(data);
      if (channelId) {
        setActiveChannel(channelId);
      }
      navigate(getActivityPath(workspaceId, data._id));
      if (data.sourceType === "message" && (data.messageId || data.sourceId)) {
        const messageId = asId(data.messageId || data.sourceId);
        if (messageId) {
          useChatStore.getState().setHighlightMessageId(messageId);
          setTimeout(
            () => useChatStore.getState().setHighlightMessageId(null),
            3500,
          );
        }
      }
      if (data.type === "thread_reply") {
        const rootId = asId(data.threadId || data.messageId || data.sourceId);
        if (rootId && channelId) {
          openThread({ rootMessageId: rootId, channelId });
        }
      }
    },
    [workspaceId, navigate, setActiveChannel, channels],
  );

  const handleAutoSelectActivityNotification = useCallback(
    (notification) => {
      if (!workspaceId || !notification?._id || activityNotificationId) return;
      const channelId = resolveNotificationChannelId(notification);
      if (channelId) {
        setActiveChannel(channelId);
      }
      navigate(getActivityPath(workspaceId, notification._id), {
        replace: true,
      });
    },
    [workspaceId, activityNotificationId, navigate, setActiveChannel],
  );

  const handleSelectFileForModule = useCallback(
    (file) => {
      if (!workspaceId || !file?.referenceId) return;
      navigate(getFilesPath(workspaceId, file.referenceId));
    },
    [workspaceId, navigate],
  );

  const handleOpenFileInChat = useCallback(() => {
    if (!workspaceId || !selectedFile) return;
    const channelId = asId(selectedFile.channelId);
    if (!channelId) return;
    const messageId = asId(selectedFile.messageId);
    const channelType =
      selectedFile.channel?.type ||
      channels.find((c) => c._id === channelId)?.type;
    setActiveChannel(channelId);
    navigate(
      channelType === "dm"
        ? getDMPath(workspaceId, channelId, messageId)
        : getChannelPath(workspaceId, channelId, messageId),
    );
  }, [workspaceId, selectedFile, channels, setActiveChannel, navigate]);

  const activeChannel = channels.find((c) => c._id === activeChannelId) || null;
  const activeWorkspacePanel = useUIStore((s) => s.activeWorkspacePanel);
  const clearActiveWorkspacePanel = useUIStore((s) => s.clearActiveWorkspacePanel);

  // Determine what to show in the left context sidebar.
  // The Later Panel is shown whenever the Workspace UI state marks it active.
  // This keeps the Workspace Sidebar bookmark action independent from the
  // /later page route so users can open the panel at any time.
  const showLaterPanelInSidebar = activeWorkspacePanel === 'later';

  const renderContextSidebar = (isMobile = false) => {
    const onJumpToMessage = (msg) => {
      const channelId = asId(msg.channelId) || msg.channelId;
      const messageId = asId(msg._id) || msg._id;
      if (channelId !== activeChannelId)
        useChannelStore.getState().setActiveChannel(channelId);
      navigate(getChannelPath(workspaceId, channelId, messageId));
      if (isMobile) setShowMobileSidebar(false);
    };

    const onJumpToCanvas = (canvas) => {
      const channelId = asId(canvas.channelId) || canvas.channelId;
      const canvasId = asId(canvas._id) || canvas._id;
      if (channelId !== activeChannelId)
        useChannelStore.getState().setActiveChannel(channelId);
      navigate(getChannelPath(workspaceId, channelId), {
        state: { targetTab: `canvas:${canvasId}`, targetChannelId: channelId }
      });
      if (isMobile) setShowMobileSidebar(false);
    };

    if (showLaterPanelInSidebar) {
      return (
        <LaterPanel 
          onJumpToMessage={onJumpToMessage} 
          onJumpToCanvas={onJumpToCanvas}
        />
      );
    }

    if (isActivityRoute) {
      return (
        <ActivityContextSidebar
          selectedNotificationId={activityNotificationId}
          onSelectNotification={(n) => {
            handleSelectActivityNotification(n);
            if (isMobile) setShowMobileSidebar(false);
          }}
          onAutoSelect={handleAutoSelectActivityNotification}
        />
      );
    }

    if (isFilesRoute) {
      return (
        <FilesContextSidebar
          selectedFileId={filesSelectedFileId}
          onSelectFile={(f) => {
            handleSelectFileForModule(f);
            if (isMobile) setShowMobileSidebar(false);
          }}
          onFilesChanged={setFilesForModule}
        />
      );
    }

    if (isToolsRoute) {
      return <ToolsContextSidebar />;
    }

    return (
      <NavigationSidebar
        mode={isDMRoute ? "dms" : "home"}
        onClose={isMobile ? () => setShowMobileSidebar(false) : undefined}
        showAllThreads={showAllThreads}
        onToggleAllThreads={() => {
          setShowAllThreads((s) => !s);
          // Clear active channel so Threads view doesn't overlap with a
          // selected channel in the sidebar.
          setActiveChannel(null);
          closeSearch();
          setShowPins(false);
          setShowNotifications(false);
          setShowSaved(false);
          useProfileStore.getState().closeProfile();
          closeThread();
        }}
        onToggleNotifications={() => {
          setShowNotifications((s) => !s);
          setShowAllThreads(false);
          closeSearch();
          setShowPins(false);
          useProfileStore.getState().closeProfile();
          closeThread();
        }}
      />
    );
  };

  return (
    <div className="h-full flex flex-col" style={{ background: "var(--bg-primary)" }}>
      <GlobalTopBar
        user={user}
        workspaceId={workspaceId}
        navigationSidebarWidth={
          sidebarCollapsed ? 60 : (hasResized ? sidebarWidth : null)
        }
        searchRef={globalSearchRef}
        messages={localSearchMessages}
        onBack={goBack}
        onForward={goForward}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onOpenSearchResult={handleOpenSearchResult}
        onOpenResultsPage={openLocalSearchResultsPage}
        onOpenChange={setIsSearchOpen}
        onOpenHelp={() => setShowShortcuts((s) => !s)}
        onOpenNotifications={() => setShowNotifications((s) => !s)}
        unreadNotifications={unreadNotifications}
      />

      <div className="flex-1 flex flex-row min-h-0 overflow-hidden">
        <div className="hide-on-mobile">
          <ErrorBoundary name="WorkspaceSidebar" compact>
            <WorkspaceSidebar />
          </ErrorBoundary>
        </div>

        <div
          className="hide-on-mobile relative"
          style={{
            width: sidebarCollapsed ? "60px" : (hasResized ? `${sidebarWidth}px` : "var(--nav-sidebar-width)"),
            minWidth: sidebarCollapsed ? "60px" : (hasResized ? `${sidebarWidth}px` : "var(--nav-sidebar-width)"),
            transition: isResizing
              ? "none"
              : "width 200ms ease, min-width 200ms ease",
          }}
        >
          <ErrorBoundary name="ContextSidebar" compact>
            {renderContextSidebar(false)}
          </ErrorBoundary>
          <div
            className="sidebar-resize-handle"
            onMouseDown={handleResizeStart}
            onDoubleClick={handleResizeDoubleClick}
            title="Drag to resize, double-click to collapse"
          />
        </div>

        {showMobileSidebar && (
          <>
            <div
              className="sidebar-overlay active"
              onClick={() => setShowMobileSidebar(false)}
            />
            <div className="sidebar-mobile">
              <ErrorBoundary name="ContextSidebar" compact>
                {renderContextSidebar(true)}
              </ErrorBoundary>
            </div>
          </>
        )}

        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <div className="flex-1 flex min-w-0 overflow-hidden">
          <ErrorBoundary name="Content">
            {(() => {
              if (isActivityRoute)
                return (
                  <ActivityMainPane
                    selectedNotification={selectedNotification}
                    selectedChannelId={resolveNotificationChannelId(
                      selectedNotification,
                    )}
                    onOpenMobileSidebar={handleOpenMobileSidebar}
                    workspaceId={workspaceId}
                    onOpenThread={openThread}
                    onToggleSearch={toggleLocalSearch}
                    onTogglePins={handleTogglePins}
                    onOpenProfile={openProfile}
                    onOpenFilePreview={openFilePreview}
                    onSaveMessage={handleSaveMessage}
                  />
                );
              if (isFilesRoute)
                return (
                  <FilesMainPane
                    selectedFile={selectedFile}
                    files={filesForModule}
                    onPreview={(f) => {
                      setPreviewFile(f);
                      setPreviewFiles(filesForModule);
                    }}
                    onDownload={handleDownload}
                    onOpenInChat={handleOpenFileInChat}
                    onOpenMobileSidebar={handleOpenMobileSidebar}
                  />
                );
              // Check page routes — this includes /later which renders LaterPage
              const matchedEntry = Object.entries(PAGE_ROUTES).find(([key]) =>
                matchPath(`/workspace/:workspaceId/${key}`, location.pathname),
              );
              const PageComponent = matchedEntry?.[1] ?? null;
              if (PageComponent)
                return (
                  <Suspense
                    fallback={
                      <div
                        className="flex-1 flex items-center justify-center"
                        style={{ background: "var(--bg-primary)" }}
                      >
                        <div className="cl-spinner" />
                      </div>
                    }
                  >
                    <PageComponent />
                  </Suspense>
                );
              return activeChannelId ? (
                <ChatPanel
                  channelId={activeChannelId}
                  workspaceId={workspaceId}
                  onOpenThread={openThread}
                  onToggleSearch={toggleLocalSearch}
                  onTogglePins={handleTogglePins}
                  onOpenProfile={openProfile}
                  onOpenFilePreview={openFilePreview}
                  onOpenMobileSidebar={handleOpenMobileSidebar}
                  onSaveMessage={handleSaveMessage}
                />
              ) : (
                <WelcomeScreen onOpenMobileSidebar={handleOpenMobileSidebar} />
              );
            })()}
          </ErrorBoundary>
          {activeThread && (
            <ErrorBoundary name="Thread Panel">
              <ThreadPanel thread={activeThread} onClose={closeThread} />
            </ErrorBoundary>
          )}
          {showInfoPanel &&
            activeChannel &&
            !activeThread &&
            !showPins &&
            !profileUser && (
              <ErrorBoundary name="Channel Info" compact>
                <ChannelInfoPanel
                  channel={activeChannel}
                  onOpenProfile={openProfile}
                />
              </ErrorBoundary>
            )}
          {showPins && activeChannelId && !activeThread && (
            <ErrorBoundary name="Pinned Messages" compact>
              <PinnedMessagesPanel
                channelId={activeChannelId}
                onClose={() => setShowPins(false)}
                onJumpToMessage={(msg) => {
                  const channelId = asId(msg.channelId) || msg.channelId;
                  const messageId = asId(msg._id) || msg._id;
                  if (channelId !== activeChannelId) {
                    useChannelStore.getState().setActiveChannel(channelId);
                  }
                  navigate(getChannelPath(workspaceId, channelId, messageId));
                  setShowPins(false);
                }}
              />
            </ErrorBoundary>
          )}
          {showAllThreads && !activeThread && (
            <ErrorBoundary name="All Threads" compact>
              <AllThreadsPanel
                onClose={() => setShowAllThreads(false)}
                onOpenThread={openThread}
              />
            </ErrorBoundary>
          )}
          {profileUser && (
            <ErrorBoundary name="Profile" compact>
              <ProfileSidePanel
                user={profileUser}
                onClose={() => useProfileStore.getState().closeProfile()}
              />
            </ErrorBoundary>
          )}
          {showNotifications && (
            <ErrorBoundary name="Notifications" compact>
              <NotificationPanel
                onClose={() => setShowNotifications(false)}
                onSelectNotification={handleSelectActivityNotification}
              />
            </ErrorBoundary>
          )}
        </div>
      </div>
      </div>
      {previewFile && (
        <ErrorBoundary name="FilePreviewModal">
          <FilePreviewModal
            file={previewFile}
            files={previewFiles}
            onClose={() => {
              setPreviewFile(null);
              setPreviewFiles([]);
            }}
          />
        </ErrorBoundary>
      )}
      {showShortcuts && (
        <KeyboardShortcutsModal onClose={() => setShowShortcuts(false)} />
      )}
      {showTopPreferences && (
        <PreferencesModal
          defaultTab={typeof showTopPreferences === 'string' ? showTopPreferences : 'appearance'}
          onClose={() => setShowTopPreferences(false)}
        />
      )}
      {showTopSetStatus && (
        <SetStatusModal onClose={() => setShowTopSetStatus(false)} />
      )}
      <DownloadsModalWrapper channelId={activeChannelId} />
      <PushNotificationPrompt prompt={prompt} />
      <UpdateNotificationBanner onOpenAbout={() => setShowTopPreferences('about')} />
    </div>
  );
}

/* ─── GlobalTopBar ────────────────────────────────────────────────────────── */

function GlobalTopBar({
  user,
  workspaceId,
  navigationSidebarWidth,
  searchRef,
  messages,
  onBack,
  onForward,
  canGoBack,
  canGoForward,
  onOpenSearchResult,
  onOpenResultsPage,
  onOpenChange,
  onOpenHelp,
  onOpenNotifications,
  unreadNotifications = 0,
}) {
  const navigate = useNavigate();
  const [workspaceModal, setWorkspaceModal] = useState(null);
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    if (window.electronAPI?.isMaximized) {
      window.electronAPI.isMaximized().then((max) => setIsMaximized(!!max));
    }
    if (window.electronAPI?.onMaximizedChange) {
      const unsub = window.electronAPI.onMaximizedChange((max) => {
        setIsMaximized(!!max);
      });
      return () => {
        if (typeof unsub === "function") unsub();
      };
    }
  }, []);

  useEffect(() => {
    if (isDesktopApp()) {
      updateWindowControlsContrast();
    }
  }, []);

  const closeWorkspaceModal = () => setWorkspaceModal(null);
  const openJoinedWorkspace = (workspace) => {
    closeWorkspaceModal();
    if (workspace?._id) navigate(`/workspace/${workspace._id}`);
  };

  const handleMinimize = () => {
    if (window.electronAPI?.minimize) {
      window.electronAPI.minimize();
    }
  };

  const handleMaximize = () => {
    if (window.electronAPI?.maximize) {
      window.electronAPI.maximize();
    }
  };

  const handleClose = () => {
    if (window.electronAPI?.close) {
      window.electronAPI.close();
    }
  };

  const hasNativeControls = typeof window !== 'undefined' && Boolean(window.electronAPI?.hasNativeWindowControls);
  const isDesktop = isDesktopApp();

  return (
    <>
      <header
        className="cl-topbar"
        style={{
          position: 'relative',
          '--cl-nav-sidebar-width': navigationSidebarWidth
            ? `${navigationSidebarWidth}px`
            : 'var(--nav-sidebar-width)',
          paddingRight: hasNativeControls ? '148px' : '12px',
        }}
      >
        <div className="cl-topbar__workspace">
          <WorkspaceSwitcher
            onOpenCreate={() => setWorkspaceModal("create")}
            onOpenJoin={() => setWorkspaceModal("join")}
            onOpenSettings={() => setWorkspaceModal("settings")}
            onOpenInvite={() => setWorkspaceModal("invite")}
          />
        </div>

        <div className="cl-topbar__nav">
          <button
            className="cl-topbar__nav-btn"
            onClick={onBack}
            aria-label="Go back"
            title="Go back"
            disabled={!canGoBack}
            style={{
              opacity: canGoBack ? 1 : 0.4,
              cursor: canGoBack ? "pointer" : "default"
            }}
          >
            <ArrowLeft size={15} />
          </button>
          <button
            className="cl-topbar__nav-btn"
            onClick={onForward}
            aria-label="Go forward"
            title="Go forward"
            disabled={!canGoForward}
            style={{
              opacity: canGoForward ? 1 : 0.4,
              cursor: canGoForward ? "pointer" : "default"
            }}
          >
            <ArrowRight size={15} />
          </button>
        </div>

        <div className="cl-topbar__search-wrap">
          <UnifiedSearch
            ref={searchRef}
            user={user}
            workspaceId={workspaceId}
            messages={messages}
            onOpenResult={onOpenSearchResult}
            onOpenResultsPage={onOpenResultsPage}
            onOpenChange={onOpenChange}
          />
        </div>

        <div className="cl-topbar__actions">
          <button
            className="cl-topbar__action-btn cl-topbar__win-btn"
            onClick={onOpenHelp}
            title="Help & Shortcuts"
            aria-label="Help & Shortcuts"
          >
            <CircleHelp size={16} />
          </button>

          {!hasNativeControls && isDesktop && (
            <div className="cl-topbar__window-controls">
              <button
                className="cl-topbar__action-btn cl-topbar__win-btn cl-topbar__window-control"
                onClick={handleMinimize}
                title="Minimize"
                aria-label="Minimize"
              >
                <Minus size={15} />
              </button>

              <button
                className="cl-topbar__action-btn cl-topbar__win-btn cl-topbar__window-control"
                onClick={handleMaximize}
                title={isMaximized ? "Restore" : "Maximize"}
                aria-label={isMaximized ? "Restore" : "Maximize"}
              >
                {isMaximized ? <Copy size={14} /> : <Square size={14} />}
              </button>

              <button
                className="cl-topbar__action-btn cl-topbar__win-btn cl-topbar__close-btn cl-topbar__window-control"
                onClick={handleClose}
                title="Close"
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
          )}
        </div>
      </header>

      {workspaceModal === "create" && (
        <CreateWorkspaceModal
          onClose={closeWorkspaceModal}
          onCreated={openJoinedWorkspace}
        />
      )}
      {workspaceModal === "join" && (
        <JoinWorkspaceModal
          onClose={closeWorkspaceModal}
          onJoined={openJoinedWorkspace}
        />
      )}
      {workspaceModal === "settings" && (
        <WorkspaceSettingsModal onClose={closeWorkspaceModal} />
      )}
      {workspaceModal === "invite" && (
        <InviteMembersModal
          isOpen
          onClose={closeWorkspaceModal}
          workspaceId={workspaceId}
        />
      )}
    </>
  );
}

/* ─── WelcomeScreen ───────────────────────────────────────────────────────── */

function WelcomeScreen({ onOpenMobileSidebar }) {
  return (
    <div className="cl-welcome" style={{ background: "var(--bg-primary)" }}>
      <div className="cl-welcome__card">
        <button
          className="cl-welcome__mobile-btn"
          onClick={onOpenMobileSidebar}
        >
          Open sidebar
        </button>
        
        <img
          src={`${import.meta.env.BASE_URL}logo.png`}
          alt="TaskChat logo"
          width={100}
          height={100}
          className="cl-welcome__logo"
        />
        
        <h2 className="cl-welcome__title">Welcome to TaskChat</h2>
        <p className="cl-welcome__desc">
          Select a channel or DM from the sidebar to start collaborating with
          your team.
        </p>
        <div className="cl-welcome__pills">
          <span className="cl-welcome__pill">
            <span
              className="cl-welcome__pill-dot"
              style={{ background: "var(--status-online, #22c55e)", animationDelay: "0ms" }}
            />
            Real-time messaging
          </span>
          <span className="cl-welcome__pill">
            <span
              className="cl-welcome__pill-dot"
              style={{ background: "var(--accent-color, var(--accent-primary))", animationDelay: "300ms" }}
            />
            Project channels
          </span>
          <span className="cl-welcome__pill">
            <span
              className="cl-welcome__pill-dot"
              style={{ background: "#a78bfa", animationDelay: "600ms" }}
            />
            File sharing
          </span>
        </div>
      </div>
    </div>
  );
}

/* ─── ActivityMainPane ────────────────────────────────────────────────────── */

function ActivityMainPane({
  selectedNotification,
  selectedChannelId,
  onOpenMobileSidebar,
  workspaceId,
  onOpenThread,
  onToggleSearch,
  onTogglePins,
  onOpenProfile,
  onOpenFilePreview,
  onSaveMessage,
}) {
  return (
    <section className="flex-1 min-w-0 flex flex-col" style={{ background: "var(--bg-primary)" }}>
      {!selectedNotification && (
        <div className="cl-empty-pane">
          <div className="cl-empty-pane__inner">
            <button className="cl-empty-pane__mobile-btn" onClick={onOpenMobileSidebar}>
              Open activity list
            </button>
            <div
              className="cl-empty-pane__icon-wrap"
              style={{
                background: "color-mix(in srgb, var(--accent-color, var(--accent-primary)) 10%, var(--bg-secondary))",
                borderColor: "color-mix(in srgb, var(--accent-color, var(--accent-primary)) 20%, transparent)",
              }}
            >
              <Activity size={26} style={{ color: "var(--accent-color, var(--accent-primary))", opacity: 0.8 }} />
            </div>
            <p className="cl-empty-pane__title">Select an activity</p>
            <p className="cl-empty-pane__sub">
              Choose a notification from the list to open its related conversation.
            </p>
          </div>
        </div>
      )}
      {selectedNotification && !selectedChannelId && (
        <div className="cl-empty-pane">
          <div className="cl-empty-pane__inner">
            <div className="cl-empty-pane__icon-wrap">
              <Info size={26} style={{ color: "var(--text-muted)", opacity: 0.6 }} />
            </div>
            <p className="cl-empty-pane__title">No chat target</p>
            <p className="cl-empty-pane__sub">
              This activity doesn't link to a specific channel or DM.
            </p>
          </div>
        </div>
      )}
      {selectedNotification && selectedChannelId && (
        <>
          {/* <div className="cl-activity-context-bar">
            <span className="cl-activity-context-bar__tag">
              <Zap size={10} />
              Activity
            </span>
            <ChevronRight size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
            <span className="cl-activity-context-bar__name">
              {getNotificationText(selectedNotification)}
            </span>
          </div> */}
          <ChatPanel
            channelId={selectedChannelId}
            workspaceId={workspaceId}
            onOpenThread={onOpenThread}
            onToggleSearch={onToggleSearch}
            onTogglePins={onTogglePins}
            onOpenProfile={onOpenProfile}
            onOpenFilePreview={onOpenFilePreview}
            onSaveMessage={onSaveMessage}
          />
        </>
      )}
    </section>
  );
}

/* ─── FilesMainPane ───────────────────────────────────────────────────────── */

function FilesMainPane({ selectedFile, onPreview, onDownload, onOpenInChat, onOpenMobileSidebar }) {
  const fileName = selectedFile ? getFileDisplayName(selectedFile) : "Untitled file";
  const fileIconColor = getPreviewAccent(selectedFile);

  return (
    <section className="flex-1 min-w-0 flex flex-col" style={{ background: "var(--bg-primary)" }}>
      {!selectedFile ? (
        <div className="cl-empty-pane">
          <div className="cl-empty-pane__inner">
            <button className="cl-empty-pane__mobile-btn" onClick={onOpenMobileSidebar}>
              Open file list
            </button>
            <div
              className="cl-empty-pane__icon-wrap"
              style={{
                background: "color-mix(in srgb, #3b82f6 10%, var(--bg-secondary))",
                borderColor: "color-mix(in srgb, #3b82f6 20%, transparent)",
              }}
            >
              <FolderOpen size={26} style={{ color: "var(--accent-primary)", opacity: 0.8 }} />
            </div>
            <p className="cl-empty-pane__title">Select a file</p>
            <p className="cl-empty-pane__sub">
              Choose a file from the list to preview it or jump to its conversation.
            </p>
          </div>
        </div>
      ) : (
        <div className="h-full flex flex-col">
          <div className="cl-breadcrumb-bar">
            <div className="cl-breadcrumb-bar__left">
              <span className="cl-breadcrumb-bar__label">Files</span>
              <ChevronRight size={13} className="cl-breadcrumb-bar__arrow" />
              <span className="cl-breadcrumb-bar__name">{fileName}</span>
            </div>
            <div className="cl-file-actions">
              <button className="cl-file-btn cl-file-btn--ghost" onClick={() => onPreview?.(selectedFile)} title="Preview">
                <Eye size={13} /><span>Preview</span>
              </button>
              <button className="cl-file-btn cl-file-btn--ghost" onClick={() => onDownload(selectedFile)} title="Download">
                <Download size={13} /><span>Download</span>
              </button>
              <button className="cl-file-btn cl-file-btn--primary" onClick={onOpenInChat} title="Open in chat">
                <ExternalLink size={13} /><span>Open in chat</span>
              </button>
            </div>
          </div>
          <div className="cl-file-preview-shell">
            <div className="cl-file-preview-card">
              <div className="cl-file-preview-card__header">
                <div
                  className="cl-file-preview-card__icon"
                  style={{
                    background: `color-mix(in srgb, ${fileIconColor} 14%, transparent)`,
                    border: `1px solid color-mix(in srgb, ${fileIconColor} 22%, transparent)`,
                  }}
                >
                  <FilePreviewKindIcon file={selectedFile} size={15} style={{ color: fileIconColor }} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="cl-file-preview-card__title">{fileName}</div>
                  <div className="cl-file-preview-card__meta">
                    {selectedFile.mimeType || "Unknown type"} · {formatSize(selectedFile.fileSize)}
                  </div>
                </div>
              </div>
              <div
                className="cl-file-preview-card__body"
                style={{ padding: 0, alignItems: 'stretch', overflow: 'hidden' }}
              >
                <FilePreviewRenderer
                  file={selectedFile}
                  variant="panel"
                  onDownload={onDownload}
                  autoPlay={false}
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
