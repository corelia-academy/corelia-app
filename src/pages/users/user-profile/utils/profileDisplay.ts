import { GithubLogo, LinkedinLogo } from "@phosphor-icons/react";
import type { InstructorSocialLink, InstructorSocialPlatform, PublicProfile } from "@/types/database";

export const LINK_ICONS: Partial<Record<InstructorSocialPlatform, typeof GithubLogo>> = { github: GithubLogo, linkedin: LinkedinLogo };
export const LINK_NAMES: Partial<Record<InstructorSocialPlatform, string>> = { github: "GitHub", linkedin: "LinkedIn" };

/** GitHub và LinkedIn đứng đầu theo Figma; link khác giữ nguyên nền tảng và nhãn. */
export function toLinkFields(links: InstructorSocialLink[]): InstructorSocialLink[] {
  const rest = [...links];
  const take = (platform: InstructorSocialPlatform): InstructorSocialLink => {
    const index = rest.findIndex((link) => link.platform === platform);
    return index < 0 ? { platform, url: "" } : rest.splice(index, 1)[0];
  };
  return [take("github"), take("linkedin"), ...rest];
}

export function filledLinks(links: InstructorSocialLink[]) {
  return links.map((link) => ({ ...link, url: link.url.trim() })).filter((link) => link.url);
}

export function readableProfileText(value: string | null | undefined): string | null {
  const next = value
    ?.replace(/\p{C}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!next) return null;
  return /[\p{L}\p{N}]/u.test(next) ? next : null;
}

/** Giữ xuống dòng cho Bio Markdown; chỉ loại ký tự điều khiển ẩn ngoài \n và \t. */
export function readableProfileMarkdown(value: string | null | undefined): string | null {
  const next = value
    ?.replace(/\r\n?/g, "\n")
    .replace(/[^\S\n\t]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""))
    .trim();
  if (!next) return null;
  return /[\p{L}\p{N}]/u.test(next) ? next : null;
}

export function profileTitle(p: PublicProfile): string {
  return (
    readableProfileText(p.full_name) ||
    readableProfileText(p.username) ||
    readableProfileText(p.ocid) ||
    p.id
  );
}

export function profileHandle(p: PublicProfile): string | null {
  const u = readableProfileText(p.username);
  if (u) return `@${u}`;
  const ocid = readableProfileText(p.ocid);
  if (ocid) return ocid;
  return null;
}

export function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export type DuplicateLinkSlotState = {
  /** Số thứ tự hiển thị (1-based) của chính ô này trong danh sách link. */
  slotNumber: number;
  /** `null` nếu là ô đầu tiên trong nhóm trùng (#1); là số thứ tự ô đầu tiên nếu là ô trùng phía sau. */
  duplicateOf: number | null;
};

/** Tìm các ô link không rỗng có cùng URL (sau khi trim) để hiển thị nhãn UX trong EditProfileModal. */
export function findDuplicateLinkSlots(
  slots: ReadonlyArray<{ id: string; url: string }>,
): Map<string, DuplicateLinkSlotState> {
  const byUrl = new Map<string, Array<{ id: string; slotNumber: number }>>();
  slots.forEach((slot, index) => {
    const key = slot.url.trim();
    if (!key) return;
    const group = byUrl.get(key) ?? [];
    group.push({ id: slot.id, slotNumber: index + 1 });
    byUrl.set(key, group);
  });

  const duplicates = new Map<string, DuplicateLinkSlotState>();
  for (const group of byUrl.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    duplicates.set(first.id, { slotNumber: first.slotNumber, duplicateOf: null });
    for (const item of group.slice(1)) {
      duplicates.set(item.id, { slotNumber: item.slotNumber, duplicateOf: first.slotNumber });
    }
  }
  return duplicates;
}
