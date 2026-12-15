import { Phone, Video, Users } from 'lucide-react';
import { useHuddleStore } from '../../stores/huddleStore';
import { useHuddleUiStore } from '../../stores/huddleUiStore';
import { useChannelStore } from '../../stores/channelStore';
import './huddle.css';
import { HuddleNotesText } from './HuddleNotesText';

export default function HuddleSummary({ message }) {
  const meta = message?.huddleMeta || {};
  const resolvedChannelId = String(message?.channelId?._id || message?.channelId || '');
  const activeState = useHuddleStore((s) => (resolvedChannelId ? s.byChannel[resolvedChannelId] : undefined));
  const session = useHuddleStore((s) => s.session);
  const busy = useHuddleStore((s) => s.busy);
  const channel = useChannelStore((s) => s.channels.find((c) => String(c._id) === resolvedChannelId));

  if (message?.isDeleted) {
    return (
      <p style={{ margin: '12px 20px', color: 'var(--text-muted)', fontSize: 13 }}>
        This Huddle message was deleted.
      </p>
    );
  }

  if (meta.kind === 'notes') {
    return (
      <div style={{ margin: '12px 20px', padding: 16, border: '1px solid var(--border-primary)', borderRadius: 10 }}>
        <strong>Meeting notes</strong>
        <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 10 }}>
          <HuddleNotesText text={meta.notes} emptyText="No notes yet." />
        </p>
      </div>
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

  const handleJoinCall = (event) => {
    if (!resolvedChannelId || !isOngoing) return;
    useHuddleUiStore.getState().openPanel({
      channelId: resolvedChannelId,
      label: channel?.name || 'Channel',
      workspaceId: channel?.workspaceId,
      returnFocus: event?.currentTarget,
    });
    if (!isJoinedInChannel) {
      useHuddleStore.getState().act('join', resolvedChannelId);
    }
  };

  if (isOngoing) {
    return (
      <div className="huddle-call-card is-ongoing" data-testid="huddle-call-card-ongoing">
        <div className="huddle-call-card-header">
          <div className="huddle-call-card-status">
            <span className="huddle-call-live-dot" aria-hidden="true" />
            <strong>Ongoing Call</strong>
          </div>
          <span className="huddle-call-type-badge">
            {isVideoCall ? <Video size={13} /> : <Phone size={13} />}
            {callTypeLabel}
          </span>
        </div>

        {participantCount !== null && (
          <p className="huddle-call-card-meta">
            <Users size={13} />
            <span>
              {participantCount} {participantCount === 1 ? 'participant' : 'participants'}
            </span>
          </p>
        )}

        <button
          type="button"
          className="huddle-call-join-btn"
          data-testid="huddle-message-join-button"
          disabled={busy && !isJoinedInChannel}
          onClick={handleJoinCall}
        >
          {isJoinedInChannel ? 'Open Call' : busy ? 'Joining…' : 'Join Call'}
        </button>
      </div>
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
    <div className="huddle-call-card is-ended" data-testid="huddle-call-card-ended">
      <div className="huddle-call-card-header">
        <strong>Call ended</strong>
        <span className="huddle-call-type-badge is-ended">
          {isVideoCall ? <Video size={12} /> : <Phone size={12} />}
          {callTypeLabel}
        </span>
      </div>
      <p className="huddle-call-card-meta">
        {Math.floor(seconds / 60)}m {seconds % 60}s · {endedParticipants}{' '}
        {endedParticipants === 1 ? 'participant' : 'participants'}
      </p>
      {meta.notes && (
        <details style={{ marginTop: 8 }}>
          <summary style={{ cursor: 'pointer', fontSize: 13 }}>Meeting notes</summary>
          <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 10 }}>
            <HuddleNotesText text={meta.notes} />
          </p>
        </details>
      )}
    </div>
  );
}
