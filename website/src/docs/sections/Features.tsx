// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Functions: the guide to each function of the desk, rendered from src/docs/data/features.ts (another file: it holds the words, this
// file draws them). One entry: its name and summary; three short blocks (The problem, How it works, When to use it); How to enable, as
// numbered steps each with its code block when it has one; the notes in the warning tone. Anchor: #feature-<id>.

import type { ReactNode } from "react";
import { FEATURES, type DocStep, type FeatureDoc } from "../data/features";
import { matches, plain } from "../filter";
import { AnchorGlyph, Blocks, DocSection, Note, Rich, Steps, type Block } from "../parts";

const featureText = (feature: FeatureDoc): string =>
  plain(feature.name, feature.summary, feature.pain, feature.how, feature.when, feature.enable.flatMap((step) => [step.text, step.code]), feature.notes);

/** What the filter counts in this section: one entry per function. */
export const FEATURE_UNITS: string[] = FEATURES.map(featureText);

const stepBlocks = (step: DocStep): Block[] => (step.code ? [step.text, { code: step.code, lang: step.lang ?? "text" }] : [step.text]);

function Facts(props: { title: string; id: string; children: ReactNode }) {
  return (
    <section aria-labelledby={props.id} className="min-w-0 rounded-card border border-line bg-ink-900 p-4">
      <h4 id={props.id} className="label">
        {props.title}
      </h4>
      <div className="mt-2.5 space-y-2.5 text-[15px] leading-6 text-fg">{props.children}</div>
    </section>
  );
}

function List(props: { items: string[] }) {
  return (
    <ul className="space-y-2">
      {props.items.map((item, index) => (
        <li key={index} className="flex gap-2.5">
          <span className="mt-2.5 h-1 w-1 shrink-0 rounded-full bg-fg-faint" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <Rich text={item} />
          </span>
        </li>
      ))}
    </ul>
  );
}

function FeatureEntry(props: { feature: FeatureDoc }) {
  const { feature } = props;
  const base = `feature-${feature.id}`;
  return (
    <article id={base} data-doc-unit data-feature={feature.id} className="panel scroll-mt-4 p-4 sm:p-5">
      <h3 className="flex items-baseline gap-1 text-[20px] font-semibold leading-snug text-fg-strong">
        {feature.name}
        <AnchorGlyph target={base} label={feature.name} />
      </h3>
      <p className="mt-1 max-w-[68ch] text-[15px] leading-6 text-fg">
        <Rich text={feature.summary} />
      </p>
      <div className="mt-4 grid gap-3 xl:grid-cols-3">
        <Facts title="The problem" id={`${base}-problem`}>
          {feature.pain.map((line, index) => (
            <p key={index}>
              <Rich text={line} />
            </p>
          ))}
        </Facts>
        <Facts title="How it works" id={`${base}-how`}>
          <List items={feature.how} />
        </Facts>
        <Facts title="When to use it" id={`${base}-when`}>
          <List items={feature.when} />
        </Facts>
      </div>
      <h4 className="mt-5 text-[15px] font-semibold text-fg-strong">How to enable</h4>
      <div className="mt-3">
        <Steps unit={false} items={feature.enable.map((step, index) => ({ n: index + 1, children: <Blocks blocks={stepBlocks(step)} /> }))} />
      </div>
      {feature.notes && feature.notes.length > 0 && (
        <div className="mt-4 space-y-2.5">
          {feature.notes.map((note, index) => (
            <Note key={index} label="Warning">
              <Rich text={note} />
            </Note>
          ))}
        </div>
      )}
    </article>
  );
}

export function Features(props: { words: readonly string[] }) {
  const shown = FEATURES.filter((feature) => matches(props.words, featureText(feature)));
  if (shown.length === 0) return null;
  return (
    <DocSection
      id="features"
      title="Functions"
      lead="What each function is for, how it works, when to use it and where to switch it on. The names are the ones on the screen."
    >
      <nav aria-label="Functions" className="flex flex-wrap gap-1.5">
        {shown.map((feature) => (
          <a key={feature.id} href={`#feature-${feature.id}`} className="chip normal-case tracking-normal hover:border-fg-faint hover:text-fg-strong">
            {feature.name}
          </a>
        ))}
      </nav>
      <div className="space-y-5">
        {shown.map((feature) => (
          <FeatureEntry key={feature.id} feature={feature} />
        ))}
      </div>
    </DocSection>
  );
}
