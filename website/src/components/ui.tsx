import { Fragment, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { repoFile } from "../config";

/** An outbound link: a plain anchor, no opener. The site it leads to is told this website's origin and nothing more (`Referrer-Policy` in `public/_headers`). */
export function Ext(props: { href: string; className?: string; children: ReactNode; label?: string }) {
  return (
    <a href={props.href} rel="noopener" className={props.className} aria-label={props.label}>
      {props.children}
    </a>
  );
}

/** A file path that links to that file in the repository. */
export function SrcLink(props: { path: string }) {
  return (
    <Ext href={repoFile(props.path)} className="src-link" label={`${props.path} on GitHub`}>
      <span className="truncate">{props.path}</span>
      <span aria-hidden="true" className="text-fg-faint">
        &#8599;
      </span>
    </Ext>
  );
}

export function SectionHead(props: { id: string; index: string; eyebrow: string; title: string; children?: ReactNode }) {
  return (
    <div>
      <p className="eyebrow">
        <span className="text-fg-dim">{props.index}</span> / {props.eyebrow}
      </p>
      <h2 id={props.id} className="h2">
        {props.title}
      </h2>
      {props.children && <p className="lede">{props.children}</p>}
    </div>
  );
}

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/**
 * A string whose `backquoted` parts are code: a button label, a flag, a file name. The data of the six main cards (src/features.ts)
 * is plain strings, so it can be read and tested as text.
 */
export function Rich(props: { text: string }) {
  const parts = props.text.split("`");
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <code key={i} className={part.length > 28 ? "code-soft" : "code-soft whitespace-nowrap"}>
            {part}
          </code>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

/**
 * Puts `node`'s text on the clipboard: the text on the page is selected and the browser's own copy command runs on it (no hidden field, no
 * inline style). The asynchronous Clipboard API is only the second try: the site's Permissions-Policy turns it off (`clipboard-write=()` in
 * public/_headers), and a call that the policy refuses is logged by the browser as an error.
 */
async function copyNode(node: HTMLElement): Promise<boolean> {
  const text = node.textContent ?? "";
  const selection = window.getSelection();
  if (selection) {
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
    let done = false;
    try {
      done = document.execCommand("copy");
    } catch {
      done = false;
    }
    selection.removeAllRanges();
    if (done) return true;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * A command or a block of JSON that is meant to be copied: it scrolls sideways inside its own box, never the page, and `Copy` puts its exact
 * text on the clipboard.
 */
export function CodeBlock(props: { text: string; lang: string; label: string }) {
  const code = useRef<HTMLElement | null>(null);
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    const ok = code.current ? await copyNode(code.current) : false;
    setState(ok ? "copied" : "failed");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 2200);
  };
  return (
    <div className="codebox" data-codebox>
      <div className="codebox-hd">
        <span className="num text-[14px] text-fg-faint sm:text-[12px]">{props.lang}</span>
        <button type="button" className="btn codebox-copy" data-copy aria-label={`Copy ${props.label}`} onClick={() => void copy()}>
          {state === "copied" ? "Copied" : state === "failed" ? "Not copied" : "Copy"}
        </button>
      </div>
      <pre className="codeblock codebox-pre" tabIndex={0} aria-label={props.label}>
        <code ref={code}>{props.text}</code>
      </pre>
    </div>
  );
}
