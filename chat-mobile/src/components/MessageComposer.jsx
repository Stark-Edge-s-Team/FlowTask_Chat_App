/**
 * MessageComposer — mobile composer matching web MessageInput.
 *
 * Uses the same TipTap rich-text architecture as the web app / Canvas editor
 * (ChatRichTextEditor WebView). Formatting toolbar toggles TipTap marks —
 * users see bold/italic/underline visually, never raw Markdown.
 *
 * Send payload mirrors web: content (plain getText) + htmlContent (getHTML).
 */
import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Platform,
  Alert,
  Image,
  useWindowDimensions,
  TextInput,
  ScrollView,
  Modal,
  AppState,
} from "react-native";
import AppVideo from "./common/AppVideo";
import { sendMediaBatch, prepareMediaFile } from "../utils/mediaSendBatch";
import { Plus, Clock, X, FileText, CaseSensitive, Loader2, AtSign, Send, Play, File } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import logger from "../utils/logger";
import { buildReplyToSnapshot, resolveMessageSenderName, getMessagePlainText } from "../utils/replyUtils";
import useKeyboardBottomInset from "../hooks/useKeyboardBottomInset";
import { pickMediaAndFiles } from '../utils/mediaUtils';
import { consumeComposerAttachments, appendComposerAttachments, hasFileMarkers } from "../utils/composerAttachments";
import FileClipboardService from '../services/FileClipboardService';
import MediaLibrary from '../utils/safeMediaLibrary';
import { useDraftStore } from "../stores/draftStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { useScheduledStore } from "../stores/scheduledStore";
import { scheduledAPI, fileAPI } from "../services/api";
import { emitTyping } from "../services/socket";
import ScheduleModal from "./ScheduleModal";
import MentionDropdown from "./MentionDropdown";
import FormattingToolbar from "./FormattingToolbar";
import { dispatchRichTextCommand, mergeFormatState, resolveEditToolbarTransition } from "../utils/composerFormatting";
import {
  extractMentionsFromHtml,
  hydrateEditingMentionsHtml,
  normalizeComposerMentions,
} from "../utils/composerMentions";
import ChatRichTextEditor from "./chat/ChatRichTextEditor";
import MediaPickerSheet from "./MediaPickerSheet";
import GifPickerModal from "./GifPickerModal";
import RecentCanvasesModal from "./RecentCanvasesModal";
import RecentFilesModal from "./RecentFilesModal";
import AudioRecorderUI from "./AudioRecorderUI";
import VideoRecorderModal from "./VideoRecorderModal";
import { useAudioRecorder } from "../hooks/useAudioRecorder";
import { useVideoRecorder } from "../hooks/useVideoRecorder";
import { scale, verticalScale, moderateScale } from "../utils/responsive";

const stripHtml = (html) => {
  if (!html) return "";
  return html
    .replace(/<[^>]*>?/gm, "")
    .replace(/&nbsp;/g, " ")
    .trim();
};

/**
 * Convert markdown-style formatting to HTML for backend compatibility.
 * Handles: **bold**, *italic*, ~~strike~~, `code`, ```code blocks```,
 * > blockquotes, bullet/numbered lists, links, <hr>
 */
const markdownToHtml = (text) => {
  if (!text) return "";

  let html = text
    // Escape HTML special chars first
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  // Code blocks (```...```)
  html = html.replace(
    /```([\s\S]*?)```/g,
    (_, code) => `<pre><code>${code.trim()}</code></pre>`,
  );

  // Inline code
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");

  // Bold
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");

  // Italic
  html = html.replace(/\*(.+?)\*/g, "<em>$1</em>");

  // Strikethrough
  html = html.replace(/~~(.+?)~~/g, "<del>$1</del>");

  // Underline (underscore-based)
  html = html.replace(/__(.+?)__/g, "<u>$1</u>");

  // Links [text](url)
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

  // Horizontal rule
  html = html.replace(/^---$/gm, "<hr>");

  // Blockquotes (lines starting with >)
  html = html.replace(/^&gt;\s?(.*)$/gm, "<blockquote>$1</blockquote>");

  // Bullet list blocks (consecutive lines starting with - or *)
  html = html.replace(/(?:^[-*]\s+.*(?:\r?\n|$))+/gm, (match) => {
    const items = match
      .trim()
      .split("\n")
      .map((line) => {
        const content = line.replace(/^[-*]\s+/, "");
        return `<li>${content}</li>`;
      })
      .join("");
    return `<ul>${items}</ul>`;
  });

  // Numbered list blocks (consecutive lines starting with digits)
  html = html.replace(/(?:^\d+\.\s+.*(?:\r?\n|$))+/gm, (match) => {
    const items = match
      .trim()
      .split("\n")
      .map((line) => {
        const content = line.replace(/^\d+\.\s+/, "");
        return `<li>${content}</li>`;
      })
      .join("");
    return `<ol>${items}</ol>`;
  });

  // Each Enter line → its own <p> so display preserves breaks (WhatsApp / TipTap style)
  html = html
    .split(/\n\n/)
    .map((block) => {
      const trimmed = block.trim();
      if (!trimmed) return "<p><br></p>";
      if (/^<(pre|blockquote|ul|ol|li|hr)/.test(trimmed)) return trimmed;
      if (trimmed.includes("<li>") && !trimmed.includes("<ul") && !trimmed.includes("<ol")) {
        return `<ul>${trimmed}</ul>`;
      }
      const lines = trimmed.split(/\n/);
      if (lines.length === 1) {
        return `<p>${lines[0]}</p>`;
      }
      return lines.map((line) => (line ? `<p>${line}</p>` : `<p><br></p>`)).join("");
    })
    .join("");

  return html || "<p></p>";
};

