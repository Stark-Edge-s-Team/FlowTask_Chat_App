import React, { useEffect, useRef, useState, useMemo } from 'react';
import {
  ActivityIndicator,
  AppState,
  Image,
  Keyboard,
  Modal,
  View,
  Text,
  Pressable,
  ScrollView,
  Switch,
  TextInput,
  StyleSheet,
  useWindowDimensions,
  Share,
  findNodeHandle,
  Animated,
  Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import {
  ChevronDown,
  Mic,
  MicOff,
  Video as VideoIcon,
  VideoOff,
  SwitchCamera,
  Volume2,
  VolumeX,
  Hand,
  MoreHorizontal,
  PhoneOff,
  ScreenShare,
  ScreenShareOff,
  FileText,
  Smile,
  Share2,
  UserPlus,
  Maximize2,
  Minimize2,
  Copy,
  Check,
  RotateCcw,
  Headphones,
  Bluetooth,
  X,
  Users,
  Sparkles,
  Phone,
  Eye,
  Pencil,
} from 'lucide-react-native';

import {
  huddlePeople,
  getParticipantInitials,
  isHuddleHostParticipant,
  computeParticipantGridLayout,
} from '../utils/huddlePeople';
import { useHuddleStore } from '../../../stores/huddleStore';
import { useHuddleAudioStore } from '../../../stores/huddleAudioStore';
import { useHuddleUiStore } from '../../../stores/huddleUiStore';
import { useAuthStore } from '../../../stores/authStore';
import { useWorkspaceStore } from '../../../stores/workspaceStore';
import {
  toggleHuddleMute,
  toggleHuddleCamera,
  switchHuddleCamera,
  toggleHuddleScreen,
  updateHuddleFeature,
  retryHuddleAudio,
} from '../../../services/huddleAudioService';
import {
  getNativeVideoView,
  setHuddleAudioRoute,
  setHuddleSpeaker,
  getIOSScreenPicker,
  setIOSScreenPickerHandle,
} from '../services/nativeMedia.service';
import { openIncomingHuddle } from '../services/incomingCall.service';
import { getSharedNotesSession } from '../services/sharedNotes.service';
import { sendHuddleRequest } from '../../../services/huddleRequest';
import * as Clipboard from 'expo-clipboard';
import Toast from 'react-native-toast-message';
import ENV from '../../../config/environment';
import HuddleReactions from './HuddleReactions';
import { HuddleNotesLinksBar, HuddleNotesText } from './HuddleNotesText';
import ZoomableScreenShare from './ZoomableScreenShare';
import KeyboardAwareContainer from '../../../components/common/KeyboardAwareContainer';
import useKeyboardBottomInset from '../../../hooks/useKeyboardBottomInset';

const ringtone = require('../../../../assets/sounds/huddle_incoming.wav');

const AVATAR_COLORS = [
  '#4F46E5', '#7C3AED', '#DB2777', '#E11D48',
  '#D97706', '#059669', '#0891B2', '#2563EB',
];

function getAvatarBg(name) {
  if (!name) return AVATAR_COLORS[0];
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function hasLiveVideoTrack(stream) {
  return Boolean(
    stream &&
      (!stream.getVideoTracks ||
        stream.getVideoTracks().some(t => t.readyState !== 'ended'))
  );
}

function Video({ stream, self = false, mirror, zOrder = 1, objectFit = 'cover', style }) {
  const RTCView = getNativeVideoView();
  const shouldMirror = typeof mirror === 'boolean' ? mirror : self;
  return stream && RTCView ? (
    <RTCView
      key={`${stream.id || stream.toURL()}-${self ? 'self' : 'remote'}`}
      streamURL={stream.toURL()}
      objectFit={objectFit}
      mirror={shouldMirror}
      zOrder={zOrder}
      style={style || { width: '100%', height: '100%' }}
    />
  ) : null;
}

function BroadcastPicker() {
  const Picker = getIOSScreenPicker();
  return Picker ? (
    <Picker
      ref={node => setIOSScreenPickerHandle(node ? findNodeHandle(node) : null)}
      style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
    />
  ) : null;
}

export function SharedNotesModal({ session, state, visible, onClose }) {
  const [notes, setNotes] = useState({ value: state?.huddle?.notes || '', ready: false });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [previewNotes, setPreviewNotes] = useState(false);
  const [client, setClient] = useState(null);
  const savingRef = useRef(false);
  const caret = useRef({ start: 0, end: 0 });
  const focused = useRef(false);
  const [restoredSelection, setRestoredSelection] = useState(undefined);
  const insets = useSafeAreaInsets();
  const { keyboardVisible } = useKeyboardBottomInset();

  const handleClose = () => {
    Keyboard.dismiss();
    setPreviewNotes(false);
    onClose?.();
  };

  const handleSave = async () => {
    if (!client || !notes.ready || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      await client.save();
      Toast.show({ type: 'success', text1: 'Notes saved to chat' });
      handleClose();
    } catch (e) {
      setError(e?.message || 'Failed to save notes');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!visible) return;
    setError('');
    setSaving(false);
    savingRef.current = false;
    const current = getSharedNotesSession(session.id, {
      initialText: state?.huddle?.notes || '',
      request: async (action, payload) => {
        if (useHuddleStore.getState().session?.id !== session.id) {
          throw new Error('This Huddle has ended.');
        }
        const data = await sendHuddleRequest(action, { channelId: session.channelId, ...payload });
        if (useHuddleStore.getState().session?.id === session.id) {
          useHuddleStore.getState().ingest(session.channelId, data.state);
        }
        return data.state;
      },
    });
    setClient(current);
    current.getSelection = () => (focused.current ? caret.current : null);
    current.restoreSelection = selection => {
      caret.current = selection;
      setRestoredSelection(selection);
    };
    const release = current.subscribe(setNotes);
    current.start().catch(e => setError(e.message));
    return () => {
      release();
      current.stopTyping();
      current.getSelection = null;
      current.restoreSelection = null;
    };
  }, [session.id, visible]);

  useEffect(() => {
    client?.apply(state?.notesDocument);
  }, [client, state?.notesDocument]);

  const typing = (state?.participants || [])
    .filter(p => p.id !== session.id && Date.now() - p.notesTypingAt < 5000)
    .map(p => p.name);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent={Platform.OS === 'android'}
      navigationBarTranslucent={true}
      onRequestClose={handleClose}
    >
      <KeyboardAwareContainer
        bottomSafeContext={true}
        style={styles.notesKeyboardContainer}
      >
        <View style={styles.notesBackdrop}>
          <View
            style={[
              styles.notesContainer,
              {
                maxHeight: keyboardVisible ? '94%' : '80%',
                paddingBottom: keyboardVisible
                  ? Math.max(insets.bottom, 16)
                  : Math.max(insets.bottom, 20) + 10,
              },
            ]}
          >
            <View style={styles.notesHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <FileText size={20} color="#818CF8" />
                <Text style={styles.notesTitle}>Meeting Notes</Text>
              </View>
              <View style={styles.notesHeaderActions}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={previewNotes ? 'Edit notes' : 'Preview notes with clickable links'}
                  onPress={() => {
                    Keyboard.dismiss();
                    setPreviewNotes(!previewNotes);
                  }}
                  style={[styles.notesModeButton, previewNotes && styles.notesModeButtonActive]}
                >
                  {previewNotes ? <Pencil size={13} color="#FFFFFF" /> : <Eye size={13} color="#CBD5E1" />}
                  <Text style={styles.notesModeButtonText}>{previewNotes ? 'Edit' : 'Preview'}</Text>
                </Pressable>
                <Pressable onPress={handleClose} style={styles.iconCircleButtonSmall}>
                  <X size={18} color="#94A3B8" />
                </Pressable>
              </View>
            </View>
            <Text style={styles.notesSubtitle}>
              {typing.length ? `${typing.join(', ')} typing…` : 'Edits sync live for everyone in this call'}
            </Text>
            {previewNotes ? (
              <ScrollView
                accessibilityLabel="Meeting notes preview"
                style={[styles.notesPreviewBox, { minHeight: keyboardVisible ? 68 : 140 }]}
              >
                <HuddleNotesText
                  text={notes.value}
                  emptyText="No notes yet."
                  textStyle={styles.notesPreviewText}
                  linkStyle={styles.notesPreviewLink}
                />
              </ScrollView>
            ) : (
              <>
                <TextInput
                  accessibilityLabel="Meeting notes"
                  multiline
                  scrollEnabled
                  placeholder="Write meeting notes, action items, or decisions here..."
                  placeholderTextColor="#64748B"
                  editable={notes.ready}
                  value={notes.value}
                  selection={restoredSelection}
                  onSelectionChange={event => {
                    caret.current = event.nativeEvent.selection;
                  }}
                  onFocus={() => {
                    focused.current = true;
                  }}
                  onChangeText={text => {
                    setRestoredSelection(undefined);
                    client?.edit(text);
                  }}
                  onBlur={() => {
                    focused.current = false;
                    client?.stopTyping();
                  }}
                  maxLength={10000}
                  style={[styles.notesInput, { minHeight: keyboardVisible ? 68 : 140 }]}
                />
                <HuddleNotesLinksBar text={notes.value} />
              </>
            )}
            {Boolean(error || notes.error || notes.pending) && (
              <Text style={styles.notesStatus}>{error || notes.error || (notes.pending ? 'Syncing…' : '')}</Text>
            )}
            <View style={styles.notesActionsRow}>
              <Pressable
                disabled={!notes.ready || saving}
                accessibilityState={{ disabled: !notes.ready || saving, busy: saving }}
                onPress={() => {
                  handleSave();
                }}
                style={[styles.primaryButton, { flex: 1 }, (!notes.ready || saving) && { opacity: 0.5 }]}
              >
                <Text style={styles.primaryButtonText}>Save to channel chat</Text>
              </Pressable>
              <Pressable onPress={handleClose} style={[styles.secondaryButton, { paddingHorizontal: 20 }]}>
                <Text style={styles.secondaryButtonText}>Done</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardAwareContainer>
    </Modal>
  );
}

function MoreActionsSheet({
  visible,
  onClose,
  session,
  user,
  state,
  audio,
  busy,
  notesOpen,
  onToggleNotes,
  onToggleReactions,
  reactionsOpen,
  onAddPeople,
  onShareLink,
}) {
  const insets = useSafeAreaInsets();
  if (!visible) return null;

  const isHost = isHuddleHostParticipant({ userId: user?._id }, state?.huddle);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyError, setPolicyError] = useState('');
  const allowMultiple = Boolean(state?.huddle?.allowMultipleScreenSharing);
  const maxShares = allowMultiple ? 2 : 1;
  const activeOtherSharers = (state?.participants || []).filter(p => p.screenSharing && p.id !== session?.id).length;
  const shareBlocked = !audio.localScreenStream && activeOtherSharers >= maxShares;
  const shareBlockedDesc = maxShares === 1
    ? 'Another screen is currently being shared'
    : 'Maximum of 2 screens are currently being shared';

  const handleToggleMultiScreen = async (nextValue) => {
    if (!isHost || policyBusy) return;
    setPolicyBusy(true);
    setPolicyError('');
    try {
      await updateHuddleFeature('screen-sharing-policy', { allowMultipleScreenSharing: nextValue });
    } catch (error) {
      setPolicyError(error?.message || 'Could not update screen sharing setting');
    } finally {
      setPolicyBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.modalBackdrop} onPress={onClose}>
        <View style={[styles.sheetContainer, { paddingBottom: Math.max(insets.bottom, 20) + 12 }]}>
          <View style={styles.sheetHandle} />
          <Text style={styles.sheetHeading}>Huddle Options</Text>

          <View style={styles.sheetList}>
            {Boolean(audio.localCameraStream) && (
              <Pressable
                style={styles.sheetItem}
                disabled={busy || audio.cameraBusy}
                onPress={() => {
                  onClose();
                  switchHuddleCamera();
                }}
              >
                <View style={[styles.sheetIconWrap, styles.sheetIconWrapActive]}>
                  <SwitchCamera size={20} color="#A78BFA" />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.sheetItemTitle}>Switch camera</Text>
                  <Text style={styles.sheetItemDesc}>
                    {audio.cameraFacing === 'environment' ? 'Using rear camera · tap for front' : 'Using front camera · tap for rear'}
                  </Text>
                </View>
              </Pressable>
            )}

            {/* Screen Share */}
            <Pressable
              style={[styles.sheetItem, shareBlocked && { opacity: 0.65 }]}
              disabled={busy || audio.screenBusy}
              onPress={() => {
                if (shareBlocked) {
                  onClose();
                  useHuddleAudioStore.getState().update({ error: shareBlockedDesc });
                  return;
                }
                onClose();
                toggleHuddleScreen();
              }}
            >
              <View style={[styles.sheetIconWrap, audio.localScreenStream && styles.sheetIconWrapActive]}>
                {audio.localScreenStream ? (
                  <ScreenShareOff size={20} color="#F87171" />
                ) : (
                  <ScreenShare size={20} color="#38BDF8" />
                )}
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.sheetItemTitle}>
                  {audio.localScreenStream ? 'Stop screen sharing' : 'Share screen'}
                </Text>
                <Text style={styles.sheetItemDesc}>
                  {audio.localScreenStream
                    ? 'Currently sharing your screen'
                    : shareBlocked
                    ? shareBlockedDesc
                    : allowMultiple
                    ? 'Multiple screen sharing enabled (up to 2)'
                    : 'Present documents, apps, or slides'}
                </Text>
              </View>
            </Pressable>

            {/* Host-Only Multi-Screen Sharing Setting */}
            {isHost ? (
              <View style={styles.sheetItem} testID="host-multi-screen-setting">
                <View style={[styles.sheetIconWrap, allowMultiple && styles.sheetIconWrapActive]}>
                  <ScreenShare size={20} color={allowMultiple ? '#A78BFA' : '#CBD5E1'} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.sheetItemTitle}>Allow Multiple Screen Sharing</Text>
                  <Text style={styles.sheetItemDesc}>
                    Allow up to two participants to share their screens simultaneously.
                  </Text>
                  {policyError ? <Text style={styles.sheetPolicyError}>{policyError}</Text> : null}
                </View>
                <Switch
                  value={allowMultiple}
                  disabled={policyBusy}
                  onValueChange={handleToggleMultiScreen}
                  trackColor={{ false: '#334155', true: '#7C3AED' }}
                  thumbColor="#FFFFFF"
                />
              </View>
            ) : (
              <View style={styles.sheetPolicyStatusRow}>
                <Text style={styles.sheetPolicyStatusText}>
                  {allowMultiple
                    ? 'Multiple screen sharing is enabled by Host (up to 2)'
                    : 'Single screen sharing mode'}
                </Text>
              </View>
            )}

            {/* Notes */}
            <Pressable
              style={styles.sheetItem}
              onPress={() => {
                onClose();
                onToggleNotes();
              }}
            >
              <View style={[styles.sheetIconWrap, notesOpen && styles.sheetIconWrapActive]}>
                <FileText size={20} color={notesOpen ? '#818CF8' : '#CBD5E1'} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.sheetItemTitle}>Meeting notes</Text>
                <Text style={styles.sheetItemDesc}>Collaborative live notes for all participants</Text>
              </View>
            </Pressable>

            {/* Emoji Reactions Bar Toggle */}
            <Pressable
              style={styles.sheetItem}
              onPress={() => {
                onClose();
                onToggleReactions();
              }}
            >
              <View style={[styles.sheetIconWrap, reactionsOpen && styles.sheetIconWrapActive]}>
                <Smile size={20} color={reactionsOpen ? '#FBBF24' : '#CBD5E1'} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.sheetItemTitle}>Emoji reactions bar</Text>
                <Text style={styles.sheetItemDesc}>
                  {reactionsOpen ? 'Hide emoji quick bar' : 'Show floating emoji quick bar'}
                </Text>
              </View>
            </Pressable>

            {/* Add people */}
            <Pressable
              style={styles.sheetItem}
              onPress={() => {
                onClose();
                onAddPeople();
              }}
            >
              <View style={styles.sheetIconWrap}>
                <UserPlus size={20} color="#34D399" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.sheetItemTitle}>Add people</Text>
                <Text style={styles.sheetItemDesc}>Search and add teammates to this huddle</Text>
              </View>
            </Pressable>

            {/* Copy Meeting Link */}
            <Pressable
              style={styles.sheetItem}
              onPress={() => {
                onClose();
                onShareLink();
              }}
            >
              <View style={styles.sheetIconWrap}>
                <Share2 size={20} color="#60A5FA" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.sheetItemTitle}>Share meeting link</Text>
                <Text style={styles.sheetItemDesc}>Copy link or share to other apps</Text>
              </View>
            </Pressable>

            {/* Retry Audio if failed */}
            {audio.connection === 'failed' && (
              <Pressable
                style={styles.sheetItem}
                onPress={() => {
                  onClose();
                  retryHuddleAudio();
                }}
              >
                <View style={[styles.sheetIconWrap, { backgroundColor: 'rgba(239, 68, 68, 0.2)' }]}>
                  <RotateCcw size={20} color="#F87171" />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.sheetItemTitle, { color: '#F87171' }]}>Retry audio connection</Text>
                  <Text style={styles.sheetItemDesc}>Reconnect audio streams</Text>
                </View>
              </Pressable>
            )}

            {/* End for Everyone (Host Only) */}
            {isHost && (
              <Pressable
                style={styles.sheetItem}
                onPress={() => {
                  onClose();
                  useHuddleStore.getState().act('end', session.channelId);
                }}
              >
                <View style={[styles.sheetIconWrap, { backgroundColor: 'rgba(239, 68, 68, 0.2)' }]}>
                  <PhoneOff size={20} color="#EF4444" />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.sheetItemTitle, { color: '#EF4444' }]}>End Huddle for everyone</Text>
                  <Text style={styles.sheetItemDesc}>Disconnect all participants and close room</Text>
                </View>
              </Pressable>
            )}
          </View>
        </View>
      </Pressable>
    </Modal>
  );
}

