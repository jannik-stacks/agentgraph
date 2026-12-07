import { useAtomValue } from 'jotai';
import { useEffect, useRef } from 'react';
import { Markdown } from '../Markdown.tsx';
import { pageAtom } from '../state.ts';
import { cx, Link, Muted } from '../ui.tsx';

const files = import.meta.glob<string>('../../../docs/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});
const onGitHub = 'https://github.com/jannik-stacks/agentgraph/blob/main/docs/';

const pages = Object.fromEntries(Object.entries(files).map(([path, text]) => [/([^/]+)\.md$/.exec(path)![1]!, text]));

const sections = (() => {
  const out: { label: string; names: string[] }[] = [{ label: '', names: ['index'] }];
  const listed = new Set(['index']);
  for (const line of (pages.index ?? '').split('\n')) {
    const heading = /^## (.+)$/.exec(line)?.[1];
    if (heading) out.push({ label: heading, names: [] });
    if (!/^\s*(?:[-*]|\d+\.)\s/.test(line)) continue;
    for (const m of line.matchAll(/\]\(([\w-]+)\.md\)/g)) {
      const n = m[1]!;
      if (!(n in pages) || listed.has(n)) continue;
      listed.add(n);
      out.at(-1)!.names.push(n);
    }
  }
  out.push({
    label: 'More',
    names: Object.keys(pages)
      .filter(n => !listed.has(n))
      .sort(),
  });
  if (import.meta.env.DEV) {
    const targets = import.meta.glob<string>('../../../target/*.md', { query: '?raw', import: 'default', eager: true });
    const names = [];
    for (const [path, markdown] of Object.entries(targets)) {
      const name = 'target-' + path.split('/').at(-1)!.slice(0, -3);
      names.push(name);
      pages[name] = markdown
        .replace(/\]\(([\w-]+)\.md(?=[)#])/g, '](target-$1.md')
        .replace(/^<a id="([\w-]+)"><\/a>\n\n(### .+)$/gm, '$2 [#$1]');
    }
    out.push({ label: 'Target (dev only)', names });
  }
  return out.filter(s => s.names.length > 0);
})();

const title = (name: string) => (/^# (.+)$/m.exec(pages[name]!)?.[1] ?? name).replace(/<!--.*?-->/g, '').trim();

export const DocsPage = () => {
  const { id: name } = useAtomValue(pageAtom);
  const text = name ? pages[name] : undefined;
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = location.hash && document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (target) target.scrollIntoView();
    else scroller.current?.scrollTo(0, 0);
  }, [name]);
  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <nav className="max-h-32 shrink-0 overflow-y-auto border-b md:max-h-none md:w-48 md:border-r md:border-b-0 border-zinc-200 p-3 text-[13px] dark:border-zinc-800">
        {sections.map(s => (
          <div key={s.label} className="mb-3">
            {s.label && (
              <div className="py-0.5 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">{s.label}</div>
            )}
            {s.names.map(n => (
              <Link
                key={n}
                href={`/docs/${n}`}
                className={cx(
                  'block py-0.5',
                  n === (name ?? 'index') ? 'font-medium' : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
                )}
              >
                {title(n)}
              </Link>
            ))}
          </div>
        ))}
      </nav>
      <div ref={scroller} className="min-w-0 flex-1 overflow-y-auto p-6">
        {name && !text ? (
          <Muted>No docs page named {name}.</Muted>
        ) : (
          <Markdown
            text={text ?? pages.index ?? ''}
            className="max-w-3xl"
            base={name?.startsWith('target-') ? onGitHub.replace(/docs\/$/, 'target/') : onGitHub}
          />
        )}
      </div>
    </div>
  );
};
