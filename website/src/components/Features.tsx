import { FEATURES } from "../features";
import type { Feature } from "../features";
import { CodeBlock, Rich } from "./ui";

// The six main functions, directly under the hero. Each card is three short parts and one fold: the problem, what the desk does about it, and
// the steps to switch it on (a native <details>: closed at first, opened by a click, Enter or Space on its summary). The data and the wording
// are in src/features.ts. The text of the card is 14 px and up at every width, so a phone reads it without zooming.

function FeatureCard(props: { feature: Feature; index: number }) {
  const { feature: f } = props;
  const n = String(props.index + 1).padStart(2, "0");
  return (
    <article id={`feature-${f.id}`} data-feature={f.id} aria-labelledby={`feature-${f.id}-title`} className="panel flex min-w-0 flex-col">
      <header className="panel-hd py-2.5">
        <h3 id={`feature-${f.id}-title`} className="flex min-w-0 items-baseline gap-2 text-[15px] font-semibold leading-5 text-fg-strong">
          <span className="num shrink-0 text-[14px] font-normal text-fg-faint sm:text-[13px]">{n}</span>
          <span className="min-w-0">{f.title}</span>
        </h3>
      </header>
      <div className="flex flex-1 flex-col gap-4 px-4 py-4">
        <section data-feature-part="problem">
          <h4 className="text-[14px] font-semibold text-fg-strong">The problem</h4>
          <p className="mt-1 text-[14px] leading-[22px] text-fg">
            <Rich text={f.problem} />
          </p>
        </section>
        <section data-feature-part="does">
          <h4 className="text-[14px] font-semibold text-fg-strong">What it does</h4>
          <ul className="mt-1 space-y-2">
            {f.does.map((line) => (
              <li key={line} className="flex gap-2.5 text-[14px] leading-[22px] text-fg-dim">
                <span aria-hidden="true" className="num shrink-0 text-fg-faint">
                  &ndash;
                </span>
                <span className="min-w-0">
                  <Rich text={line} />
                </span>
              </li>
            ))}
          </ul>
        </section>
        <details data-feature-enable className="feature-fold rounded-ctl border border-line bg-ink-900/70">
          <summary className="flex min-h-[44px] items-center gap-2 rounded-ctl px-3 text-[14px] font-semibold text-fg-strong hover:bg-ink-800">
            <span aria-hidden="true" className="caret text-fg-faint">
              &#9656;
            </span>
            {f.enable.label}
            <span className="num ml-auto text-[14px] font-normal text-fg-faint sm:text-[13px]">{f.enable.steps.length} steps</span>
          </summary>
          <ol data-feature-steps className="space-y-4 border-t border-line px-3 py-4">
            {f.enable.steps.map((step, i) => (
              <li key={step.text} className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 gap-y-2">
                <span aria-hidden="true" className="num flex h-6 w-6 items-center justify-center rounded-full border border-ink-600 bg-ink-800 text-[14px] text-fg sm:text-[13px]">
                  {i + 1}
                </span>
                <p className="min-w-0 text-[14px] leading-[22px] text-fg-dim">
                  <Rich text={step.text} />
                </p>
                {step.code && (
                  <div className="col-span-2 min-w-0">
                    <CodeBlock text={step.code.text} lang={step.code.lang} label={step.code.label} />
                  </div>
                )}
              </li>
            ))}
          </ol>
        </details>
        <p className="mt-auto flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[14px] leading-[22px]" data-feature-docs>
          <a href={f.docs.href} className="link">
            {f.docs.label} <span aria-hidden="true">&rarr;</span>
          </a>
          {f.alsoDocs.map((d) => (
            <a key={d.href} href={d.href} className="link text-fg-dim">
              {d.label}
            </a>
          ))}
        </p>
      </div>
    </article>
  );
}

export function Features() {
  return (
    <section id="features" aria-labelledby="features-title" className="border-t border-line pb-12 pt-6 sm:pb-16 sm:pt-12">
      <div className="page">
        <p className="eyebrow">
          <span className="text-fg-dim">01</span> / Main functions
        </p>
        <h2 id="features-title" className="h2">
          Six main functions
        </h2>
        <p className="lede hidden sm:block">Each card gives the problem, what the desk does about it, and the steps to switch it on. Everything starts in Paper mode, on live market data and with no wallet.</p>
        <div className="mt-4 grid items-start sm:mt-6 gap-3 md:grid-cols-2 xl:grid-cols-3" data-feature-grid>
          {FEATURES.map((f, i) => (
            <FeatureCard key={f.id} feature={f} index={i} />
          ))}
        </div>
      </div>
    </section>
  );
}