export default function HuddleOverlay() {
  const user = useAuthStore(s => s.user);
  const panel = useHuddleUiStore(s => s.panel);
  const session = useHuddleStore(s => s.session);
  const busy = useHuddleStore(s => s.busy);
  const error = useHuddleStore(s => s.error);
  const state = useHuddleStore(s => s.byChannel[panel?.channelId || s.session?.channelId]);
  const audio = useHuddleAudioStore();
  const invitations = useHuddleUiStore(s => s.invitations);
  const activeWorkspaceId = useWorkspaceStore(s => s.activeWorkspaceId);
  const currentWorkspaceId = panel?.workspaceId || state?.huddle?.workspaceId || activeWorkspaceId;

  const [now, setNow] = useState(Date.now());
  const [appState, setAppState] = useState(AppState.currentState);
  const [notesOpen, setNotesOpen] = useState(false);
  const [joining, setJoining] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const speaker = Boolean(audio.speaker);
  const availableAudioRoutes = Array.isArray(audio.availableAudioRoutes) && audio.availableAudioRoutes.length
    ? audio.availableAudioRoutes
    : ['earpiece', 'speaker'];
  const audioRoute = audio.audioRoute || (speaker ? 'speaker' : 'earpiece');
  const audioRouteType = audio.audioRouteType || (audioRoute === 'headphone' ? 'wired' : audioRoute);
  const audioDeviceName = audio.audioDeviceName || null;
  const audioRouteLabel = audioRouteType === 'bluetooth'
    ? (audioDeviceName || 'Bluetooth Audio')
    : audioRouteType === 'wired' || audioRoute === 'headphone'
    ? (audioDeviceName || 'Headphones')
    : audioRoute === 'speaker'
    ? 'Speaker'
    : 'Earpiece';
  const [screenFullscreen, setScreenFullscreen] = useState(false);
  const [selectedShareId, setSelectedShareId] = useState(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [addPeopleOpen, setAddPeopleOpen] = useState(false);
  const [addPeopleQuery, setAddPeopleQuery] = useState('');
  const [addPeopleContacts, setAddPeopleContacts] = useState([]);
  const [addPeopleLoading, setAddPeopleLoading] = useState(false);
  const [addPeopleLoadError, setAddPeopleLoadError] = useState('');
  const [addPeopleReloadKey, setAddPeopleReloadKey] = useState(0);
  const [addPeopleBusy, setAddPeopleBusy] = useState(false);
  const [showReactionsBar, setShowReactionsBar] = useState(true);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [failedAvatars, setFailedAvatars] = useState({});

  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();

  const invitation = invitations.filter(i => i.expiresAt > now).at(-1);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    const subscription = AppState.addEventListener('change', setAppState);
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!invitation || !user) return;
    const timer = setTimeout(
      () => useHuddleUiStore.getState().dismissInvitation(invitation.id),
      Math.max(0, invitation.expiresAt - Date.now())
    );
    return () => clearTimeout(timer);
  }, [invitation?.id, user]);

  useEffect(() => {
    if (!invitation || appState !== 'active' || !user || session) return;
    let player, cancelled = false;
    setAudioModeAsync({ playsInSilentMode: true, interruptionMode: 'doNotMix' })
      .then(() => {
        if (cancelled) return;
        player = createAudioPlayer(ringtone);
        player.loop = true;
        player.volume = 0.7;
        player.play();
      })
      .catch(() => setInviteError('Call sound is unavailable. You can still join.'));
    return () => {
      cancelled = true;
      player?.pause();
      player?.remove();
    };
  }, [invitation?.id, appState, user, session?.id]);

  useEffect(() => {
    if (panel?.channelId) useHuddleStore.getState().load(panel.channelId);
  }, [panel?.channelId]);

  const joined = Boolean(session && session.channelId === panel?.channelId);
  const own = state?.participants?.find(p => p.id === session?.id);
  const people = useMemo(
    () => huddlePeople(state?.participants, session?.id),
    [state?.participants, session?.id]
  );
  const displayPeople = useMemo(() => {
    if (!joined) return people;
    const selfFallback = {
      id: session?.id || 'self',
      userId: user?._id ? String(user._id) : undefined,
      name: user?.name || 'You',
      avatar: user?.avatar || null,
      muted: audio.muted,
    };
    if (people.length === 0) return [selfFallback];
    if (session?.id && !people.some(p => p.id === session.id)) {
      return [selfFallback, ...people];
    }
    return people;
  }, [joined, people, session?.id, user?._id, user?.name, user?.avatar, audio.muted]);
  const headerParticipantCount = joined ? displayPeople.length : people.length;
  const stageWidth = stageSize.width > 0 ? stageSize.width : Math.max(width - 32, 280);
  const stageHeight = stageSize.height > 0 ? stageSize.height : Math.max(height - 240, 320);
  const gridLayout = useMemo(
    () => computeParticipantGridLayout(displayPeople.length, stageWidth, stageHeight),
    [displayPeople.length, stageWidth, stageHeight]
  );
  const activeScreenShares = useMemo(() => {
    const sharers = (state?.participants || []).filter(p => p.screenSharing);
    const remoteCount = sharers.filter(p => p.id !== session?.id).length;
    const list = [];
    for (const p of sharers) {
      const isLocal = p.id === session?.id;
      const candidate = isLocal
        ? audio.localScreenStream
        : (audio.remoteScreenStreams?.[p.id] || (remoteCount === 1 ? audio.remoteScreenStream : null));
      if (hasLiveVideoTrack(candidate)) {
        list.push({
          id: p.screenShare?.id || `share-${p.id}`,
          participantSessionId: p.id,
          presenterName: isLocal ? 'Your Screen' : (p.name || 'Shared Screen'),
          isLocal,
          stream: candidate,
        });
      }
    }
    if (!list.some(s => s.isLocal) && hasLiveVideoTrack(audio.localScreenStream)) {
      list.unshift({
        id: `local-${session?.id || 'self'}`,
        participantSessionId: session?.id || 'self',
        presenterName: 'Your Screen',
        isLocal: true,
        stream: audio.localScreenStream,
      });
    } else if (list.length === 0 && hasLiveVideoTrack(audio.remoteScreenStream)) {
      list.push({
        id: 'remote-fallback',
        participantSessionId: 'remote',
        presenterName: 'Shared Screen',
        isLocal: false,
        stream: audio.remoteScreenStream,
      });
    }
    return list;
  }, [state?.participants, session?.id, audio.localScreenStream, audio.remoteScreenStreams, audio.remoteScreenStream]);

  useEffect(() => {
    if (selectedShareId && !activeScreenShares.some(s => s.id === selectedShareId)) {
      setSelectedShareId(null);
    }
  }, [activeScreenShares, selectedShareId]);

  const selectedShare = activeScreenShares.find(s => s.id === selectedShareId) || activeScreenShares[0] || null;
  const screen = selectedShare?.stream || null;
  const allowMultipleShares = Boolean(state?.huddle?.allowMultipleScreenSharing);

  useEffect(() => {
    if (!screen) setScreenFullscreen(false);
  }, [screen]);

  const open = () => useHuddleUiStore.getState().openPanel({ channelId: session.channelId, label: 'Huddle' });
  const action = (name, data) => updateHuddleFeature(name, data).catch(e => setInviteError(e.message));

  const handleShareLink = async () => {
    const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
    const channelId = session?.channelId || panel?.channelId;
    const url = `${ENV.CLIENT_URL}/workspace/${workspaceId}/channel/${channelId}?huddle=1`;
    try {
      await Clipboard.setStringAsync(url);
      Toast.show({ type: 'success', text1: 'Huddle link copied to clipboard' });
    } catch (e) {}
    Share.share({ message: url }).catch(e => setInviteError(e.message));
  };

  const closeAddPeople = () => {
    setAddPeopleOpen(false);
    setAddPeopleQuery('');
    setAddPeopleLoadError('');
  };

  const handleAddPerson = (contact) => {
    const targetId = contact?.chatUserId || contact?._id;
    const channelId = session?.channelId || panel?.channelId;
    if (!targetId || !channelId || addPeopleBusy) return;
    setAddPeopleBusy(true);
    sendHuddleRequest('invite', { channelId, targetUserIds: [targetId] })
      .then(data => {
        const msg = data.invitation?.error || (data.invitation?.sent ? `Invited ${contact.name || 'teammate'}` : `${contact.name || 'Teammate'} could not be notified`);
        Toast.show({ type: 'info', text1: msg });
        closeAddPeople();
      })
      .catch(e => setInviteError(e.message))
      .finally(() => setAddPeopleBusy(false));
  };

  useEffect(() => {
    setAddPeopleContacts([]);
    setAddPeopleQuery('');
    setAddPeopleLoadError('');
  }, [currentWorkspaceId]);

  useEffect(() => {
    if (!addPeopleOpen) return;
    if (!currentWorkspaceId) {
      setAddPeopleContacts([]);
      setAddPeopleLoading(false);
      setAddPeopleLoadError('No active workspace selected');
      return;
    }
    let active = true;
    setAddPeopleLoading(true);
    setAddPeopleLoadError('');
    const { workspaceAPI } = require('../../../services/api');
    workspaceAPI.getMembers(
      currentWorkspaceId,
      { limit: 1000 },
      { headers: { 'X-Workspace-Id': currentWorkspaceId } }
    )
      .then(res => {
        if (!active) return;
        const fetchedData = res.data?.data ?? res.data;
        const rawMembers = Array.isArray(fetchedData)
          ? fetchedData
          : Array.isArray(fetchedData?.members)
          ? fetchedData.members
          : [];
        const selfId = user?._id ? String(user._id) : null;
        const normalized = rawMembers
          .map(m => {
            if (!m || m.isActive === false) return null;
            const profile = m.userId && typeof m.userId === 'object' ? m.userId : m;
            if (!profile || profile.isActive === false) return null;
            const memberId = profile._id || m.userId || m._id;
            if (!memberId) return null;
            const idStr = String(memberId);
            if (selfId && idStr === selfId) return null;
            return {
              _id: idStr,
              chatUserId: idStr,
              name: profile.name || m.name || profile.email || 'Member',
              email: profile.email || m.email || '',
              avatar: profile.avatar || m.avatar || null,
              onlineStatus: profile.onlineStatus || m.onlineStatus || 'offline',
              role: m.role || 'member',
            };
          })
          .filter(Boolean)
          .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        setAddPeopleContacts(normalized);
      })
      .catch(err => {
        if (!active) return;
        setAddPeopleContacts([]);
        setAddPeopleLoadError(err?.userMessage || err?.message || 'Unable to load workspace members');
      })
      .finally(() => {
        if (active) setAddPeopleLoading(false);
      });
    return () => { active = false; };
  }, [addPeopleOpen, currentWorkspaceId, addPeopleReloadKey, user?._id]);

  if (!user) return null;

  // Minimized Floating Pill when user navigates away inside the app
  const renderFloatingPill = () => {
    if (!session || panel) return null;
    return (
      <Pressable
        onPress={open}
        style={[styles.floatingPill, { bottom: Math.max(insets.bottom, 20) + 70 }]}
      >
        <View style={styles.floatingPulseDot} />
        <Headphones size={17} color="#A78BFA" />
        <Text style={styles.floatingPillText} numberOfLines={1}>
          {panel?.label || 'Huddle'} · {headerParticipantCount} in call
        </Text>
      </Pressable>
    );
  };

  // Participant Card Renderer
  const renderParticipant = (p, cardStyle, avatarSize = 84) => {
    const isSelf = p.id === session?.id;
    const isHost = isHuddleHostParticipant(p, state?.huddle);
    const rawCamera = isSelf
      ? audio.localCameraStream
      : p.cameraOn !== false
      ? audio.remoteCameraStreams[p.id]
      : null;
    const camera = hasLiveVideoTrack(rawCamera) ? rawCamera : null;
    const isSpeaking = Boolean(audio.speakingSessions?.[p.id]);
    const isMuted = isSelf ? audio.muted : p.muted;
    const initials = getParticipantInitials(p.name);
    const avatarColor = getAvatarBg(p.name);
    const mirrorVideo = isSelf ? audio.cameraFacing !== 'environment' : false;
    const rawAvatar =
      p.avatar ||
      p.avatarUrl ||
      p.profileImage ||
      p.profilePicture ||
      p.image ||
      (isSelf ? user?.avatar || user?.avatarUrl || user?.profileImage || user?.profilePicture : null);
    const avatarUri =
      typeof rawAvatar === 'string' && rawAvatar.trim() && !failedAvatars[rawAvatar]
        ? rawAvatar.trim()
        : null;

    return (
      <View
        key={p.id}
        testID={`huddle-participant-tile-${p.id}`}
        style={[
          styles.participantCard,
          cardStyle,
          camera && { alignItems: 'stretch' },
          Platform.OS === 'android' && camera && { backgroundColor: 'transparent', overflow: 'visible' },
          isSpeaking && styles.participantCardSpeaking,
        ]}
      >
        {/* Background / Video Feed / Avatar */}
        {camera ? (
          <View style={styles.videoFill} collapsable={false}>
            <Video
              stream={camera}
              self={isSelf}
              mirror={mirrorVideo}
              zOrder={1}
              objectFit="cover"
              style={{ flex: 1, width: '100%', height: '100%' }}
            />
          </View>
        ) : (
          <View style={styles.avatarCenterWrap}>
            {avatarUri ? (
              <Image
                testID={`huddle-participant-avatar-${p.id}`}
                source={{ uri: avatarUri }}
                onError={() =>
                  setFailedAvatars(prev => (prev[avatarUri] ? prev : { ...prev, [avatarUri]: true }))
                }
                style={[
                  styles.avatarImage,
                  {
                    width: avatarSize,
                    height: avatarSize,
                    borderRadius: avatarSize / 2,
                  },
                  isSpeaking && styles.avatarPulseGlow,
                ]}
              />
            ) : (
              <View
                style={[
                  styles.largeAvatarCircle,
                  {
                    backgroundColor: avatarColor,
                    width: avatarSize,
                    height: avatarSize,
                    borderRadius: avatarSize / 2,
                  },
                  isSpeaking && styles.avatarPulseGlow,
                ]}
              >
                <Text style={[styles.avatarInitials, { fontSize: Math.max(20, Math.round(avatarSize * 0.36)) }]}>
                  {initials}
                </Text>
              </View>
            )}
          </View>
        )}

        {/* Floating Top Indicators */}
        <View style={styles.cardTopRow}>
          {p.handRaised ? (
            <View style={styles.handBadge}>
              <Text style={{ fontSize: 13 }}>✋</Text>
              <Text style={styles.handBadgeText}>Raised</Text>
            </View>
          ) : <View />}

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            {isSelf && Boolean(camera) && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Switch camera"
                disabled={audio.cameraBusy}
                onPress={switchHuddleCamera}
                style={styles.cardSwitchCameraBtn}
              >
                <SwitchCamera size={16} color="#FFFFFF" />
              </Pressable>
            )}
            {p.reaction && now - p.reaction.at < 4000 && (
              <View style={styles.reactionBubble}>
                <Text style={{ fontSize: 28 }}>{p.reaction.emoji}</Text>
              </View>
            )}
          </View>
        </View>

        {/* Bottom User Info Pill */}
        <View style={styles.cardBottomBar}>
          <View style={styles.namePill}>
            <Text style={styles.participantName} numberOfLines={1}>
              {p.name || 'Participant'}
              {isSelf ? ' (you)' : ''}
            </Text>
            {isHost && (
              <View style={styles.hostBadge} testID={`huddle-host-badge-${p.id}`}>
                <Text style={styles.hostBadgeText}>Host</Text>
              </View>
            )}
            {isMuted ? (
              <View style={styles.mutedBadge}>
                <MicOff size={13} color="#F87171" />
              </View>
            ) : isSpeaking ? (
              <View style={styles.speakingBadge}>
                <Mic size={13} color="#34D399" />
              </View>
            ) : null}
          </View>
        </View>
      </View>
    );
  };

  return (
    <>
      {renderFloatingPill()}

      {/* Main Full-Screen Huddle Modal */}
      <Modal
        visible={Boolean(panel) && !invitation}
        animationType="slide"
        presentationStyle="fullScreen"
        onRequestClose={() => {
          if (addPeopleOpen) {
            closeAddPeople();
          } else if (screenFullscreen) {
            setScreenFullscreen(false);
          } else {
            useHuddleUiStore.getState().closePanel();
          }
        }}
      >
        <GestureHandlerRootView style={{ flex: 1 }}>
        <View
          style={[
            styles.container,
            { paddingTop: Math.max(insets.top, 14), paddingBottom: Math.max(insets.bottom, 16) },
          ]}
        >
          <BroadcastPicker />

          {/* Fullscreen Shared Screen View */}
          {screenFullscreen && screen ? (
            <View style={styles.fullscreenScreenContainer}>
              <View style={[styles.fullscreenTopBar, { paddingTop: Math.max(insets.top, 12) }]}>
                <View style={styles.screenShareBadgeInline}>
                  <Text style={styles.screenShareBadgeText}>
                    {selectedShare?.presenterName || (audio.localScreenStream ? 'Your Screen' : 'Shared Screen')}
                  </Text>
                </View>
                {activeScreenShares.length >= 2 && (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.screenSwitcherRow}>
                    {activeScreenShares.map(item => (
                      <Pressable
                        key={item.id}
                        onPress={() => setSelectedShareId(item.id)}
                        style={[styles.screenSwitcherPill, item.id === selectedShare?.id && styles.screenSwitcherPillActive]}
                      >
                        <Text style={[styles.screenSwitcherPillText, item.id === selectedShare?.id && styles.screenSwitcherPillTextActive]} numberOfLines={1}>
                          {item.presenterName}
                        </Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                )}
                <Pressable
                  onPress={() => setScreenFullscreen(false)}
                  style={styles.floatingExitFullscreenInline}
                >
                  <Minimize2 size={18} color="#FFFFFF" />
                  <Text style={styles.floatingExitText}>Exit Fullscreen</Text>
                </Pressable>
              </View>
              <ZoomableScreenShare
                streamKey={`fullscreen-${screen.id || screen.toURL?.() || 'screen'}`}
                toolbarStyle={{ paddingBottom: Math.max(insets.bottom, 10) }}
                testIDPrefix="fullscreen-screen-zoom"
              >
                <Video stream={screen} zOrder={1} objectFit="contain" style={{ flex: 1 }} />
              </ZoomableScreenShare>
            </View>
          ) : (
            <>
              {/* Header Navigation Bar */}
              <View style={styles.headerBar}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Minimize call"
                  onPress={() => useHuddleUiStore.getState().closePanel()}
                  style={styles.headerIconButton}
                >
                  <ChevronDown size={24} color="#CBD5E1" />
                </Pressable>

                <View style={styles.headerCenter}>
                  <View style={styles.headerTitleRow}>
                    <Headphones size={17} color="#818CF8" />
                    <Text style={styles.headerTitle} numberOfLines={1}>
                      {panel?.label || 'Huddle'}
                    </Text>
                  </View>
                  <View style={styles.headerStatusRow}>
                    <View
                      style={[
                        styles.statusDot,
                        audio.connection === 'connected'
                          ? styles.statusDotConnected
                          : audio.connection === 'connecting'
                          ? styles.statusDotConnecting
                          : styles.statusDotFailed,
                      ]}
                    />
                    <Text style={styles.headerSubtitle}>
                      {headerParticipantCount} {headerParticipantCount === 1 ? 'person' : 'people'} · {audio.connection}
                    </Text>
                  </View>
                </View>

                <View style={styles.headerRightActions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Add people"
                    onPress={() => setAddPeopleOpen(true)}
                    style={styles.headerIconButton}
                  >
                    <UserPlus size={19} color="#CBD5E1" />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Share meeting link"
                    onPress={handleShareLink}
                    style={styles.headerIconButton}
                  >
                    <Share2 size={19} color="#CBD5E1" />
                  </Pressable>
                </View>
              </View>

              {/* Error Banner */}
              {Boolean(error || audio.error || inviteError) && (
                <View style={styles.alertBanner}>
                  <Text style={styles.alertText}>{error || audio.error || inviteError}</Text>
                </View>
              )}

              {/* Not Joined Yet / Prejoin Lobby */}
              {!joined ? (
                <View style={styles.prejoinContainer}>
                  <View style={styles.prejoinCard}>
                    <View style={styles.prejoinIconWrap}>
                      <Headphones size={44} color="#818CF8" />
                    </View>
                    <Text style={styles.prejoinHeading}>Ready to join?</Text>
                    <Text style={styles.prejoinSubtext}>
                      {people.length > 0
                        ? `${people.length} teammate${people.length > 1 ? 's' : ''} currently in this huddle`
                        : 'No one is here yet. Start the conversation!'}
                    </Text>

                    {/* Prejoin Mic Toggle Option */}
                    <Pressable
                      style={[
                        styles.prejoinTogglePill,
                        audio.joinWithoutMicrophone && styles.prejoinTogglePillActive,
                      ]}
                      onPress={() => audio.update({ joinWithoutMicrophone: !audio.joinWithoutMicrophone })}
                    >
                      {audio.joinWithoutMicrophone ? (
                        <MicOff size={18} color="#F87171" />
                      ) : (
                        <Mic size={18} color="#34D399" />
                      )}
                      <Text style={styles.prejoinToggleText}>
                        {audio.joinWithoutMicrophone ? 'Joining muted' : 'Microphone enabled'}
                      </Text>
                      {audio.joinWithoutMicrophone && <Check size={16} color="#F87171" />}
                    </Pressable>

                    <Pressable
                      disabled={busy}
                      onPress={() =>
                        useHuddleStore.getState().act(state?.huddle ? 'join' : 'start', panel?.channelId)
                      }
                      style={[styles.prejoinJoinButton, busy && { opacity: 0.6 }]}
                    >
                      <Text style={styles.prejoinJoinButtonText}>
                        {busy ? 'Connecting…' : state?.huddle ? 'Join Huddle' : 'Start Huddle'}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <>
                  {/* Participant Stage */}
                  <View
                    style={styles.stageArea}
                    onLayout={e => {
                      const { width: w, height: h } = e.nativeEvent.layout;
                      if (w > 0 && h > 0) {
                        setStageSize(prev => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
                      }
                    }}
                  >
                    {/* Active Shared Screen Hero */}
                    {screen ? (
                      <View style={styles.screenShareStage}>
                        {activeScreenShares.length >= 2 && (
                          <View style={styles.screenSwitcherContainer}>
                            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.screenSwitcherRow}>
                              {activeScreenShares.map(item => (
                                <Pressable
                                  key={item.id}
                                  onPress={() => setSelectedShareId(item.id)}
                                  style={[styles.screenSwitcherPill, item.id === selectedShare?.id && styles.screenSwitcherPillActive]}
                                >
                                  <Text style={[styles.screenSwitcherPillText, item.id === selectedShare?.id && styles.screenSwitcherPillTextActive]} numberOfLines={1}>
                                    {item.presenterName}
                                  </Text>
                                </Pressable>
                              ))}
                            </ScrollView>
                            {!allowMultipleShares && (
                              <Text style={styles.screenPolicyLimitNote}>
                                Multi-sharing disabled · New shares paused until active count drops to 1 or 0
                              </Text>
                            )}
                          </View>
                        )}
                        <View
                          style={[
                            styles.screenShareCard,
                            {
                              borderColor: selectedShare?.isLocal ? '#10B981' : '#3B82F6',
                            },
                          ]}
                        >
                          <ZoomableScreenShare
                            streamKey={`stage-${selectedShare?.id || screen.id || screen.toURL?.() || 'screen'}`}
                            testIDPrefix="stage-screen-zoom"
                          >
                            <Video stream={screen} zOrder={1} objectFit="contain" />
                          </ZoomableScreenShare>
                          <View style={styles.screenShareBadge}>
                            <Text style={styles.screenShareBadgeText}>
                              {selectedShare?.presenterName || (audio.localScreenStream ? 'Your Screen' : 'Shared Screen')}
                            </Text>
                          </View>
                          <Pressable
                            onPress={() => setScreenFullscreen(true)}
                            style={styles.screenShareFullscreenBtn}
                          >
                            <Maximize2 size={16} color="#FFFFFF" />
                          </Pressable>
                        </View>

                        {/* Thumbnails of all participants under screen share */}
                        <ScrollView
                          horizontal
                          showsHorizontalScrollIndicator={false}
                          contentContainerStyle={styles.screenThumbnailsRow}
                          style={{ flexGrow: 0, marginTop: 10 }}
                        >
                          {displayPeople.map(p =>
                            renderParticipant(p, { width: 110, height: 110, borderRadius: 14 }, 46)
                          )}
                        </ScrollView>
                      </View>
                    ) : (
                      /* Regular Audio / Video Grid (always includes all connected participants including local user & host) */
                      <View style={styles.gridContainer}>
                        {displayPeople.length <= 1 ? (
                          <View style={styles.soloWrap}>
                            {renderParticipant(
                              displayPeople[0],
                              [styles.soloCard, { maxHeight: gridLayout.tileHeight }],
                              gridLayout.avatarSize
                            )}
                            <View style={styles.soloTipPill}>
                              <Users size={15} color="#94A3B8" />
                              <Text style={styles.soloTipText}>
                                Waiting for teammates to join…
                              </Text>
                              <Pressable onPress={() => setAddPeopleOpen(true)} style={styles.soloInviteBtn}>
                                <Text style={styles.soloInviteBtnText}>Add people</Text>
                              </Pressable>
                            </View>
                          </View>
                        ) : (
                          <ScrollView
                            style={styles.gridScroll}
                            removeClippedSubviews={false}
                            scrollEnabled={gridLayout.scrollable}
                            contentContainerStyle={[
                              styles.multiGridWrap,
                              { gap: gridLayout.gap },
                              !gridLayout.scrollable && styles.multiGridWrapCentered,
                            ]}
                            showsVerticalScrollIndicator={gridLayout.scrollable}
                          >
                            {displayPeople.map(p =>
                              renderParticipant(
                                p,
                                {
                                  width: gridLayout.tileWidth,
                                  height: gridLayout.tileHeight,
                                  borderRadius: displayPeople.length <= 2 ? 20 : 18,
                                },
                                gridLayout.avatarSize
                              )
                            )}
                          </ScrollView>
                        )}
                      </View>
                    )}
                  </View>

                  {/* Floating Reactions Bar (Quick Tap Row) */}
                  {showReactionsBar && (
                    <View style={styles.floatingReactionsBar}>
                      {['👍', '❤️', '😂', '🎉', '👏', '🙌'].map(emoji => (
                        <Pressable
                          key={emoji}
                          onPress={() => action('reaction', { emoji })}
                          style={styles.emojiQuickBtn}
                        >
                          <Text style={styles.emojiQuickText}>{emoji}</Text>
                        </Pressable>
                      ))}
                    </View>
                  )}

                  {/* Bottom Dock Call Controls */}
                  <View style={styles.bottomDock}>
                    {/* Mic Toggle */}
                    <View style={styles.dockItem}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={audio.muted ? 'Unmute microphone' : 'Mute microphone'}
                        disabled={audio.micBusy || busy}
                        onPress={toggleHuddleMute}
                        style={[
                          styles.dockCircleBtn,
                          audio.muted ? styles.dockBtnMuted : styles.dockBtnUnmuted,
                        ]}
                      >
                        {audio.muted ? (
                          <MicOff size={22} color="#F87171" />
                        ) : (
                          <Mic size={22} color="#34D399" />
                        )}
                      </Pressable>
                      <Text style={styles.dockLabel}>{audio.muted ? 'Unmute' : 'Mute'}</Text>
                    </View>

                    {/* Camera Toggle */}
                    <View style={styles.dockItem}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={audio.localCameraStream ? 'Turn off camera' : 'Turn on camera'}
                        disabled={audio.cameraBusy || busy}
                        onPress={toggleHuddleCamera}
                        style={[
                          styles.dockCircleBtn,
                          audio.localCameraStream ? styles.dockBtnActivePurple : styles.dockBtnDark,
                        ]}
                      >
                        {audio.localCameraStream ? (
                          <VideoIcon size={22} color="#818CF8" />
                        ) : (
                          <VideoOff size={22} color="#94A3B8" />
                        )}
                      </Pressable>
                      <Text style={styles.dockLabel}>Video</Text>
                    </View>

                    {/* Audio Output Toggle (Earpiece / Speaker / Headphones / Bluetooth) */}
                    <View style={styles.dockItem}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Audio output: ${audioRouteLabel}`}
                        onPress={() => {
                          const idx = availableAudioRoutes.indexOf(audioRoute);
                          const nextRoute = availableAudioRoutes[(idx + 1) % availableAudioRoutes.length];
                          audio.update({
                            audioRoute: nextRoute,
                            audioRouteType: nextRoute === 'headphone'
                              ? (audioRouteType === 'bluetooth' ? 'bluetooth' : 'wired')
                              : nextRoute,
                            speaker: nextRoute === 'speaker',
                          });
                          setHuddleAudioRoute(nextRoute);
                        }}
                        style={[
                          styles.dockCircleBtn,
                          audioRoute === 'headphone'
                            ? styles.dockBtnActiveGreen
                            : audioRoute === 'speaker'
                            ? styles.dockBtnActiveBlue
                            : styles.dockBtnDark,
                        ]}
                      >
                        {audioRouteType === 'bluetooth' ? (
                          <Bluetooth size={22} color="#10B981" />
                        ) : audioRoute === 'headphone' ? (
                          <Headphones size={22} color="#10B981" />
                        ) : audioRoute === 'speaker' ? (
                          <Volume2 size={22} color="#38BDF8" />
                        ) : (
                          <Phone size={20} color="#94A3B8" />
                        )}
                      </Pressable>
                      <Text style={styles.dockLabel} numberOfLines={1} ellipsizeMode="tail">
                        {audioRouteLabel}
                      </Text>
                    </View>

                    {/* Hand Raise */}
                    <View style={styles.dockItem}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={own?.handRaised ? 'Lower hand' : 'Raise hand'}
                        onPress={() => action('hand', { raised: !own?.handRaised })}
                        style={[
                          styles.dockCircleBtn,
                          own?.handRaised ? styles.dockBtnActiveAmber : styles.dockBtnDark,
                        ]}
                      >
                        <Hand size={22} color={own?.handRaised ? '#FBBF24' : '#94A3B8'} />
                      </Pressable>
                      <Text style={styles.dockLabel}>Hand</Text>
                    </View>

                    {/* More Menu */}
                    <View style={styles.dockItem}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="More options"
                        onPress={() => setMoreMenuOpen(true)}
                        style={[styles.dockCircleBtn, styles.dockBtnDark]}
                      >
                        <MoreHorizontal size={22} color="#CBD5E1" />
                      </Pressable>
                      <Text style={styles.dockLabel}>More</Text>
                    </View>

                    {/* Leave Huddle */}
                    <View style={styles.dockItem}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Leave Huddle"
                        onPress={() => useHuddleStore.getState().act('leave', session.channelId)}
                        style={[styles.dockCircleBtn, styles.dockBtnEndCall]}
                      >
                        <PhoneOff size={22} color="#FFFFFF" />
                      </Pressable>
                      <Text style={[styles.dockLabel, { color: '#F87171' }]}>Leave</Text>
                    </View>
                  </View>
                </>
              )}

              {/* Animated Floating Emoji Reactions Layer */}
              {joined && <HuddleReactions participants={state?.participants || []} />}

              {/* More Actions Modal Sheet */}
              <MoreActionsSheet
                visible={moreMenuOpen}
                onClose={() => setMoreMenuOpen(false)}
                session={session}
                user={user}
                state={state}
                audio={audio}
                busy={busy}
                notesOpen={notesOpen}
                onToggleNotes={() => setNotesOpen(!notesOpen)}
                onToggleReactions={() => setShowReactionsBar(!showReactionsBar)}
                reactionsOpen={showReactionsBar}
                onAddPeople={() => setAddPeopleOpen(true)}
                onShareLink={handleShareLink}
              />

              {/* Add People In-Modal Sheet (avoids iOS nested Modal hit-testing/dismissal bugs) */}
              {addPeopleOpen && (
                <View style={styles.addPeopleOverlay} pointerEvents="box-none">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Close add people"
                    style={styles.sheetBackdrop}
                    onPress={closeAddPeople}
                  />
                  <View style={[styles.sheetContainer, { paddingBottom: Math.max(insets.bottom, 20) + 12 }]}>
                    <View style={styles.sheetHandle} />
                    <View style={styles.sheetHeader}>
                      <Text style={styles.sheetTitle}>Add people to huddle</Text>
                      <Pressable
                        testID="add-people-close-btn"
                        accessibilityRole="button"
                        accessibilityLabel="Close"
                        hitSlop={12}
                        onPress={closeAddPeople}
                        style={styles.sheetCloseBtn}
                      >
                        <X size={20} color="#CBD5E1" />
                      </Pressable>
                    </View>
                    <TextInput
                      value={addPeopleQuery}
                      onChangeText={setAddPeopleQuery}
                      placeholder="Search workspace members…"
                      placeholderTextColor="#6B7280"
                      style={{
                        backgroundColor: '#1F2937',
                        color: '#F9FAFB',
                        borderRadius: 10,
                        paddingHorizontal: 12,
                        paddingVertical: 10,
                        marginBottom: 10,
                        fontSize: 14,
                      }}
                    />
                    <ScrollView style={{ maxHeight: 300 }} keyboardShouldPersistTaps="handled">
                      {addPeopleLoading ? (
                        <View style={{ paddingVertical: 24, alignItems: 'center' }}>
                          <ActivityIndicator size="small" color="#818CF8" />
                          <Text style={{ color: '#9CA3AF', marginTop: 8, fontSize: 13 }}>
                            Loading workspace members…
                          </Text>
                        </View>
                      ) : addPeopleLoadError ? (
                        <View style={{ paddingVertical: 20, alignItems: 'center', gap: 10 }}>
                          <Text style={{ color: '#FCA5A5', textAlign: 'center', fontSize: 13 }}>
                            {addPeopleLoadError}
                          </Text>
                          <Pressable
                            onPress={() => setAddPeopleReloadKey(k => k + 1)}
                            style={styles.soloInviteBtn}
                          >
                            <Text style={styles.soloInviteBtnText}>Retry</Text>
                          </Pressable>
                        </View>
                      ) : (() => {
                        const activeIds = new Set(
                          (state?.participants || [])
                            .filter(p => p.connection === 'connected')
                            .map(p => String(p.userId))
                        );
                        const query = addPeopleQuery.trim().toLowerCase();
                        const filteredContacts = addPeopleContacts.filter(c => {
                          const id = c?.chatUserId || c?._id;
                          if (!id || activeIds.has(String(id))) return false;
                          if (!query) return true;
                          return (
                            (c.name || '').toLowerCase().includes(query) ||
                            (c.email || '').toLowerCase().includes(query)
                          );
                        });
                        if (filteredContacts.length === 0) {
                          return (
                            <Text style={{ color: '#9CA3AF', textAlign: 'center', paddingVertical: 20, fontSize: 13 }}>
                              {query ? 'No matching workspace members found' : 'No available workspace members to invite'}
                            </Text>
                          );
                        }
                        return filteredContacts.slice(0, 30).map(c => {
                          const id = c.chatUserId || c._id;
                          const statusColor =
                            c.onlineStatus === 'online'
                              ? '#10B981'
                              : c.onlineStatus === 'away'
                              ? '#F59E0B'
                              : '#64748B';
                          const statusLabel =
                            c.onlineStatus === 'online'
                              ? 'Available'
                              : c.onlineStatus === 'away'
                              ? 'Away'
                              : 'Offline';
                          const avatarUri =
                            typeof c.avatar === 'string' && c.avatar.trim() && !failedAvatars[c.avatar]
                              ? c.avatar.trim()
                              : null;
                          return (
                            <Pressable
                              key={String(id)}
                              disabled={addPeopleBusy}
                              onPress={() => handleAddPerson(c)}
                              style={styles.sheetItem}
                            >
                              <View style={{ position: 'relative' }}>
                                {avatarUri ? (
                                  <Image
                                    source={{ uri: avatarUri }}
                                    onError={() =>
                                      setFailedAvatars(prev => (prev[avatarUri] ? prev : { ...prev, [avatarUri]: true }))
                                    }
                                    style={styles.memberAvatar}
                                  />
                                ) : (
                                  <View
                                    style={[
                                      styles.memberAvatar,
                                      { backgroundColor: getAvatarBg(c.name), alignItems: 'center', justifyContent: 'center' },
                                    ]}
                                  >
                                    <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13 }}>
                                      {getParticipantInitials(c.name)}
                                    </Text>
                                  </View>
                                )}
                                <View style={[styles.memberStatusDot, { backgroundColor: statusColor }]} />
                              </View>
                              <View style={{ flex: 1 }}>
                                <Text style={styles.sheetItemTitle} numberOfLines={1}>
                                  {c.name || c.email}
                                </Text>
                                <Text style={styles.sheetItemDesc} numberOfLines={1}>
                                  {statusLabel}{c.email && c.name ? ` · ${c.email}` : ''}
                                </Text>
                              </View>
                              <View style={styles.sheetIconWrap}>
                                <UserPlus size={16} color="#34D399" />
                              </View>
                            </Pressable>
                          );
                        });
                      })()}
                    </ScrollView>
                  </View>
                </View>
              )}

              {/* Collaborative Meeting Notes Sheet */}
              {joined && (
                <SharedNotesModal
                  session={session}
                  state={state}
                  visible={notesOpen}
                  onClose={() => setNotesOpen(false)}
                />
              )}
            </>
          )}
        </View>
        </GestureHandlerRootView>
      </Modal>

      {/* Incoming Call Popup Banner */}
      <Modal
        visible={Boolean(invitation)}
        transparent
        animationType="fade"
        onRequestClose={() => invitation && useHuddleUiStore.getState().dismissInvitation(invitation.id)}
      >
        <View style={styles.incomingBackdrop}>
          <View style={styles.incomingCard}>
            <View style={styles.incomingIconPulsing}>
              <Headphones size={36} color="#A78BFA" />
            </View>
            <Text style={styles.incomingCallerName}>{invitation?.callerName}</Text>
            <Text style={styles.incomingSubtitle}>is inviting you to a Huddle</Text>
            <View style={styles.incomingChannelPill}>
              <Text style={styles.incomingChannelText} numberOfLines={1}>
                #{invitation?.label}
              </Text>
            </View>

            {Boolean(inviteError) && (
              <Text style={styles.alertText}>{inviteError}</Text>
            )}

            <View style={styles.incomingActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Decline invitation"
                onPress={() => {
                  const cid = invitation.channelId;
                  useHuddleUiStore.getState().dismissInvitation(invitation.id);
                  if (cid) sendHuddleRequest('decline-invite', { channelId: cid }).catch(() => {});
                }}
                style={styles.incomingDeclineBtn}
              >
                <PhoneOff size={20} color="#FFFFFF" />
                <Text style={styles.incomingBtnText}>Decline</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Join huddle"
                disabled={joining}
                onPress={() => {
                  setJoining(true);
                  setInviteError('');
                  openIncomingHuddle(invitation)
                    .catch(e => setInviteError(e.message))
                    .finally(() => setJoining(false));
                }}
                style={[styles.incomingAcceptBtn, joining && { opacity: 0.6 }]}
              >
                <Phone size={20} color="#FFFFFF" />
                <Text style={styles.incomingBtnText}>{joining ? 'Joining…' : 'Join'}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0C0F17',
    paddingHorizontal: 16,
  },
  headerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255, 255, 255, 0.06)',
  },
  headerIconButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#1A1E2B',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerCenter: {
    alignItems: 'center',
    flex: 1,
    paddingHorizontal: 8,
  },
  headerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  headerTitle: {
    color: '#F8FAFC',
    fontSize: 17,
    fontWeight: '700',
    maxWidth: 180,
  },
  headerStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  statusDotConnected: {
    backgroundColor: '#10B981',
  },
  statusDotConnecting: {
    backgroundColor: '#F59E0B',
  },
  statusDotFailed: {
    backgroundColor: '#EF4444',
  },
  headerSubtitle: {
    color: '#94A3B8',
    fontSize: 12,
    fontWeight: '500',
  },
  headerRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  alertBanner: {
    backgroundColor: 'rgba(239, 68, 68, 0.15)',
    borderColor: 'rgba(239, 68, 68, 0.3)',
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    marginVertical: 6,
  },
  alertText: {
    color: '#FCA5A5',
    fontSize: 13,
    textAlign: 'center',
  },

  // Participant Stage
  stageArea: {
    flex: 1,
    justifyContent: 'center',
    marginVertical: 12,
  },
  gridContainer: {
    flex: 1,
    justifyContent: 'center',
  },
  soloWrap: {
    flex: 1,
    justifyContent: 'center',
    gap: 16,
  },
  soloCard: {
    flex: 1,
    maxHeight: 460,
    borderRadius: 24,
  },
  soloTipPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#151926',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 20,
    gap: 8,
    alignSelf: 'center',
  },
  soloTipText: {
    color: '#94A3B8',
    fontSize: 13,
  },
  soloInviteBtn: {
    backgroundColor: '#312E81',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  soloInviteBtnText: {
    color: '#A5B4FC',
    fontSize: 12,
    fontWeight: '600',
  },

  // 2 Participants Stacked Layout
  twoUpWrap: {
    flex: 1,
    gap: 12,
    justifyContent: 'center',
  },
  twoUpCard: {
    flex: 1,
    borderRadius: 20,
    minHeight: 180,
  },

  // 3+ Multi Grid
  gridScroll: {
    flex: 1,
  },
  multiGridWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    justifyContent: 'center',
    paddingBottom: 12,
  },
  multiGridWrapCentered: {
    flexGrow: 1,
    alignContent: 'center',
  },
  multiGridCard: {
    width: '48%',
    height: 180,
    borderRadius: 18,
  },

  // Participant Card Elements
  participantCard: {
    backgroundColor: '#171B26',
    borderWidth: 1.5,
    borderColor: '#242938',
    overflow: 'hidden',
    position: 'relative',
    justifyContent: 'center',
    alignItems: 'center',
  },
  participantCardSpeaking: {
    borderColor: '#10B981',
    shadowColor: '#10B981',
    shadowOpacity: 0.35,
    shadowRadius: 10,
    elevation: 6,
  },
  videoFill: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: '100%',
    height: '100%',
    backgroundColor: 'transparent',
  },
  avatarCenterWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarImage: {
    resizeMode: 'cover',
    backgroundColor: '#1E293B',
  },
  largeAvatarCircle: {
    width: 96,
    height: 96,
    borderRadius: 48,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 4,
  },
  avatarPulseGlow: {
    borderWidth: 3,
    borderColor: '#34D399',
  },
  avatarInitials: {
    color: '#FFFFFF',
    fontSize: 36,
    fontWeight: '700',
  },
  cardTopRow: {
    position: 'absolute',
    top: 12,
    left: 12,
    right: 12,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    zIndex: 10,
  },
  handBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(217, 119, 6, 0.9)',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
  },
  handBadgeText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '600',
  },
  reactionBubble: {
    backgroundColor: 'rgba(30, 41, 59, 0.85)',
    padding: 6,
    borderRadius: 18,
  },
  cardBottomBar: {
    position: 'absolute',
    bottom: 12,
    left: 12,
    right: 12,
    zIndex: 10,
  },
  namePill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(15, 23, 42, 0.82)',
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 14,
    gap: 6,
    maxWidth: '90%',
  },
  participantName: {
    color: '#F8FAFC',
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  hostBadge: {
    backgroundColor: 'rgba(129, 140, 248, 0.22)',
    borderWidth: 1,
    borderColor: 'rgba(165, 180, 252, 0.4)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 8,
    flexShrink: 0,
  },
  hostBadgeText: {
    color: '#C7D2FE',
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  mutedBadge: {
    backgroundColor: 'rgba(239, 68, 68, 0.25)',
    padding: 3,
    borderRadius: 8,
  },
  speakingBadge: {
    backgroundColor: 'rgba(16, 185, 129, 0.25)',
    padding: 3,
    borderRadius: 8,
  },
  cardSwitchCameraBtn: {
    backgroundColor: 'rgba(15, 23, 42, 0.78)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    padding: 8,
    borderRadius: 18,
  },
  localPipContainer: {
    position: 'absolute',
    top: 12,
    right: 12,
    width: 112,
    height: 158,
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: '#000000',
    borderWidth: 1.5,
    borderColor: 'rgba(129, 140, 248, 0.75)',
    zIndex: 30,
    elevation: 12,
    shadowColor: '#000',
    shadowOpacity: 0.45,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
  },
  localPipSwitchBtn: {
    position: 'absolute',
    top: 8,
    right: 8,
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: 'rgba(15, 23, 42, 0.78)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 32,
  },
  localPipBadgeRow: {
    position: 'absolute',
    bottom: 8,
    left: 8,
    right: 8,
    zIndex: 32,
  },
  localPipNamePill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(15, 23, 42, 0.78)',
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 8,
  },
  localPipNameText: {
    color: '#F8FAFC',
    fontSize: 11,
    fontWeight: '600',
  },
  localPipHostBadge: {
    backgroundColor: 'rgba(129, 140, 248, 0.28)',
    borderWidth: 1,
    borderColor: 'rgba(165, 180, 252, 0.45)',
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 5,
  },
  localPipHostBadgeText: {
    color: '#C7D2FE',
    fontSize: 9,
    fontWeight: '700',
  },

  // Screen Share Views
  screenShareStage: {
    flex: 1,
    justifyContent: 'center',
  },
  screenShareCard: {
    flex: 1,
    backgroundColor: '#000000',
    borderRadius: 18,
    borderWidth: 2,
    overflow: 'hidden',
    position: 'relative',
    minHeight: 220,
  },
  screenShareBadge: {
    position: 'absolute',
    top: 12,
    left: 12,
    backgroundColor: 'rgba(15, 23, 42, 0.85)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
  },
  screenShareBadgeText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
  },
  screenShareFullscreenBtn: {
    position: 'absolute',
    top: 12,
    right: 12,
    backgroundColor: 'rgba(15, 23, 42, 0.85)',
    padding: 8,
    borderRadius: 10,
  },
  screenThumbnailsRow: {
    gap: 10,
    paddingVertical: 4,
  },
  screenSwitcherContainer: {
    marginBottom: 8,
    gap: 4,
  },
  screenSwitcherRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 2,
  },
  screenSwitcherPill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    backgroundColor: 'rgba(30, 41, 59, 0.85)',
    borderWidth: 1,
    borderColor: 'rgba(148, 163, 184, 0.25)',
    maxWidth: 160,
  },
  screenSwitcherPillActive: {
    backgroundColor: '#7C3AED',
    borderColor: '#A78BFA',
  },
  screenSwitcherPillText: {
    color: '#CBD5E1',
    fontSize: 12,
    fontWeight: '600',
  },
  screenSwitcherPillTextActive: {
    color: '#FFFFFF',
  },
  screenPolicyLimitNote: {
    color: '#FBBF24',
    fontSize: 11,
    paddingHorizontal: 2,
  },
  sheetPolicyStatusRow: {
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  sheetPolicyStatusText: {
    color: '#94A3B8',
    fontSize: 12,
  },
  sheetPolicyError: {
    color: '#F87171',
    fontSize: 11,
    marginTop: 2,
  },
  fullscreenScreenContainer: {
    flex: 1,
    backgroundColor: '#000000',
  },
  fullscreenTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 10,
    backgroundColor: 'rgba(15, 23, 42, 0.92)',
    zIndex: 20,
    elevation: 20,
  },
  screenShareBadgeInline: {
    backgroundColor: 'rgba(30, 41, 59, 0.9)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
  },
  floatingExitFullscreenInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(30, 41, 59, 0.9)',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
  },
  floatingExitFullscreen: {
    position: 'absolute',
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(30, 41, 59, 0.9)',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
  },
  floatingExitText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },

  // Floating Reactions Bar
  floatingReactionsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    backgroundColor: '#161A26',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: 24,
    paddingVertical: 6,
    paddingHorizontal: 12,
    marginBottom: 12,
    alignSelf: 'center',
    width: '94%',
  },
  emojiQuickBtn: {
    padding: 6,
    borderRadius: 12,
  },
  emojiQuickText: {
    fontSize: 22,
  },

  // Bottom Calling Controls Dock
  bottomDock: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#141824',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: 34,
    paddingVertical: 12,
    paddingHorizontal: 16,
    marginBottom: 4,
  },
  dockItem: {
    alignItems: 'center',
    gap: 4,
    maxWidth: 72,
  },
  dockCircleBtn: {
    width: 50,
    height: 50,
    borderRadius: 25,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 5,
    elevation: 3,
  },
  dockBtnDark: {
    backgroundColor: '#202534',
  },
  dockBtnMuted: {
    backgroundColor: '#381A23',
    borderWidth: 1,
    borderColor: '#7F1D1D',
  },
  dockBtnUnmuted: {
    backgroundColor: '#133527',
    borderWidth: 1,
    borderColor: '#065F46',
  },
  dockBtnActivePurple: {
    backgroundColor: '#2A244D',
    borderWidth: 1,
    borderColor: '#6366F1',
  },
  dockBtnActiveBlue: {
    backgroundColor: '#162C3D',
    borderWidth: 1,
    borderColor: '#0284C7',
  },
  dockBtnActiveGreen: {
    backgroundColor: '#113328',
    borderWidth: 1,
    borderColor: '#10B981',
  },
  dockBtnActiveAmber: {
    backgroundColor: '#3E2512',
    borderWidth: 1,
    borderColor: '#D97706',
  },
  dockBtnEndCall: {
    backgroundColor: '#EF4444',
  },
  dockLabel: {
    color: '#94A3B8',
    fontSize: 11,
    fontWeight: '500',
  },

  // Prejoin Screen
  prejoinContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  prejoinCard: {
    width: '100%',
    maxWidth: 360,
    backgroundColor: '#161A26',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: 28,
    padding: 28,
    alignItems: 'center',
    gap: 16,
  },
  prejoinIconWrap: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: '#22283A',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  prejoinHeading: {
    color: '#F8FAFC',
    fontSize: 22,
    fontWeight: '700',
  },
  prejoinSubtext: {
    color: '#94A3B8',
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
  prejoinTogglePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#1F2436',
    paddingVertical: 12,
    paddingHorizontal: 18,
    borderRadius: 20,
    width: '100%',
    justifyContent: 'center',
  },
  prejoinTogglePillActive: {
    backgroundColor: '#381A23',
    borderWidth: 1,
    borderColor: '#7F1D1D',
  },
  prejoinToggleText: {
    color: '#E2E8F0',
    fontSize: 14,
    fontWeight: '500',
  },
  prejoinJoinButton: {
    backgroundColor: '#4F46E5',
    width: '100%',
    paddingVertical: 15,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 6,
  },
  prejoinJoinButtonText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },

  // Floating Minimized Pill
  floatingPill: {
    position: 'absolute',
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#1E2333',
    borderWidth: 1,
    borderColor: 'rgba(167, 139, 250, 0.3)',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 24,
    shadowColor: '#000',
    shadowOpacity: 0.4,
    shadowRadius: 8,
    elevation: 8,
    zIndex: 9999,
  },
  floatingPulseDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#10B981',
  },
  floatingPillText: {
    color: '#F8FAFC',
    fontSize: 13,
    fontWeight: '600',
    maxWidth: 200,
  },

  // Modal Backdrop & Bottom Sheets
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    justifyContent: 'flex-end',
  },
  addPeopleOverlay: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'flex-end',
    zIndex: 50,
    elevation: 50,
  },
  sheetBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  sheetTitle: {
    color: '#F8FAFC',
    fontSize: 18,
    fontWeight: '700',
  },
  sheetCloseBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  memberAvatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
  },
  memberStatusDot: {
    position: 'absolute',
    bottom: 0,
    right: 0,
    width: 11,
    height: 11,
    borderRadius: 5.5,
    borderWidth: 2,
    borderColor: '#151926',
  },
  sheetContainer: {
    backgroundColor: '#151926',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: 20,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.1)',
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#475569',
    alignSelf: 'center',
    marginBottom: 16,
  },
  sheetHeading: {
    color: '#F8FAFC',
    fontSize: 18,
    fontWeight: '700',
    marginBottom: 16,
  },
  sheetList: {
    gap: 6,
  },
  sheetItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 14,
    gap: 14,
  },
  sheetIconWrap: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#202638',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetIconWrapActive: {
    backgroundColor: '#2E2856',
  },
  sheetItemTitle: {
    color: '#F8FAFC',
    fontSize: 15,
    fontWeight: '600',
  },
  sheetItemDesc: {
    color: '#94A3B8',
    fontSize: 12,
    marginTop: 2,
  },

  // Notes Modal
  notesKeyboardContainer: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
  },
  notesBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  notesContainer: {
    backgroundColor: '#151926',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: 20,
    paddingTop: 20,
    maxHeight: '80%',
    gap: 12,
  },
  notesHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexShrink: 0,
  },
  notesHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  notesModeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#334155',
    backgroundColor: '#1E293B',
  },
  notesModeButtonActive: {
    borderColor: '#6366F1',
    backgroundColor: '#4F46E5',
  },
  notesModeButtonText: {
    color: '#E2E8F0',
    fontSize: 12,
    fontWeight: '600',
  },
  notesPreviewBox: {
    backgroundColor: '#0F121C',
    minHeight: 140,
    maxHeight: 240,
    flexShrink: 1,
    borderWidth: 1,
    borderColor: '#262D42',
    borderRadius: 14,
    padding: 14,
  },
  notesPreviewText: {
    color: '#F8FAFC',
    fontSize: 14,
    lineHeight: 20,
  },
  notesPreviewLink: {
    color: '#818CF8',
    textDecorationLine: 'underline',
  },
  notesTitle: {
    color: '#F8FAFC',
    fontSize: 18,
    fontWeight: '700',
  },
  notesSubtitle: {
    color: '#94A3B8',
    fontSize: 12,
    flexShrink: 0,
  },
  notesInput: {
    backgroundColor: '#0F121C',
    color: '#F8FAFC',
    minHeight: 140,
    maxHeight: 240,
    flexShrink: 1,
    borderWidth: 1,
    borderColor: '#262D42',
    borderRadius: 14,
    padding: 14,
    textAlignVertical: 'top',
    fontSize: 14,
    lineHeight: 20,
  },
  notesStatus: {
    color: '#A5B4FC',
    fontSize: 12,
    flexShrink: 0,
  },
  notesActionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
    flexShrink: 0,
  },
  primaryButton: {
    backgroundColor: '#4F46E5',
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  secondaryButton: {
    backgroundColor: '#202638',
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButtonText: {
    color: '#CBD5E1',
    fontSize: 14,
    fontWeight: '600',
  },
  iconCircleButtonSmall: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#202638',
    alignItems: 'center',
    justifyContent: 'center',
  },

  // Incoming Call Overlay
  incomingBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.8)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  incomingCard: {
    width: '100%',
    maxWidth: 340,
    backgroundColor: '#161A26',
    borderRadius: 28,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
    padding: 28,
    alignItems: 'center',
    gap: 12,
  },
  incomingIconPulsing: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: '#28244D',
    borderWidth: 2,
    borderColor: '#7C3AED',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  incomingCallerName: {
    color: '#F8FAFC',
    fontSize: 20,
    fontWeight: '700',
    textAlign: 'center',
  },
  incomingSubtitle: {
    color: '#94A3B8',
    fontSize: 14,
    textAlign: 'center',
  },
  incomingChannelPill: {
    backgroundColor: '#202638',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 12,
    marginTop: 2,
  },
  incomingChannelText: {
    color: '#C7D2FE',
    fontSize: 13,
    fontWeight: '600',
  },
  incomingActionsRow: {
    flexDirection: 'row',
    gap: 16,
    marginTop: 14,
    width: '100%',
  },
  incomingDeclineBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#EF4444',
    paddingVertical: 14,
    borderRadius: 16,
    gap: 8,
  },
  incomingAcceptBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#10B981',
    paddingVertical: 14,
    borderRadius: 16,
    gap: 8,
  },
  incomingBtnText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
});