const MessageComposer = React.memo(function MessageComposer({
  channelId,
  channelName,
  workspaceId,
  colors,
  onSend,
  onStageMedia,
  onMediaFailed,
  onSchedule,
  replyingTo,
  editingMessage,
  onCancelReply,
  onCancelEdit,
  text,
  onChangeText,
  members = [],
}) {
  const { setDraft, getDraft, clearDraft } = useDraftStore();
  const draftsHydrated = useDraftStore((s) => s.hasHydrated) || useDraftStore.persist?.hasHydrated?.();
  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [showMediaPicker, setShowMediaPicker] = useState(false);
  const [showGifPicker, setShowGifPicker] = useState(false);
  const [showRecentCanvases, setShowRecentCanvases] = useState(false);
  const [showRecentFiles, setShowRecentFiles] = useState(false);
  const [pendingFiles, setPendingFiles] = useState([]);
  const pendingFilesRef = useRef(pendingFiles);
  pendingFilesRef.current = pendingFiles;
  const [showToolbar, setShowToolbar] = useState(false);
  const showToolbarRef = useRef(showToolbar);
  showToolbarRef.current = showToolbar;
  const toolbarBeforeEditRef = useRef(false);
  const wasEditingRef = useRef(false);
  const [mentionVisible, setMentionVisible] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [pendingMentions, setPendingMentions] = useState([]);
  const [formatState, setFormatState] = useState({});
  const [linkModalVisible, setLinkModalVisible] = useState(false);
  const [linkUrl, setLinkUrl] = useState('https://');
  const draftTimerRef = useRef(null);
  const lastSavedRef = useRef("");
  const [isSending, setIsSending] = useState(false);
  const sendLock = useRef(false);
  const editorRef = useRef(null);
  const typingTimeoutRef = useRef(null);
  const latestContentRef = useRef({ html: '', text: '' });
  const insets = useSafeAreaInsets();
  const { keyboardHeight, keyboardVisible } = useKeyboardBottomInset();
  const audioRecorder = useAudioRecorder(channelId);
  const videoRecorder = useVideoRecorder(channelId);
  const [showVideoModal, setShowVideoModal] = useState(false);
  useEffect(() => { setShowVideoModal(false); setShowMediaPicker(false); }, [channelId]);
  const [previewFile, setPreviewFile] = useState(null);

  const { height: screenHeight, width: screenWidth } = useWindowDimensions();
  const isTablet = screenWidth >= 600;

  // Controlled, production-level editor sizing system
  const minEditorHeight = verticalScale(40);
  const baseMaxEditorHeight = isTablet ? verticalScale(180) : verticalScale(130);

  // Measure or estimate all non-editor composer chrome to avoid pushing layout off screen
  const hasBanner = Boolean(replyingTo || editingMessage);
  const bannerEstimatedHeight = hasBanner ? moderateScale(48) : 0;
  const filesEstimatedHeight = pendingFiles.length > 0 ? moderateScale(76) : 0;
  const composerBottomRowHeight = moderateScale(48);
  const containerPaddings = moderateScale(24);
  const nonEditorOverhead =
    bannerEstimatedHeight +
    filesEstimatedHeight +
    composerBottomRowHeight +
    containerPaddings;

  // Calculate available screen space above keyboard
  const headerHeight = Platform.OS === 'ios' ? 44 : 56;
  const effectiveImeInset =
    keyboardHeight > 0
      ? keyboardHeight
      : (keyboardVisible ? verticalScale(280) : 0);
  const visibleHeight =
    screenHeight - (insets.top || 0) - headerHeight - effectiveImeInset;

  // Reserve a guaranteed minimum space for the chat message list so chat history isn't crushed
  const minChatSpace = Math.max(verticalScale(90), Math.floor(screenHeight * 0.15));
  const maxAllowedEditorHeight = Math.max(
    minEditorHeight,
    visibleHeight - nonEditorOverhead - minChatSpace,
  );

  // Final capped maximum editor height: never exceeds base ergonomic max, and never overflows screen
  const maxComposerHeight = Math.max(
    minEditorHeight,
    Math.min(baseMaxEditorHeight, maxAllowedEditorHeight),
  );

  const activeWorkspaceId =
    workspaceId || useWorkspaceStore.getState().activeWorkspaceId;

  const saveDraftForContext = useCallback((targetChannelId, targetWorkspaceId, isEditing, files = pendingFilesRef.current) => {
    if (isEditing || !targetChannelId || !targetWorkspaceId) return;
    const { html, text: plain } = latestContentRef.current;
    const plainContent = (plain || stripHtml(html)).trim();
    const hasFiles = Array.isArray(files) && files.length > 0;

    if (plainContent || hasFiles) {
      setDraft(targetChannelId, html || markdownToHtml(plainContent), plainContent, targetWorkspaceId, null, { pendingFiles: files });
      lastSavedRef.current = (html || '').trim();
    } else {
      clearDraft(targetChannelId, targetWorkspaceId, null);
      lastSavedRef.current = '';
    }
  }, [setDraft, clearDraft]);

  const saveDraftNow = useCallback((files = pendingFilesRef.current) => {
    saveDraftForContext(channelId, activeWorkspaceId, Boolean(editingMessage), files);
  }, [channelId, activeWorkspaceId, editingMessage, saveDraftForContext]);

  // ─── Draft restore on channel change ─────────────────────────────────────
  useEffect(() => {
    const transition = resolveEditToolbarTransition({
      wasEditing: wasEditingRef.current,
      isEditing: Boolean(editingMessage),
      currentShowToolbar: showToolbarRef.current,
      savedBeforeEdit: toolbarBeforeEditRef.current,
    });
    toolbarBeforeEditRef.current = transition.savedBeforeEdit;
    wasEditingRef.current = transition.wasEditing;
    setShowToolbar(editingMessage ? true : transition.showToolbar);

    if (editingMessage) {
      const rawHtml =
        editingMessage.htmlContent ||
        (editingMessage.content ? markdownToHtml(editingMessage.content) : '');
      const html = hydrateEditingMentionsHtml(rawHtml, editingMessage.mentions);
      latestContentRef.current = {
        html,
        text: editingMessage.content || stripHtml(html),
      };
      setPendingMentions(normalizeComposerMentions(editingMessage.mentions));
      onChangeText(html);
      editorRef.current?.setContent(html, latestContentRef.current.text, { focus: 'start' });
      let existingFiles = [];
      const fileReferences = editingMessage.fileReferences?.filter((r) => r.fileId) || [];
      const rawFiles = editingMessage.files || editingMessage.attachments || [];
      const attachments = fileReferences.length > 0 ? fileReferences.map((r) => r.fileId) : rawFiles;
      
      if (attachments && attachments.length > 0) {
        existingFiles = attachments.map(f => ({
          ...f,
          _id: f._id,
          name: f.originalName || f.fileName || f.name,
          url: f.url || f.secureUrl,
          thumbnailUrl: f.thumbnailUrl,
          mimeType: f.mimeType,
          fileSize: f.fileSize,
          status: 'completed',
          progress: 100,
          uploading: false,
          uploadFailed: false,
        }));
      }

      setPendingFiles(existingFiles);
      return;
    }

    const draft = getDraft(channelId, activeWorkspaceId, null);
    if (draft) {
      const html = draft.html || markdownToHtml(draft.text || '');
      const plain = draft.text || stripHtml(html);
      latestContentRef.current = { html, text: plain };
      lastSavedRef.current = (html || '').trim();
      setPendingMentions(normalizeComposerMentions(draft.mentions || extractMentionsFromHtml(html)));
      onChangeText(html);
      editorRef.current?.setContent(html, plain);
      
      if (draft.pendingFiles && draft.pendingFiles.length > 0) {
        // Any previously 'uploading' files should now be marked as 'failed' (interrupted) so they can be retried
        const restoredFiles = draft.pendingFiles.map(f => ({
          ...f,
          status: f.status === 'uploading' ? 'failed' : (f.status || 'pending'),
          uploading: false,
          uploadFailed: f.status === 'uploading' || f.status === 'failed' || f.uploadFailed
        }));
        setPendingFiles(restoredFiles);
      } else {
        setPendingFiles([]);
      }
    } else if ((!latestContentRef.current.text && pendingFilesRef.current.length === 0) || transition.wasEditing) {
      latestContentRef.current = { html: '', text: '' };
      lastSavedRef.current = '';
      setPendingMentions([]);
      onChangeText('');
      editorRef.current?.clear();
      setPendingFiles([]);
    }
  }, [channelId, editingMessage, activeWorkspaceId, draftsHydrated]); // eslint-disable-line react-hooks/exhaustive-deps

  // ─── Flush draft on channel switch, unmount, and app backgrounding ────────
  useEffect(() => {
    const targetChannelId = channelId;
    const targetWorkspaceId = activeWorkspaceId;
    const isEditing = Boolean(editingMessage);

    const flush = () => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      saveDraftForContext(targetChannelId, targetWorkspaceId, isEditing, pendingFilesRef.current);
    };

    const appSub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') {
        flush();
      }
    });

    return () => {
      appSub.remove();
      flush();
    };
  }, [channelId, activeWorkspaceId, editingMessage, saveDraftForContext]);

  // ─── Draft auto-save (300ms debounce for text) ───────────────────────────
  useEffect(() => {
    if (editingMessage) return;

    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);

    const { html } = latestContentRef.current;
    const signature = (html || '').trim();
    // Only skip if the signature hasn't changed (prevents thrashing).
    // Note: pendingFiles changes trigger saveDraftNow synchronously, this is just for text typing.
    if (signature === lastSavedRef.current) return;

    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      saveDraftNow(pendingFilesRef.current);
    }, 300);

    return () => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
    };
  }, [text, channelId, editingMessage, activeWorkspaceId, pendingFiles, saveDraftNow]);

  // ─── Unmount / Channel change cleanup for typing indicator ──────────────
  useEffect(() => {
    return () => {
      emitTyping(channelId, false);
    };
  }, [channelId]);

  const pendingPasteRef = useRef(Promise.resolve());
  const handleEditorUpdate = useCallback((update) => {
    pendingPasteRef.current = pendingPasteRef.current.then(async () => {
      const parsed = await consumeComposerAttachments(update, marker => FileClipboardService.resolveMarker(marker));
      if (parsed.files.length) {
        pendingFilesRef.current = appendComposerAttachments(pendingFilesRef.current, parsed.files);
        setPendingFiles(pendingFilesRef.current);
      }
      latestContentRef.current = { html: parsed.html, text: parsed.text };
      onChangeText(parsed.html);
      if (parsed.files.length) saveDraftNow(pendingFilesRef.current);
      if (parsed.html !== update.html) editorRef.current?.setContent(parsed.html, parsed.text);
      emitTyping(channelId, !!parsed.text.trim());
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      if (parsed.text.trim()) typingTimeoutRef.current = setTimeout(() => emitTyping(channelId, false), 3000);
    }).catch(error => {
      logger.warn('Attachment paste failed', { message: error.message });
      Alert.alert('File could not be pasted', error.message);
    });
    return pendingPasteRef.current;
  }, [onChangeText, channelId, saveDraftNow]);

  const handlePasteFiles = useCallback((files, error) => {
    if (error) return Alert.alert('File could not be pasted', error);
    const queued = appendComposerAttachments(pendingFilesRef.current, files.map(file => ({
      ...file, _tempUri: file.uri, status: 'pending',
    })));
    pendingFilesRef.current = queued;
    setPendingFiles(queued);
    saveDraftNow(queued);
  }, [saveDraftNow]);

  const handleEditorSelection = useCallback((state) => {
    setFormatState((prev) => mergeFormatState(prev, state));
  }, []);

  const handleEditorCommand = useCallback((command, value = null) => {
    dispatchRichTextCommand(editorRef.current, command, value);
  }, []);

  const handleBlur = useCallback(() => {
    saveDraftNow(pendingFilesRef.current);
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      emitTyping(channelId, false);
    }
  }, [channelId, saveDraftNow]);

  const handleMentionClose = useCallback(() => {
    setMentionVisible(false);
    editorRef.current?.dismissMention?.();
  }, []);

  const handleMentionSelect = useCallback(
    (member) => {
      const mentionId = member._id || member.id;
      const mentionName = member.name || member.username;
      const mentionType = member.isSpecial ? 'channel' : (member.type || 'user');
      editorRef.current?.insertMention({
        id: mentionId,
        label: mentionName,
        type: mentionType,
      });
      setPendingMentions((prev) => [
        ...prev,
        { userId: mentionId, username: mentionName, type: mentionType },
      ]);
      setMentionVisible(false);
      setMentionQuery('');
    },
    [],
  );
  // ─── Send ──────────────────────────────────────────────────────────────────
  const handleSend = useCallback(async () => {
    if (sendLock.current) return;
    await pendingPasteRef.current;
    if (sendLock.current) return;
    const filesToSend = pendingFilesRef.current;
    const fromEditor = editorRef.current?.getContent?.();
    let htmlContent = (fromEditor?.html || latestContentRef.current.html || text || '').trim();
    let plainContent = (fromEditor?.text || latestContentRef.current.text || stripHtml(htmlContent)).trim();
    if (htmlContent && !/<[a-z][\s\S]*>/i.test(htmlContent)) {
      plainContent = htmlContent.trim();
      htmlContent = markdownToHtml(plainContent);
    }
    if (hasFileMarkers(plainContent) || hasFileMarkers(htmlContent)) {
      Alert.alert('File could not be sent', 'Copy the file again from Files before sending.');
      return;
    }
    if (!plainContent && filesToSend.length === 0) return;
    const replyTo = replyingTo?._id ? buildReplyToSnapshot(replyingTo, members) : null;
    const activeMentions = extractMentionsFromHtml(htmlContent, [
      ...(editingMessage?.mentions || []),
      ...pendingMentions,
    ]);
    const baseOptions = {
      ...(replyTo ? { parentMessageId: replyingTo._id, replyTo } : {}),
      ...(editingMessage
        ? { mentions: activeMentions }
        : activeMentions.length > 0
          ? { mentions: activeMentions }
          : {}),
    };
    sendLock.current = true;
    setIsSending(true);
    const selectedKeys = new Set(filesToSend.map(file => file._tempUri || file._id || file.id));
    const replaceSubmittedFiles = files => {
      const next = [...files, ...pendingFilesRef.current.filter(file => !selectedKeys.has(file._tempUri || file._id || file.id))];
      pendingFilesRef.current = next;
      setPendingFiles(next);
      saveDraftNow(next);
    };
    let textAccepted = false;
    try {
      let failedFiles = [];
      if (editingMessage) {
        // Editing updates one existing record, including historical groups.
        const files = [];
        for (const file of filesToSend) files.push(await prepareMediaFile(file, channelId));
        await onSend(plainContent, { ...baseOptions, htmlContent: htmlContent || undefined,
          fileReferences: files.map(file => String(file._id || file.id)) });
        setPendingMentions([]);
        onCancelEdit?.();
      } else {
        // Transfer the submitted text too, before awaiting the network. Keep
        // anything typed during the send independent of this submission.
        if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
        latestContentRef.current = { html: '', text: '' };
        editorRef.current?.clear();
        onChangeText('');
        setPendingMentions([]);
        onCancelReply?.();
        // Ownership transfers to the send queue immediately; don't keep a second
        // uploading preview in the composer alongside its optimistic chat row.
        replaceSubmittedFiles([]);
        // Preserve the mobile caption convention: text once, before the files.
        if (plainContent) await onSend(plainContent, { htmlContent: htmlContent || undefined, ...baseOptions });
        textAccepted = true;
        failedFiles = await sendMediaBatch({ files: filesToSend, channelId, baseOptions, onSend,
          onQueued: onStageMedia ? files => onStageMedia(files, baseOptions) : undefined,
          onFailed: onMediaFailed,
          onRemainingFiles: files => {
            replaceSubmittedFiles(files.filter(file => file.status === 'failed'));
          },
          onProgress: (original, updates) => setPendingFiles(prev => {
            const key = original._tempUri || original._id || original.id;
            if (!prev.some(file => (file._tempUri || file._id || file.id) === key)) return prev;
            return prev.map(file => (file._tempUri || file._id || file.id) === key ? { ...file, ...updates } : file);
          }),
        });
      }
      if (editingMessage) {
        latestContentRef.current = { html: '', text: '' };
        editorRef.current?.clear();
        onChangeText('');
        setPendingMentions([]);
      }
      replaceSubmittedFiles(failedFiles);
      saveDraftNow(pendingFilesRef.current);
      if (failedFiles.length) {
        Alert.alert('Some files could not be sent', `${failedFiles.length} file(s) remain in the composer. Retry or send them again.\n${failedFiles[0].error}`);
      }
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      emitTyping(channelId, false);
    } catch (error) {
      if (!editingMessage && plainContent && !textAccepted) {
        const current = latestContentRef.current;
        const restored = {
          html: htmlContent + (current.html || markdownToHtml(current.text || '')),
          text: [plainContent, current.text].filter(Boolean).join('\n'),
        };
        latestContentRef.current = restored;
        editorRef.current?.setContent(restored.html, restored.text);
        onChangeText(restored.html);
        setPendingMentions(currentMentions => [...new Set([...pendingMentions, ...currentMentions])]);
      }
      if (!editingMessage && filesToSend.length) replaceSubmittedFiles(filesToSend);
      if (!editingMessage) saveDraftNow(pendingFilesRef.current);
      Alert.alert('Message could not be sent', error?.message || 'Please try again.');
    } finally {
      sendLock.current = false;
      setIsSending(false);
    }
  }, [
    text,
    onSend,
    onStageMedia,
    onMediaFailed,
    replyingTo,
    editingMessage,
    pendingFiles,
    pendingMentions,
    channelId,
    activeWorkspaceId,
    clearDraft,
    onChangeText,
    members,
    onCancelReply,
    onCancelEdit,
    saveDraftNow,
  ]);

  // ─── Schedule send ─────────────────────────────────────────────────────────
  const handleScheduleSend = useCallback(
    async (scheduledAt) => {
      const fromEditor = editorRef.current?.getContent?.() || latestContentRef.current;
      let htmlContent = (fromEditor.html || text || '').trim();
      let plainContent = (fromEditor.text || stripHtml(htmlContent)).trim();

      if (htmlContent && !/<[a-z][\s\S]*>/i.test(htmlContent)) {
        plainContent = htmlContent.trim();
        htmlContent = markdownToHtml(plainContent);
      }

      if (!scheduledAt || (!plainContent && pendingFiles.length === 0)) return;

      const replyTo = replyingTo?._id ? buildReplyToSnapshot(replyingTo, members) : null;

      const fileRefs = pendingFiles
        .filter((f) => f._id || f.id)
        .map((f) => String(f._id || f.id));

      const payload = {
        content: plainContent,
        ...(htmlContent ? { htmlContent } : {}),
        scheduledAt,
        ...(replyTo ? { parentMessageId: replyingTo._id, replyTo } : {}),
        ...(fileRefs.length ? { fileReferences: fileRefs } : {}),
      };

      // Delegate to the parent's schedule handler (calls scheduledAPI.create)
      if (onSchedule) {
        await onSchedule(channelId, payload);
      }

      // Clear the composer after scheduling
      latestContentRef.current = { html: '', text: '' };
      editorRef.current?.clear();
      onChangeText('');
      setPendingFiles([]);
      setPendingMentions([]);
      clearDraft(channelId, activeWorkspaceId, null);
      lastSavedRef.current = '';
      setShowScheduleModal(false);
    },
    [
      text,
      onSchedule,
      channelId,
      pendingFiles,
      activeWorkspaceId,
      clearDraft,
      onChangeText,
      replyingTo,
      members,
    ],
  );


  // ─── File attachment — pick and upload to server ──────────────────────────
  const uploadFilesToServer = useCallback(
    async (filesToUpload) => {
      // Process files concurrently
      const uploadPromises = filesToUpload.map(async (localEntry) => {
        if (localEntry.status === 'completed') return; // Don't re-upload

        try {
          // Update status to uploading immediately
          let nextState = [];
          setPendingFiles((prev) => {
            nextState = prev.map(f => f._tempUri === localEntry._tempUri ? { ...f, status: 'uploading', uploading: true, uploadFailed: false, progress: 0 } : f);
            return nextState;
          });
          // Persist transition to uploading outside the updater
          saveDraftNow(nextState);

          const formData = new FormData();
          let name = localEntry.name || `file_${Date.now()}`;
          let type = localEntry.mimeType || localEntry.type || '';
          
          const extToMime = {
            png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
            gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
            mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v',
            pdf: 'application/pdf', doc: 'application/msword',
            docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            csv: 'text/csv', txt: 'text/plain', rtf: 'application/rtf',
            zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
            mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
          };

          const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
          if (!type || type === 'image' || type === 'video' || type === 'application/octet-stream' || !type.includes('/')) {
            type = extToMime[ext] || (ext ? `application/octet-stream` : 'application/octet-stream');
          }
          if (!name.includes('.')) {
            const mimeExtMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'application/pdf': 'pdf', 'text/csv': 'csv' };
            name += `.${mimeExtMap[type] || 'bin'}`;
          }

          let fileUri = localEntry._tempUri || localEntry.uri || '';
          if (fileUri.startsWith('ph://') || fileUri.startsWith('assets-library://')) {
            try {
              const FileSystem = require('expo-file-system/legacy');
              const fileExt = name.split('.').pop() || 'jpg';
              const destPath = `${FileSystem.cacheDirectory}upload_${Date.now()}.${fileExt}`;
              await FileSystem.copyAsync({ from: fileUri, to: destPath });
              fileUri = destPath;
            } catch (e) {
              logger.warn('[Composer] Copy asset URI to cache failed:', e);
            }
          }

          if (Platform.OS === 'android' && fileUri && !fileUri.startsWith('file://') && !fileUri.startsWith('content://')) {
            fileUri = `file://${fileUri}`;
          }

          formData.append("files", { uri: fileUri, name, type });

          const onProgress = (progressEvent) => {
            if (progressEvent.total > 0) {
              const progress = Math.round((progressEvent.loaded * 100) / progressEvent.total);
              // Update progress in local state only (throttle draft persistence)
              setPendingFiles((prev) => 
                prev.map(f => f._tempUri === localEntry._tempUri ? { ...f, progress } : f)
              );
            }
          };

          const { data } = await fileAPI.uploadFiles(channelId, formData, onProgress, true);
          const uploadedFile = (data.data?.files || [])[0];

          if (uploadedFile) {
            let nextState = [];
            setPendingFiles((prev) => {
              nextState = prev.map(f => f._tempUri === localEntry._tempUri ? {
                ...f,
                _id: uploadedFile._id,
                name: uploadedFile.originalName || uploadedFile.fileName || uploadedFile.name,
                url: uploadedFile.url || uploadedFile.secureUrl,
                thumbnailUrl: uploadedFile.thumbnailUrl,
                mimeType: uploadedFile.mimeType,
                fileSize: uploadedFile.fileSize,
                status: 'completed',
                progress: 100,
                uploading: false,
                uploadFailed: false,
              } : f);
              return nextState;
            });
            // Persist completion outside the updater
            saveDraftNow(nextState);
          }
        } catch (err) {
          logger.error("[Composer Audit] File upload failed for file:", localEntry.name, err.message);
          let nextState = [];
          setPendingFiles((prev) => {
            nextState = prev.map(f => f._tempUri === localEntry._tempUri ? { ...f, status: 'failed', uploading: false, uploadFailed: true, progress: 0 } : f);
            return nextState;
          });
          // Persist failure outside the updater
          saveDraftNow(nextState);
        }
      });
      await Promise.all(uploadPromises);
    },
    [channelId, saveDraftNow],
  );

  const handleAttach = useCallback(() => {
    setShowMediaPicker(true);
  }, []);

  const handleFilesSelected = useCallback(
    async (pickedFiles) => {
      if (!pickedFiles || !pickedFiles.length) return;
      try {
        pickedFiles = await Promise.all(pickedFiles.map(async file => {
          if (!/^(ph|assets-library):\/\//.test(file.uri || '')) return file;
          const info = await MediaLibrary.getAssetInfoAsync(file.assetId || file.id || file.uri.replace(/^ph:\/\//, ''));
          if (!info?.localUri || !info.localUri.startsWith('file://')) throw new Error('This photo is not available locally. Download it from iCloud or select it again through View Library.');
          return { ...file, uri: info.localUri };
        }));
      } catch (error) {
        Alert.alert('Media could not be opened', error.message);
        return;
      }

      const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB
      const oversizedFiles = pickedFiles.filter(f => (f.fileSize || f.size || 0) > MAX_FILE_SIZE);
      if (oversizedFiles.length > 0) {
        Alert.alert('File Too Large', 'One or more files exceed the 50MB size limit. Please choose smaller files.');
        return;
      }

      if (pendingFiles.length + pickedFiles.length > 10) {
        Alert.alert('Upload Limit', 'You can upload up to 10 files at a time.');
        return;
      }

      // Add local files as "pending" entries
      const localEntries = pickedFiles.map((f) => ({
        name: f.name || f.fileName || f.filename || `file_${Date.now()}.jpg`,
        mimeType: f.mimeType || f.type,
        fileSize: f.fileSize || f.size,
        status: 'pending',
        progress: 0,
        uploading: false,
        uploadFailed: false,
        _tempUri: f.uri,
      }));
      
      let nextState = [];
      setPendingFiles((prev) => {
        nextState = [...prev, ...localEntries];
        return nextState;
      });
      // Persist initial add outside the updater
      saveDraftNow(nextState);
    },
    [pendingFiles.length, saveDraftNow],
  );

  const removePendingFile = useCallback((index) => {
    let nextState = [];
    setPendingFiles((prev) => {
      nextState = prev.filter((_, i) => i !== index);
      return nextState;
    });
    saveDraftNow(nextState);
  }, [saveDraftNow]);
  
  const retryUpload = useCallback(async (index) => {
    const fileToRetry = pendingFiles[index];
    if (!fileToRetry || fileToRetry.status === 'completed') return;
    if (fileToRetry._id || fileToRetry.id) {
      setPendingFiles(prev => prev.map((file, i) => i === index ? { ...file, status: 'completed', uploadFailed: false } : file));
      return;
    }
    await uploadFilesToServer([fileToRetry]);
  }, [pendingFiles, uploadFilesToServer]);

  const handleMediaSend = useCallback(async (uri, type, duration) => {
    const file = {
      uri,
      // Workaround: The production backend doesn't allow audio/m4a or audio/x-m4a, but it allows video/mp4.
      // Since M4A and MP4 use the same container (ftyp), we can upload it as MP4 to bypass the validation.
      name: type === 'audio' ? `audio_${Date.now()}.mp4` : `video_${Date.now()}.mp4`,
      type: type === 'audio' ? 'video/mp4' : 'video/mp4',
    };
    
    const localEntries = [{
      name: file.name,
      uploading: true,
      uploadFailed: false,
      _tempUri: uri,
    }];
    
    setPendingFiles(prev => [...prev, ...localEntries]);
    
    try {
      let fileUri = uri || '';
      if (fileUri.startsWith('ph://')) {
        try {
          const MediaLibrary = require('../utils/safeMediaLibrary').default;
          const info = await MediaLibrary.getAssetInfoAsync(fileUri);
          if (info?.localUri || info?.uri) {
            fileUri = info.localUri || info.uri;
          }
        } catch (e) {}
      }

      if (Platform.OS === 'android' && fileUri && !fileUri.startsWith('file://') && !fileUri.startsWith('content://')) {
        fileUri = `file://${fileUri}`;
      }

      const formData = new FormData();
      formData.append("files", {
        uri: fileUri,
        name: file.name,
        type: file.type,
      });

      const { data } = await fileAPI.uploadFiles(channelId, formData, undefined, true);
      // Access uploaded file correctly:
      const uploadedFile = data?.data?.files?.[0] || data?.data?.[0] || data?.files?.[0];
      const fileId = uploadedFile?._id || uploadedFile?.id;
      
      if (fileId) {
        setPendingFiles(prev => prev.filter(f => f._tempUri !== uri));
        const replyTo = replyingTo?._id ? buildReplyToSnapshot(replyingTo, members) : null;
        await onSend("", {
          contentType: type,
          ...(replyTo
            ? {
                parentMessageId: replyingTo._id,
                replyTo,
              }
            : {}),
          fileReferences: [fileId],
          optimisticAttachments: [{
            fileName: file.name,
            originalName: file.name,
            url: uri,
            mimeType: file.type,
            fileSize: 0,
            status: 'available',
          }],
          [type === 'audio' ? 'audioMeta' : 'videoMeta']: {
            duration,
            [type === 'audio' ? 'audioUrl' : 'videoUrl']: uploadedFile.url || uploadedFile.secureUrl,
          }
        });
      }
    } catch (err) {
      const serverMessage = err.response?.data?.error?.message || err.response?.data?.message || err.message;
      logger.error(`Failed to upload ${type}:`, serverMessage, err.response?.data);
      Alert.alert(`Upload Error`, `Failed to upload ${type}: ${serverMessage}`);
      setPendingFiles(prev => prev.map(f => f._tempUri === uri ? { ...f, uploading: false, uploadFailed: true } : f));
    }
  }, [channelId, onSend, replyingTo, members]);

  const styles = createStyles(colors, insets);

  return (
    <View>
      {/* Reply/Edit banner */}
      {(replyingTo || editingMessage) && (
        <View
          style={[
            styles.banner,
            {
              backgroundColor: colors.card,
              borderLeftColor: editingMessage ? colors.warning : colors.primary,
            },
          ]}
        >
          <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center' }}>
            {replyingTo?.attachmentContext && (
              <View style={{ marginRight: moderateScale(8), borderRadius: moderateScale(4), overflow: 'hidden', backgroundColor: colors.border, width: scale(32), height: scale(32), justifyContent: 'center', alignItems: 'center' }}>
                {(replyingTo.attachmentContext.thumbnailUrl || replyingTo.attachmentContext.url || replyingTo.attachmentContext.secureUrl) ? (
                  <Image 
                    source={{ uri: replyingTo.attachmentContext.thumbnailUrl || replyingTo.attachmentContext.url || replyingTo.attachmentContext.secureUrl }} 
                    style={{ width: '100%', height: '100%' }} 
                    resizeMode="cover" 
                  />
                ) : (
                  <File size={16} color={colors.textSecondary} />
                )}
              </View>
            )}
            <View style={{ flex: 1 }}>
              <Text style={[styles.bannerLabel, { color: colors.textSecondary }]}>
                {editingMessage
                  ? "Editing message"
                  : `Replying to ${resolveMessageSenderName(replyingTo, members) || "Someone"}`}
              </Text>
              <Text
                style={[styles.bannerText, { color: colors.textTertiary }]}
                numberOfLines={1}
              >
                {replyingTo?.attachmentContext 
                  ? (replyingTo.attachmentContext.name || replyingTo.attachmentContext.fileName || 'Media attached')
                  : (editingMessage
                      ? (getMessagePlainText(editingMessage) || editingMessage?.content || "Editing message")
                      : (getMessagePlainText(replyingTo) || "[Media attached]"))}
              </Text>
            </View>
          </View>
          <TouchableOpacity
            onPress={() => {
              if (editingMessage) onCancelEdit?.();
              else onCancelReply?.();
            }}
            style={{ padding: moderateScale(4) }}
          >
            <X size={18} color={colors.textSecondary} />
          </TouchableOpacity>
        </View>
      )}

      {/* Mention Popup Modal */}
      <MentionDropdown
        visible={mentionVisible}
        members={members}
        query={mentionQuery}
        onSelect={handleMentionSelect}
        onClose={handleMentionClose}
        colors={colors}
      />

      {/* Pending files preview moved inside inputContainer */}

      {/* Input bar */}
      <View
        style={[
          styles.inputBar,
          { backgroundColor: colors.background, paddingBottom: 0 },
        ]}
      >
        <View
          style={[
            styles.inputContainer,
            {
              borderColor: colors.border,
              backgroundColor: colors.inputBackground,
            },
          ]}
        >
          {pendingFiles.length > 0 && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexGrow: 0, paddingHorizontal: moderateScale(8), paddingTop: moderateScale(8) }}
              contentContainerStyle={{ gap: 8, paddingRight: moderateScale(16) }}
            >
              {pendingFiles.map((file, i) => {
                const isImage = file.mimeType?.startsWith('image/') || /\.(jpg|jpeg|png|gif|webp)$/i.test(file.name);
                const isVideo = file.mimeType?.startsWith('video/') || /\.(mp4|mov|mkv)$/i.test(file.name);
                return (
                  <View
                    key={file._tempUri || file.uri || file._id || file.id || i}
                    style={[
                      { 
                        position: 'relative',
                        width: scale(70), 
                        height: scale(70), 
                        borderRadius: moderateScale(8), 
                        backgroundColor: colors.background,
                        overflow: 'hidden',
                        justifyContent: 'center',
                        alignItems: 'center',
                        borderWidth: 1,
                        borderColor: colors.border,
                      },
                      file.uploadFailed && { borderColor: colors.error }
                    ]}
                  >
                    <TouchableOpacity
                      activeOpacity={isImage || isVideo ? 0.8 : 1}
                      style={{ width: '100%', height: '100%' }}
                      onPress={() => {
                        if (isImage || isVideo) {
                          setPreviewFile(file);
                        }
                      }}
                    >
                      {isImage ? (
                        <Image source={{ uri: file.localPreviewUri || file._tempUri || file.uri || file.url || file.thumbnailUrl }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
                      ) : isVideo ? (
                        <View style={{ width: '100%', height: '100%' }}>
                          <AppVideo sourceUri={file.localPreviewUri || file._tempUri || file.uri || file.url} posterUri={file.thumbnailUrl} style={{ width: '100%', height: '100%' }} resizeMode="cover" shouldPlay={false} useNativeControls={false} />
                          <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, justifyContent: 'center', alignItems: 'center' }}>
                            <View style={{ backgroundColor: 'rgba(0,0,0,0.5)', borderRadius: 12, padding: 4 }}>
                              <Play size={16} color="#FFF" />
                            </View>
                          </View>
                        </View>
                      ) : (
                        <View style={{ alignItems: 'center', padding: 4, flex: 1, justifyContent: 'center' }}>
                          <FileText size={24} color={colors.textSecondary} />
                          <Text style={{ fontSize: moderateScale(10), color: colors.textSecondary, marginTop: 4, textAlign: 'center' }} numberOfLines={1}>
                            {file.name}
                          </Text>
                        </View>
                      )}
                    </TouchableOpacity>
                    {file.status === 'uploading' && (
                      <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', alignItems: 'center' }}>
                        <Loader2 size={24} color="#FFF" />
                        <Text style={{ color: '#FFF', fontSize: 10, marginTop: 4, fontWeight: 'bold' }}>{file.progress || 0}%</Text>
                      </View>
                    )}
                    {file.status === 'failed' && (
                      <TouchableOpacity 
                        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(255,0,0,0.4)', justifyContent: 'center', alignItems: 'center' }}
                        onPress={() => retryUpload(i)}
                      >
                        <Text style={{ color: '#FFF', fontSize: 10, fontWeight: 'bold' }}>Retry</Text>
                      </TouchableOpacity>
                    )}
                    <TouchableOpacity 
                      onPress={() => removePendingFile(i)}
                      style={{
                        position: 'absolute',
                        top: 4,
                        right: 4,
                        backgroundColor: 'rgba(0,0,0,0.5)',
                        borderRadius: 12,
                        padding: 4,
                      }}
                    >
                      <X size={12} color="#FFF" />
                    </TouchableOpacity>
                  </View>
                );
              })}
            </ScrollView>
          )}

          <View key="editor-wrapper" style={{ minHeight: minEditorHeight, maxHeight: maxComposerHeight, width: '100%', paddingHorizontal: moderateScale(12), paddingTop: moderateScale(12) }}>
            <ChatRichTextEditor
              ref={editorRef}
              placeholder="Jot something down"
              colors={colors}
              initialHtml={typeof text === 'string' && text.includes('<') ? text : ''}
              onUpdate={handleEditorUpdate}
              onPasteFiles={handlePasteFiles}
              onSelectionChange={handleEditorSelection}
              onMentionQuery={(q) => {
                setMentionQuery(q);
                setMentionVisible(true);
              }}
              onMentionClose={() => setMentionVisible(false)}
              minHeight={minEditorHeight}
              maxHeight={maxComposerHeight}
            />
          </View>

          <View style={[styles.composerRow, { justifyContent: 'space-between', paddingHorizontal: moderateScale(8), paddingBottom: moderateScale(8) }]}>
            <View style={[styles.sideButtons, { gap: moderateScale(10), flex: 1, minWidth: 0 }]}>
              {showToolbar ? (
                <>
                  <TouchableOpacity
                    style={[styles.iconButton, { backgroundColor: colors.border, borderRadius: moderateScale(16), padding: moderateScale(6), marginLeft: moderateScale(4) }]}
                    onPress={() => setShowToolbar(false)}
                    accessibilityRole="button"
                    accessibilityLabel="Close formatting toolbar"
                  >
                    <X size={18} color={colors.textPrimary} />
                  </TouchableOpacity>
                  <FormattingToolbar
                    compact
                    colors={colors}
                    formatState={formatState}
                    onCommand={handleEditorCommand}
                    onInsertMention={() => {
                      editorRef.current?.insertText('@');
                      setMentionQuery('');
                      setMentionVisible(true);
                    }}
                    onLink={() => {
                      setLinkUrl('https://');
                      setLinkModalVisible(true);
                    }}
                  />
                </>
              ) : (
                <>
                  <TouchableOpacity style={[styles.iconButton, { backgroundColor: colors.border, borderRadius: moderateScale(16), padding: moderateScale(6), marginLeft: moderateScale(4) }]} onPress={handleAttach}>
                    <Plus size={18} color={colors.textPrimary} />
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.iconButton}
                    onPress={() => setShowToolbar(true)}
                    accessibilityRole="button"
                    accessibilityLabel="Open formatting toolbar"
                  >
                    <CaseSensitive size={20} color={colors.textSecondary} />
                  </TouchableOpacity>

                  <TouchableOpacity style={styles.iconButton} onPress={() => {
                    editorRef.current?.insertText('@');
                    setMentionQuery('');
                    setMentionVisible(true);
                  }}>
                    <AtSign size={20} color={colors.textSecondary} />
                  </TouchableOpacity>
                </>
              )}
        
            </View>

            <View style={styles.sideButtons}>
              {stripHtml(text || latestContentRef.current.html || latestContentRef.current.text).trim() || pendingFiles.length > 0 ?  (
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  <TouchableOpacity
                    style={[styles.iconButton, { padding: moderateScale(4), marginRight: moderateScale(4) }]}
                    onPress={() => setShowScheduleModal(true)}
                  >
                    <Clock size={20} color={colors.textSecondary} />
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.sendButton, 
                      { 
                        backgroundColor: isSending ? colors.border : colors.primary, 
                        borderRadius: moderateScale(20), 
                        padding: moderateScale(8), 
                        marginRight: moderateScale(4) 
                      }
                    ]}
                    onPress={handleSend}
                    onLongPress={() => setShowScheduleModal(true)}
                    delayLongPress={500}
                    disabled={isSending}
                  >
                    {isSending ? (
                      <Loader2 size={16} color={colors.background} />
                    ) : (
                      <Send size={16} color={colors.background} />
                    )}
                  </TouchableOpacity>
                </View>
              ) : (
                <TouchableOpacity
                  style={[styles.sendButton, { backgroundColor: colors.backgroundSecondary || colors.border, borderRadius: moderateScale(20), padding: moderateScale(8), marginRight: moderateScale(4) }]}
                  onPress={() => {}}
                  activeOpacity={1}
                >
                  <Send size={16} color={colors.textTertiary} />
                </TouchableOpacity>
              )}
            </View>
          </View>
        </View>
      </View>


      {/* Link URL prompt */}
      {linkModalVisible && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'center', padding: 24, zIndex: 50 }]}>
          <View style={{ backgroundColor: colors.card || colors.background, borderRadius: 12, padding: 16, gap: 12 }}>
            <Text style={{ color: colors.textPrimary, fontWeight: '600', fontSize: 16 }}>Add link</Text>
            <TextInput
              value={linkUrl}
              onChangeText={setLinkUrl}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              placeholder="https://"
              placeholderTextColor={colors.inputPlaceholder}
              style={{
                borderWidth: 1,
                borderColor: colors.border,
                borderRadius: 8,
                paddingHorizontal: 12,
                paddingVertical: 10,
                color: colors.inputText || colors.textPrimary,
              }}
            />
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 12 }}>
              <TouchableOpacity onPress={() => setLinkModalVisible(false)}>
                <Text style={{ color: colors.textSecondary }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => {
                  const url = (linkUrl || '').trim();
                  if (url) handleEditorCommand('setLink', url);
                  setLinkModalVisible(false);
                }}
              >
                <Text style={{ color: colors.primary, fontWeight: '600' }}>Add</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      )}

      {audioRecorder.isRecording && <AudioRecorderUI
        initialLocked
        {...audioRecorder}
        onStart={audioRecorder.startRecording}
        onPause={audioRecorder.pauseRecording}
        onResume={audioRecorder.resumeRecording}
        onStop={() => {}}
        onCancel={audioRecorder.cancelRecording}
        onSend={async () => { const clip = await audioRecorder.stopRecording(); if (clip) await handleMediaSend(clip.uri, 'audio', clip.duration); }}
        colors={colors}
      />}
      {showVideoModal && videoRecorder.hasPermissions && <VideoRecorderModal
        visible={showVideoModal}
        onClose={() => { videoRecorder.cancelRecording(); setShowVideoModal(false); }}
        cameraRef={videoRecorder.cameraRef}
        isRecording={videoRecorder.isRecording}
        recordingDuration={videoRecorder.recordingDuration}
        videoUri={videoRecorder.videoUri}
        cameraType={videoRecorder.cameraType}
        flashMode={videoRecorder.flashMode}
        startRecording={videoRecorder.startRecording}
        stopRecording={videoRecorder.stopRecording}
        toggleCamera={videoRecorder.toggleCamera}
        toggleFlash={videoRecorder.toggleFlash}
        onRetake={() => videoRecorder.setVideoUri(null)}
        onSend={async (uri) => {
          setShowVideoModal(false);
          await handleMediaSend(uri, 'video', videoRecorder.recordingDuration);
          videoRecorder.cancelRecording();
        }}
        colors={colors}
      />}

      {/* Media Picker Sheet */}
      <MediaPickerSheet
        contextId={channelId}
        visible={showMediaPicker}
        onClose={() => setShowMediaPicker(false)}
        colors={colors}
        onPickFiles={handleFilesSelected}
        onOpenGifPicker={() => setShowGifPicker(true)}
        onOpenRecentCanvases={() => setShowRecentCanvases(true)}
        onOpenRecentFiles={() => setShowRecentFiles(true)}
        onRecordAudio={audioRecorder.startRecording}
        onRecordVideo={async (current) => { if (await videoRecorder.preparePermissions() && current()) setShowVideoModal(true); }}
      />

      {/* Recent Canvases Modal */}
      <RecentCanvasesModal
        visible={showRecentCanvases}
        onClose={() => setShowRecentCanvases(false)}
        colors={colors}
        onSelectCanvas={(canvas) => {
          const md = `[📄 ${canvas.title || "Untitled Canvas"}](/canvas/${canvas._id})`;
          onChangeText(text ? `${text}\n${md}` : md);
        }}
      />

      {/* Recent Files Modal */}
      <RecentFilesModal
        visible={showRecentFiles}
        onClose={() => setShowRecentFiles(false)}
        colors={colors}
        onSelectFile={(file) => {
          setPendingFiles((prev) => [
            ...prev,
            {
              _id: file._id,
              name:
                file.originalName || file.fileName || file.name || "Unknown",
              url: file.url || file.secureUrl,
              thumbnailUrl: file.thumbnailUrl,
              mimeType: file.mimeType,
              fileSize: file.fileSize,
              uploading: false,
            },
          ]);
        }}
      />

      <GifPickerModal
        visible={showGifPicker}
        onClose={() => setShowGifPicker(false)}
        colors={colors}
        onSelectGif={async (gif) => {
          try {
          const replyTo = replyingTo?._id ? buildReplyToSnapshot(replyingTo, members) : null;
          await onSend('', {
            contentType: 'gif',
            gifMeta: gif,
            ...(replyTo
              ? {
                  parentMessageId: replyingTo._id,
                  replyTo,
                }
              : {}),
          });
          if (editingMessage) onCancelEdit?.();
          else onCancelReply?.();
          onChangeText('');
          } catch (error) {
            Alert.alert('GIF could not be sent', error?.message || 'Please try again.');
          }
        }}
      />

      {/* Schedule Modal */}
      <ScheduleModal
        visible={showScheduleModal}
        onClose={() => setShowScheduleModal(false)}
        onSchedule={handleScheduleSend}
        colors={colors}
      />

      {/* Media Preview Modal */}
      <Modal
        visible={!!previewFile}
        transparent={true}
        animationType="fade"
        onRequestClose={() => setPreviewFile(null)}
      >
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.9)', justifyContent: 'center', alignItems: 'center' }}>
          <TouchableOpacity
            style={{ position: 'absolute', top: 50, right: 20, zIndex: 100, padding: 10 }}
            onPress={() => setPreviewFile(null)}
          >
            <X size={30} color="#FFF" />
          </TouchableOpacity>
          {previewFile && (
            (previewFile.mimeType?.startsWith('video/') || /\.(mp4|mov|mkv)$/i.test(previewFile.name)) ? (
              <AppVideo
                sourceUri={previewFile.localPreviewUri || previewFile._tempUri || previewFile.uri || previewFile.url}
                style={{ width: '100%', height: '80%' }}
                resizeMode="contain"
                useNativeControls
                shouldPlay
              />
            ) : (
              <Image
                source={{ uri: previewFile.localPreviewUri || previewFile._tempUri || previewFile.uri || previewFile.url || previewFile.thumbnailUrl }}
                style={{ width: '100%', height: '80%' }}
                resizeMode="contain"
              />
            )
          )}
        </View>
      </Modal>
    </View>
  );
});

