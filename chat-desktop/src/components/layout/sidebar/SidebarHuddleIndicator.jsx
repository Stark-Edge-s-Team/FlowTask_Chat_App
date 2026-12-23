import { memo, useMemo } from "react";
import { Headphones } from "lucide-react";
import { useHuddleStore } from "../../../stores/huddleStore";
import { useWorkspaceStore } from "../../../stores/workspaceStore";
import { Avatar } from "../../chat/MemberAvatarGroup";

const MAX_VISIBLE_AVATARS = 3;

function getUniqueActiveParticipants(participants) {
  if (!Array.isArray(participants) || participants.length === 0) return [];

  const byUserId = new Map();
  for (const participant of participants) {
    if (!participant || participant.connection === "disconnected") continue;
    const key = String(participant.userId || participant.id || "");
    if (!key) continue;

    const existing = byUserId.get(key);
    if (!existing) {
      byUserId.set(key, participant);
      continue;
    }

    // Prefer an active 'connected' session if the user has multiple tabs/devices.
    const existingConnected = existing.connection === "connected";
    const nextConnected = participant.connection === "connected";
    if (!existingConnected && nextConnected) {
      byUserId.set(key, participant);
    }
  }

  return Array.from(byUserId.values()).sort((a, b) => {
    const aSeq = Number.isFinite(a.joinSeq) ? a.joinSeq : Number.POSITIVE_INFINITY;
    const bSeq = Number.isFinite(b.joinSeq) ? b.joinSeq : Number.POSITIVE_INFINITY;
    if (aSeq !== bSeq) return aSeq - bSeq;

    const aJoined = Number.isFinite(a.joinedAt) ? a.joinedAt : Number.POSITIVE_INFINITY;
    const bJoined = Number.isFinite(b.joinedAt) ? b.joinedAt : Number.POSITIVE_INFINITY;
    if (aJoined !== bJoined) return aJoined - bJoined;

    return String(a.userId || a.id || "").localeCompare(String(b.userId || b.id || ""));
  });
}

function buildTooltipText(participants) {
  const count = participants.length;
  if (count === 0) return "";
  const firstName = participants[0]?.name || "1 participant";
  if (count === 1) return `In a Huddle — ${firstName}`;
  const others = count - 1;
  return `In a Huddle — ${firstName} and ${others} other ${others === 1 ? "participant" : "participants"}`;
}

const SidebarHuddleIndicator = memo(function SidebarHuddleIndicator({
  channelId,
  isActive = false,
}) {
  const huddleState = useHuddleStore((s) => (channelId ? s.byChannel[channelId] : undefined));
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);

  const uniqueParticipants = useMemo(() => {
    const huddle = huddleState?.huddle;
    if (!huddle) return [];
    if (
      huddle.workspaceId &&
      activeWorkspaceId &&
      String(huddle.workspaceId) !== String(activeWorkspaceId)
    ) {
      return [];
    }
    return getUniqueActiveParticipants(huddleState?.participants);
  }, [huddleState, activeWorkspaceId]);

  if (uniqueParticipants.length === 0) return null;

  const visibleAvatars = uniqueParticipants.slice(0, MAX_VISIBLE_AVATARS);
  const count = uniqueParticipants.length;
  const tooltip = buildTooltipText(uniqueParticipants);

  return (
    <span
      className={`sidebar-huddle-indicator${isActive ? " is-active" : ""}`}
      title={tooltip}
      aria-label={tooltip}
    >
      <span className="sidebar-huddle-avatars" aria-hidden="true">
        {visibleAvatars.map((participant) => (
          <span
            key={String(participant.userId || participant.id)}
            className="sidebar-huddle-avatar"
          >
            <Avatar
              member={{
                name: participant.name || "?",
                avatar: participant.avatar,
              }}
              size={16}
              showStatus={false}
            />
          </span>
        ))}
      </span>
      <Headphones size={12} className="sidebar-huddle-icon" aria-hidden="true" />
      <span className="sidebar-huddle-count">{count}</span>
    </span>
  );
});

export default SidebarHuddleIndicator;
