/**
 * MemberAvatar — member-chat/community avatar display boundary.
 *
 * Only a server-provided aa-avatar static lossless WebP snapshot is rendered.
 * Legacy Spine JSON, PNG/JPEG data URLs, standalone avatar URLs and malformed
 * snapshots all fall back to the shared Avatar placeholder.
 */
import React from 'react';
import { Avatar } from '@/component-library';
import { isAvatarSnapshotDataUrl } from './avatarSnapshot';

type AvatarSize = 'sm' | 'base' | 'lg' | 'xl';

export interface MemberAvatarProps {
  /** Server-provided avatarSnapshot; never pass avatarData or a legacy URL. */
  snapshot?: string | null;
  name?: string;
  size?: AvatarSize;
  className?: string;
}

export const MemberAvatar: React.FC<MemberAvatarProps> = ({
  snapshot,
  name,
  size = 'base',
  className,
}) => (
  <Avatar
    src={isAvatarSnapshotDataUrl(snapshot) ? snapshot : undefined}
    name={name}
    size={size}
    className={className}
  />
);
