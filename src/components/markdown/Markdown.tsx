import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { parseLessonImageRef } from "@/lib/lessonImage";
import { optimizedImageSrcSet, optimizedImageUrl } from "@/lib/imageUrl";
import { CodeBlock } from "@/components/ui/code-block";

function MarkdownImage({ src, alt, lesson = false }: { src?: string; alt: string; lesson?: boolean }) {
  const isRef = parseLessonImageRef(src) !== null;
  const [resolved, setResolved] = useState<string | null>(null);
  useEffect(() => {
    if (!isRef || !src) return;
    let cancelled = false;
    // Lazy: keeps the Supabase client out of the Markdown module graph until a lesson image is shown.
    void import("@/lib/storage").then(({ resolveLessonImageUrl }) => resolveLessonImageUrl(src)).then((url) => { if (!cancelled) setResolved(url); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [isRef, src]);
  const url = isRef ? resolved : src;
  if (!url) return isRef ? <span className="my-3 block aspect-video w-full animate-pulse rounded-lg bg-surface-raised" aria-hidden /> : null;
  return (
    <img
      src={optimizedImageUrl(url, { width: 960, resize: "contain" }) || undefined}
      srcSet={optimizedImageSrcSet(url, 960, { resize: "contain" })}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={cn("my-3 h-auto max-w-full rounded-lg border border-border-subtle", lesson && "max-h-[max(60vh,20rem)]")}
    />
  );
}

// For text inside a label (quiz answers): inline code, bold and italic only. Block elements,
// fenced code (it has a copy button) and links would swallow the click that selects the answer.
function InlineMarkdown({ value }: { value: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[rehypeSanitize]}
      allowedElements={["p", "code", "strong", "em"]}
      unwrapDisallowed
      components={{
        p: ({ children }) => <span>{children}</span>,
        code: ({ children }) => <code className="rounded-md bg-code-block-surface px-1.5 py-0.5 font-mono text-[0.9em] text-foreground">{children}</code>,
      }}
    >
      {value}
    </ReactMarkdown>
  );
}

function BioMarkdown({ value, className }: { value: string; className?: string }) {
  return (
    <div className={cn("space-y-1.5 text-body-large leading-relaxed font-body text-foreground-subtle [overflow-wrap:anywhere]", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        allowedElements={["p", "br", "strong", "em", "del", "code", "a", "ul", "ol", "li", "blockquote"]}
        unwrapDisallowed
        components={{
          p: (props) => <p className="whitespace-pre-wrap" {...props} />,
          a: (props) => (
            <a
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary underline underline-offset-4 hover:opacity-80"
              {...props}
            />
          ),
          ul: (props) => <ul className="list-disc space-y-0.5 pl-5" {...props} />,
          ol: (props) => <ol className="list-decimal space-y-0.5 pl-5" {...props} />,
          blockquote: (props) => (
            <blockquote className="border-l-2 border-border-subtle pl-3 italic text-foreground-muted" {...props} />
          ),
          code: ({ children }) => (
            <code className="rounded bg-surface-raised px-1.5 py-0.5 font-mono text-[0.9em] text-foreground">
              {children}
            </code>
          ),
        }}
      >
        {value}
      </ReactMarkdown>
    </div>
  );
}

export function Markdown({
  content,
  compact,
  variant = "default",
  codeHeader = true,
  className,
}: {
  content: string;
  compact?: boolean;
  variant?: "default" | "lesson" | "inline" | "bio";
  codeHeader?: boolean;
  className?: string;
}) {
  const value = content?.trim();
  if (!value) return null;
  if (variant === "inline") return <InlineMarkdown value={value} />;
  if (variant === "bio") return <BioMarkdown value={value} className={className} />;
  const lesson = variant === "lesson" && !compact;

  return (
    <div
      className={cn(
        lesson
          ? "flex flex-col gap-xl text-body-large text-action-text"
          : compact ? "space-y-2 text-sm leading-relaxed" : "space-y-3 text-sm leading-7 text-foreground-muted",
        "[&>h1:first-child]:mt-0 [&>h2:first-child]:mt-0 [&>h3:first-child]:mt-0 [&>h4:first-child]:mt-0",
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={{
          h1: (props) => compact
            ? <h3 className="mt-3 text-heading-small font-display" {...props} />
            : lesson
              ? <h2 className="mb-md mt-3xl font-display text-heading-large" {...props} />
              : <h2 className="mt-6 text-heading-medium font-display text-foreground" {...props} />,
          h2: (props) => compact
            ? <h4 className="mt-2 text-heading-small font-display" {...props} />
            : lesson
              ? <h3 className="mb-md mt-3xl font-display text-heading-large" {...props} />
              : <h3 className="mt-5 text-heading-medium font-display text-foreground" {...props} />,
          h3: (props) => compact
            ? <h4 className="mt-2 text-heading-small font-display" {...props} />
            : lesson
              ? <h4 className="mb-md mt-3xl font-display text-heading-small" {...props} />
              : <h4 className="mt-4 text-heading-small font-display text-foreground" {...props} />,
          p: (props) => <p className="whitespace-pre-wrap" {...props} />,
          a: (props) => (
            <a className="text-primary underline underline-offset-4 hover:opacity-80" {...props} />
          ),
          img: ({ src, alt }) => <MarkdownImage src={typeof src === "string" ? src : undefined} alt={alt ?? ""} lesson={lesson} />,
          ul: (props) => <ul className="list-disc space-y-1 pl-5" {...props} />,
          ol: (props) => <ol className="list-decimal space-y-1 pl-5" {...props} />,
          li: (props) => <li className={lesson ? undefined : "leading-7"} {...props} />,
          code: ({ className, children }) => {
            const language = (className ?? "").replace("language-", "").toLowerCase().trim();
            if (className?.startsWith("language-")) {
              return (
                <CodeBlock
                  language={language}
                  code={String(children).replace(/\n$/, "")}
                  header={codeHeader}
                />
              );
            }
            return (
              <code className={lesson ? "rounded-md bg-code-block-surface px-1.5 py-0.5 font-mono text-[0.9em] text-foreground" : "rounded bg-surface-raised px-1.5 py-0.5 font-mono text-[0.9em] text-foreground"}>
                {children}
              </code>
            );
          },
          // CodeBlock handles its own container — pre just passes through
          pre: ({ children }) => <>{children}</>,
          blockquote: (props) => (
            <blockquote
              className="border-l-2 border-border-subtle pl-4 italic text-foreground-muted"
              {...props}
            />
          ),
          // Lesson tables keep a readable minimum width and scroll sideways on narrow screens instead of squeezing their columns.
          table: (props) => lesson
            ? <div className="scrollbar-design max-w-full overflow-x-auto"><table className="w-full min-w-[32rem] border-collapse text-left [overflow-wrap:normal]" {...props} /></div>
            : <table {...props} />,
          th: (props) => <th className={lesson ? "border-b border-border-subtle px-md py-sm font-medium" : undefined} {...props} />,
          td: (props) => <td className={lesson ? "border-b border-border-subtle px-md py-sm align-top" : undefined} {...props} />,
        }}
      >
        {value}
      </ReactMarkdown>
    </div>
  );
}
