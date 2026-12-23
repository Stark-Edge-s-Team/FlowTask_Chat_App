import React from "react";
import { Hash, Lock, Users, MessageCircle, Volume2, BookMarked, BellOff, ClipboardList } from "lucide-react";
import SidebarItem from "./SidebarItem";
import { useNotificationStore } from "../../../stores/notificationStore";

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

export default function ChannelListItem({
  channel,
  isActive,
  unread,
  onClick,
  hasDraft,
  onRemove,
}) {
  const isMuted = useNotificationStore((s) => !!(channel?._id && s.mutedChannels?.[String(channel._id)]));
  let Icon = CHANNEL_ICONS[channel.type] || Hash;
  if (channel?.flowTaskRef?.entityType === "attendance_department") Icon = ClipboardList;
  else if (channel.visibility === "private") Icon = Lock;
  else if (channel.visibility === "public") Icon = Hash;
  else if (channel.type === "private" && channel.visibility !== "private") Icon = Hash;

  return (
    <SidebarItem
      icon={<Icon size={15} style={{ opacity: isActive ? 1 : 0.78 }} />}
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
        ) : undefined
      }
      isActive={isActive}
      isBold={unread > 0 || hasDraft}
      badge={unread}
      indicator={
        isMuted ? (
          <BellOff
            size={13}
            title="Muted"
            style={{ color: "var(--sidebar-text-dim, var(--text-muted))", opacity: 0.75, flexShrink: 0 }}
          />
        ) : undefined
      }
      onClick={onClick}
      onRemove={onRemove}
    />
  );
}
