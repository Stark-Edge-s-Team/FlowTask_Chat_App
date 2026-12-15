import React, { useState } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { Phone, Video, Users } from 'lucide-react-native';
import { useHuddleStore } from '../../../stores/huddleStore';
import { useHuddleUiStore } from '../../../stores/huddleUiStore';
import { HuddleNotesText } from './HuddleNotesText';

export default function HuddleMessage({ message, colors, channelId, channelName }) {
  const [expanded, setExpanded] = useState(false);
  const meta = message?.huddleMeta || {};
  const resolvedChannelId = String(channelId || message?.channelId?._id || message?.channelId || '');
  const activeState = useHuddleStore((s) => (resolvedChannelId ? s.byChannel[resolvedChannelId] : undefined));
  const session = useHuddleStore((s) => s.session);
  const busy = useHuddleStore((s) => s.busy);

  if (message?.isDeleted) {
    return (
      <View style={styles.deletedWrap}>
        <Text style={{ color: colors.textSecondary }}>This Huddle message was deleted.</Text>
      </View>
    );
  }

  const notesOnly = meta.kind === 'notes';
  if (notesOnly) {
    return (
      <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.card || colors.backgroundSecondary }]}>
        <Text style={[styles.title, { color: colors.textPrimary }]}>Meeting notes</Text>
        <HuddleNotesText
          text={meta.notes}
          emptyText="No notes yet."
          textStyle={{ color: colors.textPrimary, marginTop: 8 }}
          linkStyle={{ color: colors.primary || '#6366F1' }}
        />
      </View>
    );
  }

  const huddleId = String(meta.huddleId || message?._id || '');
  const isEndedInMeta = Boolean(meta.endedAt) || meta.kind === 'summary';
  const matchesActiveHuddle = Boolean(activeState?.huddle && String(activeState.huddle._id) === huddleId);
  const activeParticipantsCount = matchesActiveHuddle ? (activeState?.participants?.length ?? 0) : null;
  const hasZeroActiveParticipants = matchesActiveHuddle && activeParticipantsCount === 0;
  const isEndedInStore = Boolean(activeState && (!matchesActiveHuddle || hasZeroActiveParticipants) && meta.kind === 'active');
  const isOngoing = !isEndedInMeta && !isEndedInStore && !hasZeroActiveParticipants && (meta.kind === 'active' || matchesActiveHuddle);

  const hasLiveVideo = Boolean(
    matchesActiveHuddle && activeState?.participants?.some((participant) => participant?.cameraOn)
  );
  const isVideoCall =
    meta.callType === 'video' ||
    (matchesActiveHuddle && activeState?.huddle?.callType === 'video') ||
    hasLiveVideo;
  const callTypeLabel = isVideoCall ? 'Video Call' : 'Audio Call';

  const participantCount = matchesActiveHuddle
    ? (activeState?.participants?.length ?? 0)
    : (meta.attendees?.length ?? null);

  const isJoinedInChannel = Boolean(session && resolvedChannelId && String(session.channelId) === resolvedChannelId);

  const handleJoinCall = () => {
    if (!resolvedChannelId || !isOngoing) return;
    useHuddleUiStore.getState().openPanel({
      channelId: resolvedChannelId,
      label: channelName || 'Huddle',
    });
    if (!isJoinedInChannel) {
      useHuddleStore.getState().act('join', resolvedChannelId);
    }
  };

  if (isOngoing) {
    return (
      <View
        testID="huddle-call-card-ongoing"
        style={[
          styles.card,
          {
            borderColor: '#10B981',
            backgroundColor: colors.card || colors.backgroundSecondary,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.statusRow}>
            <View style={styles.liveDot} />
            <Text style={[styles.title, { color: colors.textPrimary }]}>Ongoing Call</Text>
          </View>
          <View style={[styles.typeBadge, { backgroundColor: colors.backgroundSecondary || 'rgba(16, 185, 129, 0.12)' }]}>
            {isVideoCall ? (
              <Video size={13} color="#10B981" />
            ) : (
              <Phone size={13} color="#10B981" />
            )}
            <Text style={styles.typeBadgeText}>{callTypeLabel}</Text>
          </View>
        </View>

        {participantCount !== null && (
          <View style={styles.metaRow}>
            <Users size={13} color={colors.textSecondary} />
            <Text style={[styles.metaText, { color: colors.textSecondary }]}>
              {participantCount} {participantCount === 1 ? 'participant' : 'participants'}
            </Text>
          </View>
        )}

        <Pressable
          testID="huddle-message-join-button"
          accessibilityRole="button"
          accessibilityLabel={isJoinedInChannel ? 'Open Call' : 'Join Call'}
          disabled={busy && !isJoinedInChannel}
          onPress={handleJoinCall}
          style={[
            styles.joinButton,
            busy && !isJoinedInChannel && { opacity: 0.6 },
          ]}
        >
          <Text style={styles.joinButtonText}>
            {isJoinedInChannel ? 'Open Call' : busy ? 'Joining…' : 'Join Call'}
          </Text>
        </Pressable>
      </View>
    );
  }

  const startedAtMs = meta.startedAt ? new Date(meta.startedAt).getTime() : NaN;
  const endedAtMs = meta.endedAt ? new Date(meta.endedAt).getTime() : NaN;
  const seconds =
    Number.isFinite(startedAtMs) && Number.isFinite(endedAtMs)
      ? Math.max(0, Math.floor((endedAtMs - startedAtMs) / 1000))
      : 0;
  const endedParticipants = meta.attendees?.length || 0;

  return (
    <View
      testID="huddle-call-card-ended"
      style={[
        styles.card,
        {
          borderColor: colors.border,
          backgroundColor: colors.card || colors.backgroundSecondary,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <Text style={[styles.title, { color: colors.textPrimary }]}>Call ended</Text>
        <View style={[styles.endedTypeBadge, { borderColor: colors.border }]}>
          {isVideoCall ? (
            <Video size={12} color={colors.textSecondary} />
          ) : (
            <Phone size={12} color={colors.textSecondary} />
          )}
          <Text style={[styles.endedTypeText, { color: colors.textSecondary }]}>{callTypeLabel}</Text>
        </View>
      </View>

      <Text style={[styles.metaText, { color: colors.textSecondary, marginTop: 4 }]}>
        {Math.floor(seconds / 60)}m {seconds % 60}s · {endedParticipants} {endedParticipants === 1 ? 'participant' : 'participants'}
      </Text>

      {Boolean(meta.notes) && (
        <Pressable accessibilityRole="button" onPress={() => setExpanded(!expanded)} style={{ marginTop: 8 }}>
          <Text style={{ color: colors.textPrimary }}>{expanded ? '▾' : '▸'} Meeting notes</Text>
        </Pressable>
      )}
      {expanded && (
        <HuddleNotesText
          text={meta.notes}
          emptyText="No notes yet."
          textStyle={{ color: colors.textPrimary, marginTop: 8 }}
          linkStyle={{ color: colors.primary || '#6366F1' }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  deletedWrap: {
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  card: {
    padding: 14,
    marginHorizontal: 12,
    marginVertical: 6,
    borderWidth: 1,
    borderRadius: 12,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#10B981',
  },
  title: {
    fontWeight: '700',
    fontSize: 15,
  },
  typeBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  typeBadgeText: {
    color: '#10B981',
    fontSize: 12,
    fontWeight: '600',
  },
  endedTypeBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  endedTypeText: {
    fontSize: 12,
    fontWeight: '500',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 6,
  },
  metaText: {
    fontSize: 13,
  },
  joinButton: {
    marginTop: 10,
    backgroundColor: '#10B981',
    borderRadius: 8,
    paddingVertical: 9,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  joinButtonText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 14,
  },
});
