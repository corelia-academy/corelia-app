import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Markdown } from "@/components/markdown/Markdown";
import { Button } from "@/components/ui/button";

interface ProfileBioProps {
  content: string;
}

export function ProfileBio({ content }: ProfileBioProps) {
  const { t } = useTranslation("common");
  const [expanded, setExpanded] = useState(false);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const bioRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = bioRef.current;
    if (!el || expanded) return;

    const measure = () => {
      setIsOverflowing(el.scrollHeight > el.clientHeight + 1);
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [content, expanded]);

  return (
    <div className="mt-2 max-w-[499px]">
      <div
        ref={bioRef}
        data-slot="profile-bio"
        className={expanded ? undefined : "line-clamp-4 overflow-hidden"}
      >
        <Markdown content={content} variant="bio" />
      </div>
      {isOverflowing || expanded ? (
        <Button
          type="button"
          variant="cta"
          hierarchy="tertiary"
          size="xsmall"
          aria-expanded={expanded}
          className="mt-1.5 aria-expanded:bg-transparent aria-expanded:hover:bg-button-tertiary-hover"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? t("userProfile.actions.hideBio")
            : t("userProfile.actions.showMoreBio")}
        </Button>
      ) : null}
    </div>
  );
}
