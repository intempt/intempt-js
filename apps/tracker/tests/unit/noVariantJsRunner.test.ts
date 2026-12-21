import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// INT-8179: the legacy frozen bundle ran a variant's `changes[].js` as an inline <script>
// (createElement('script') + textContent). The launcher must never execute a payload
// string, and this is a static scan because the legacy sink was reachable only through
// a markup path no unit test drives. Patterns run over whole-file text so prettier-wrapped
// calls (`createElement(\n  'script',\n)`) still match.

const TRACKER = resolve(__dirname, '../..');
// Stryker instruments its sandbox copy (injecting a new Function header into every
// file), so scan the real source tree when this test runs inside that sandbox.
const REPO_TRACKER = TRACKER.replace(
  /[\\/]\.stryker-tmp[\\/]sandbox-[^\\/]+$/,
  '',
);
const SRC = join(REPO_TRACKER, 'src');

const SINKS: { name: string; pattern: RegExp }[] = [
  { name: 'new-Function', pattern: /(?<![\w$])new\s+Function\s*\(/g },
  { name: 'Function-call', pattern: /(?<![\w$])Function\s*\(/g },
  { name: 'eval', pattern: /(?<![\w$])eval\s*\(/g },
  { name: 'constructor-escape', pattern: /\.constructor\s*\(/g },
  {
    name: 'script-element',
    pattern: /createElement\(\s*['"`]script['"`]/g,
  },
  {
    name: 'script-src',
    pattern: /\.src\s*=(?!=)|setAttribute\(\s*['"`](src|srcdoc)['"`]/g,
  },
  { name: 'html-as-code', pattern: /insertAdjacentHTML\s*\(/g },
  { name: 'document-write', pattern: /document\.write(ln)?\s*\(/g },
  { name: 'inner-outer-HTML', pattern: /\.(inner|outer)HTML\s*\+?=(?!=)/g },
  { name: 'contextual-fragment', pattern: /createContextualFragment\s*\(/g },
  { name: 'DOMParser', pattern: /\bDOMParser\b/g },
  { name: 'dynamic-import', pattern: /(?<![\w$.])import\s*\(/g },
  { name: 'worker-from-string', pattern: /new\s+Worker\s*\(/g },
  { name: 'timer-string', pattern: /set(Timeout|Interval)\(\s*['"`]/g },
];

const lineOf = (text: string, index: number) =>
  text.slice(0, index).split('\n').length;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    const isSource = /\.[cm]?[jt]sx?$/.test(name) && !name.endsWith('.d.ts');
    return isSource ? [full] : [];
  });
}

function scan(text: string): { sink: string; line: number; index: number }[] {
  return SINKS.flatMap(({ name, pattern }) =>
    [...text.matchAll(pattern)].map((m) => ({
      sink: name,
      line: lineOf(text, m.index ?? 0),
      index: m.index ?? 0,
    })),
  );
}

// Named exemption (ANS-FIX-NF-2-R5): the lazy choose loader is the one place a second script is
// injected. It is exempt only while it keeps its reviewed shape; any other shape is refused.
const EXEMPT_FILE = 'src/entries/launcher.ts';
const EXEMPT_FN = 'loadChooseFile';
const EXEMPT_SINKS = ['script-element', 'script-src'];
const EXEMPT_CALL =
  'loadChooseFile(new URL(`v1/$' + '{CHOOSE_FILE}`, cdnHost).href)';

function functionSpan(
  text: string,
  name: string,
): { start: number; end: number } | null {
  const defs = [
    ...text.matchAll(new RegExp(`^(?:export )?function ${name}\\b`, 'gm')),
  ];
  if (defs.length !== 1) return null;
  const start = defs[0].index ?? 0;
  const close = text.indexOf('\n}', start);
  return close < 0 ? null : { start, end: close + 2 };
}

// Holds only for the reviewed shape: one definition, exactly one element and one src assignment
// of the url parameter inside it, and the single call site built from CHOOSE_FILE.
function exemptionHolds(text: string): boolean {
  const span = functionSpan(text, EXEMPT_FN);
  if (!span) return false;
  const body = text.slice(span.start, span.end);
  const sinks = scan(body)
    .map((h) => h.sink)
    .sort();
  const shaped =
    sinks.join(',') === [...EXEMPT_SINKS].sort().join(',') &&
    body.includes('script.src = url;');
  const calls = text.split(`${EXEMPT_FN}(`).length - 1;
  return shaped && calls === 2 && text.includes(EXEMPT_CALL);
}

// Hits that remain after the named exemption, as the guard reports them.
function unexempted(text: string, file: string) {
  const span =
    file === EXEMPT_FILE && exemptionHolds(text)
      ? functionSpan(text, EXEMPT_FN)
      : null;
  return scan(text).filter(
    (h) =>
      !(
        span &&
        EXEMPT_SINKS.includes(h.sink) &&
        h.index >= span.start &&
        h.index < span.end
      ),
  );
}

describe('INT-8179: no code-execution sink under apps/tracker/src', () => {
  it('finds source files to scan, so a wrong root cannot pass silently', () => {
    expect(sourceFiles(SRC).length).toBeGreaterThan(0);
  });

  it('no source file contains an execution sink (file:line)', () => {
    const hits = new Map<string, string>();
    for (const file of sourceFiles(SRC)) {
      const location = relative(REPO_TRACKER, file);
      for (const { sink, line } of unexempted(
        readFileSync(file, 'utf8'),
        location,
      )) {
        const at = `${location}:${line}`;
        if (!hits.has(at)) hits.set(at, sink);
      }
    }
    expect([...hits].map(([location, sink]) => `${location} ${sink}`)).toEqual(
      [],
    );
  });
});

describe('INT-8179: sink matcher self-test', () => {
  const MUST_HIT: { code: string; sink: string }[] = [
    { code: "document.createElement('script')", sink: 'script-element' },
    {
      code: "document.createElement(\n  'script',\n)",
      sink: 'script-element',
    },
    { code: "new Function('x')", sink: 'new-Function' },
    { code: "Function('x')", sink: 'Function-call' },
    { code: "window.eval('x')", sink: 'eval' },
    { code: 'globalThis.eval(x)', sink: 'eval' },
    { code: 'window.Function(x)', sink: 'Function-call' },
    { code: "x.constructor('y')", sink: 'constructor-escape' },
    { code: 'el.innerHTML = x', sink: 'inner-outer-HTML' },
    { code: 'el.outerHTML = x', sink: 'inner-outer-HTML' },
    { code: "setTimeout('x', 1)", sink: 'timer-string' },
    { code: 'setInterval(\n  "x",\n  1)', sink: 'timer-string' },
    { code: "s.setAttribute('src', u)", sink: 'script-src' },
    { code: 'el.src = u', sink: 'script-src' },
    { code: "el.insertAdjacentHTML('beforeend', h)", sink: 'html-as-code' },
    { code: 'document.write(h)', sink: 'document-write' },
    { code: "import('./a.js')", sink: 'dynamic-import' },
    { code: 'new Worker(url)', sink: 'worker-from-string' },
  ];

  const MUST_NOT_HIT: string[] = [
    'document.evaluate(xp, n)',
    'if (a.innerHTML === b) {}',
    'let f: Function',
    'setTimeout(() => go(), 1)',
    'const x = fn.name',
    "import type { X } from './x'",
    'a.src == b',
    'myeval(x)',
  ];

  for (const { code, sink } of MUST_HIT) {
    it(`flags ${sink} in: ${JSON.stringify(code)}`, () => {
      expect(scan(code).map((h) => h.sink)).toContain(sink);
    });
  }

  for (const code of MUST_NOT_HIT) {
    it(`does not flag: ${JSON.stringify(code)}`, () => {
      expect(scan(code)).toEqual([]);
    });
  }
});

describe('INT-8179: named exemption for the lazy choose loader only', () => {
  const real = readFileSync(resolve(SRC, 'entries/launcher.ts'), 'utf8');

  it('the real loader is exempt in its reviewed shape, and nothing else in the file is', () => {
    expect(exemptionHolds(real)).toBe(true);
    expect(unexempted(real, EXEMPT_FILE)).toEqual([]);
  });

  it('a second script element outside the loader is still refused', () => {
    const text = `${real}\nexport function leak(u: string) {\n  document.createElement('script').src = u;\n}\n`;
    expect(exemptionHolds(text)).toBe(true);
    expect(unexempted(text, EXEMPT_FILE).map((h) => h.sink)).toEqual(
      expect.arrayContaining(['script-element', 'script-src']),
    );
  });

  it('a loader that sets src from a payload-derived value is refused', () => {
    const text = real.replace('script.src = url;', 'script.src = payload.url;');
    expect(text).not.toBe(real);
    expect(exemptionHolds(text)).toBe(false);
    expect(unexempted(text, EXEMPT_FILE).map((h) => h.sink)).toEqual(
      expect.arrayContaining(['script-element', 'script-src']),
    );
  });

  it('a second call site that is not built from CHOOSE_FILE is refused', () => {
    const text = real.replace(EXEMPT_CALL, 'loadChooseFile(payload.url)');
    expect(text).not.toBe(real);
    expect(exemptionHolds(text)).toBe(false);
    expect(unexempted(text, EXEMPT_FILE).length).toBeGreaterThan(0);
  });

  it('the same loader shape in another file gets no exemption', () => {
    expect(unexempted(real, 'src/entries/other.ts').length).toBeGreaterThan(0);
  });
});