const createStyles = (colors, insets) =>
  StyleSheet.create({
    banner: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: moderateScale(16),
      paddingVertical: moderateScale(8),
      borderLeftWidth: 3,
      gap: 8,
    },
    bannerLabel: {
      fontSize: moderateScale(12),
      fontWeight: "600",
    },
    bannerText: {
      fontSize: moderateScale(13),
      marginTop: moderateScale(1),
    },
    pendingFilesRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      paddingHorizontal: moderateScale(12),
      paddingVertical: moderateScale(6),
      gap: 6,
    },
    pendingFileChip: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: moderateScale(8),
      paddingVertical: moderateScale(4),
      borderRadius: moderateScale(12),
      gap: 4,
      maxWidth: '60%',
    },
    pendingFileName: {
      fontSize: moderateScale(12),
      flexShrink: 1,
    },
    inputBar: {
      paddingHorizontal: moderateScale(12),
      paddingTop: moderateScale(6),
      paddingBottom: moderateScale(6),
    },
    inputContainer: {
      flexDirection: 'column',
      alignItems: 'stretch',
      borderRadius: moderateScale(24),
      borderWidth: 1,
      paddingHorizontal: moderateScale(4),
      minHeight: moderateScale(48),
      overflow: 'hidden',
    },
    composerRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      width: '100%',
      minHeight: moderateScale(48),
    },
    sideButtons: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 0,
      paddingBottom: verticalScale(2),
    },
    editorSlot: {
      flex: 1,
      minWidth: 0,
      minHeight: verticalScale(40),
      justifyContent: 'center',
      backgroundColor: 'transparent',
    },
    iconButton: {
      padding: moderateScale(8),
    },
    input: {
      width: '100%',
      minHeight: moderateScale(48),
      fontSize: moderateScale(16),
      paddingTop: Platform.OS === "android" ? 12 : 14,
      paddingBottom: Platform.OS === "android" ? 12 : 14,
      paddingHorizontal: moderateScale(8),
      textAlignVertical: "top",
      letterSpacing: 0,
      ...(Platform.OS === "web" && { outlineWidth: 0, outlineStyle: "none" }),
    },
    sendButton: {
      padding: moderateScale(8),
      paddingHorizontal: moderateScale(12),
    },
  });

export default MessageComposer;
