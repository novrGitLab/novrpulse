/**
 * Run from frontend: node --test src/lib/editionPicker.qa.test.ts
 * Executes the COMPLETE transpiled wizard and real UI Button, not extracted
 * handlers. Small hook/tree harness because no DOM/test renderer is installed.
 * Hooks/effects are controlled, async query/mutation boundaries are fixtures;
 * this does NOT prove browser event dispatch, React scheduling or deployment.
 * DraftCard is observed at its component boundary (no draft/provider request).
 * Pre-edit reproduction: both the working tree and local origin/main (0f7e4f4)
 * persisted Add through the footer/picker/DraftCard checks, but failed the
 * selected-title assertion: section08 showed only "0 suggestions" and
 * "No suggestion for this section today." Historical evidence only; this test
 * reads current files and does not require Git or any historical ref.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
const src = resolve(dirname(fileURLToPath(import.meta.url)), '..');
type Node = any;

function harness() {
  const cells = new Map<string, any[]>();
  let owner = '', cursor = 0, dirty = true;
  let effects: (() => unknown)[] = [];
  let tree: Node;
  let observed: { name: string; props: any }[] = [];
  const depsEqual = (a: any[], b: any[]) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const hooks = {
    ...React,
    useState(initial: any) {
      const slots = cells.get(owner)!;
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], (value: any) => {
        const next = typeof value === 'function' ? value(slots[index]) : value;
        if (!Object.is(next, slots[index])) { slots[index] = next; dirty = true; }
      }];
    },
    useRef(initial: any) {
      const slots = cells.get(owner)!;
      const index = cursor++;
      return slots[index] ??= { current: initial };
    },
    useMemo(fn: () => any, deps: any[]) {
      const slots = cells.get(owner)!;
      const index = cursor++;
      if (!slots[index] || !depsEqual(slots[index].deps, deps)) slots[index] = { deps, value: fn() };
      return slots[index].value;
    },
    useCallback(fn: any, deps: any[]) { return hooks.useMemo(() => fn, deps); },
    useEffect(fn: () => unknown, deps: any[]) {
      const slots = cells.get(owner)!;
      const index = cursor++;
      if (!slots[index] || !depsEqual(slots[index], deps)) { slots[index] = deps; effects.push(fn); }
    },
  };
  const story = { id: 'manual-story-08', title: 'New ransomware infrastructure uncovered', sourceName: 'Security wire', publishedAt: new Date().toISOString(), reviewStatus: 'pending' };
  const suggested = { id: 'judgement-07', eventId: 'ai-story-07', eventTitle: 'Cybercrime operation disrupted', confidence: 0.9, rationale: 'Breaking news', outcome: 'pending' };
  const recommendationBody = { source: 'newsroom', recommendations: [
    { functionId: 8, judgements: [] },
    { functionId: 7, judgements: [suggested] },
    { functionId: 1, judgements: [] },
    { functionId: 4, judgements: [] },
  ] };
  const requests: any[] = [];
  const recommend: any = { data: undefined, isPending: false, mutateAsync: async (body: any) => {
    requests.push(body); recommend.data = recommendationBody; dirty = true; return recommendationBody;
  } };
  const unexpected = () => { throw new Error('Unexpected API/provider operation in picker-only test'); };
  const refetch = async () => ({ isSuccess: true, data: { items: [story] } });
  const nothing = () => null;
  const mocks: Record<string, any> = {
    'next/navigation': { useRouter: () => ({ push: unexpected }) },
    '../hooks/queries': {
      usePulseEventsAll: () => ({ refetch }),
      usePulseEvent: unexpected,
    },
    '../hooks/mutations': {
      useRecommendEvents: () => recommend,
      useAcceptJudgement: () => ({ isPending: false, mutateAsync: unexpected }),
      useRejectJudgement: () => ({ isPending: false, mutateAsync: unexpected }),
      useAiDraft: unexpected,
    },
    '../hooks/briefingQueries': { useBriefings: () => ({ data: [] }), useCreateBriefing: () => ({ mutateAsync: unexpected }) },
    '../lib/api': { default: unexpected, __esModule: true },
    '../components/ui/icons': new Proxy({}, { get: () => nothing }),
    './icons': new Proxy({}, { get: () => nothing }),
    './PulseKingfisher': { PulseKingfisher: nothing },
    '../components/pulse/PillarIcon': { default: nothing, __esModule: true },
    '../components/pulse/AiDraftNote': { warningMessage: unexpected },
    '@/components/ui/StoryPhotos': { StoryPhotos: nothing },
    // Not exercised by Select; isolate unrelated newsletter/editor dependencies.
    '../lib/canvasScaffolds': { sectionNumber: (n: number) => String(n).padStart(2, '0'), parseSeedBody: unexpected },
    '../lib/slots': { parseSlots: unexpected, composeDraftBody: unexpected },
  };
  const cache = new Map<string, any>();
  function load(filename: string): any {
    if (cache.has(filename)) return cache.get(filename);
    const module = { exports: {} as any };
    cache.set(filename, module.exports);
    const source = readFileSync(filename, 'utf8');
    const code = ts.transpileModule(source, { fileName: filename, compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    } }).outputText;
    const localRequire = (id: string): any => {
      if (id === 'react') return hooks;
      if (id in mocks) return mocks[id];
      const allowed: Record<string, string> = {
        '../components/ui': 'components/ui/index.tsx',
        '../lib/pillars': 'lib/pillars.js',
        '../lib/utils': 'lib/utils.js',
        '../../lib/utils': 'lib/utils.js',
        '../lib/editionNewsroom': 'lib/editionNewsroom.js',
      };
      if (id in allowed) return load(resolve(src, allowed[id]));
      if (['react/jsx-runtime', 'clsx', 'tailwind-merge'].includes(id)) return require(id);
      throw new Error(`Unapproved module: ${id} from ${filename}`);
    };
    vm.runInThisContext(`(function(require,module,exports){${code}\n})`, { filename })(localRequire, module, module.exports);
    return module.exports;
  }
  const Wizard = load(resolve(src, 'screens/PulseWizard.tsx')).default;
  function expand(node: Node, path = 'root'): Node {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}/${child?.key ?? i}`));
    if (!React.isValidElement(node)) return node;
    const { type, props } = node as any;
    if (type === React.Fragment) return expand(props.children, path + '/fragment');
    if (typeof type === 'function') {
      observed.push({ name: type.name, props });
      // Verify actual parent-to-draft props without mounting provider-backed draft.
      if (type.name === 'DraftCard') return null;
      const previousOwner = owner, previousCursor = cursor;
      owner = path + ':' + type.name; cursor = 0;
      if (!cells.has(owner)) cells.set(owner, []);
      const output = type(props);
      owner = previousOwner; cursor = previousCursor;
      return expand(output, path + '/output');
    }
    return React.createElement(type, { ...props, key: (node as any).key }, expand(props.children, path + '/children'));
  }
  async function settle() {
    for (let turn = 0; turn < 30; turn++) {
      if (dirty) {
        dirty = false; observed = [];
        tree = expand(React.createElement(Wizard));
        const queued = effects; effects = []; queued.forEach(fn => fn());
      }
      await Promise.resolve(); await Promise.resolve();
      if (!dirty && effects.length === 0) return;
    }
    throw new Error('Harness failed to settle');
  }
  function nodes(node = tree): Node[] {
    if (Array.isArray(node)) return node.flatMap(child => nodes(child));
    return React.isValidElement(node) ? [node, ...nodes((node as any).props.children)] : [];
  }
  function text(node = tree): string {
    if (Array.isArray(node)) return node.map(child => text(child)).join('');
    return React.isValidElement(node) ? text((node as any).props.children) : (node === null || node === undefined) || typeof node === 'boolean' ? '' : String(node);
  }
  function section08() { return nodes().find(n => n.type === 'section' && text(n).includes('08 CyberIntel')); }
  function picker() {
    const panel = nodes(section08()).find(n => n.type === 'div' && text(n).startsWith('Pick your own for '));
    assert.ok(panel, 'manual picker panel is rendered');
    return panel;
  }
  async function click(label: string, scope = tree) {
    const button = nodes(scope).find(n => n.type === 'button' && text(n).trim() === label);
    assert.ok(button, `Rendered button missing: ${label}`);
    assert.notEqual(button.props.disabled, true);
    button.props.onClick(); await settle();
  }
  return { settle, click, text, section08, picker, story, suggested, requests,
    observed: () => observed, html: () => renderToStaticMarkup(tree) };
}

  test('zero-suggestion section08 Add persists AND visibly confirms the manual selection', async (t) => {
    const h = harness();
    await h.settle();
    assert.equal(h.requests.length, 1, 'actual mount effects recommend once');
    assert.deepEqual(Array.from(h.requests[0].restrictToEventIds), [h.story.id]);
    assert.match(h.text(), /Cybercrime operation disrupted/, 'recommendations[].judgements hydrate a populated section');
    assert.match(h.text(h.section08()), /0 AI suggestions/);
    assert.match(h.text(), /0 pieces selected/);
    await h.click('+ Pick your own', h.section08());
    assert.match(h.text(h.section08()), /New ransomware infrastructure uncovered/);
    await h.click('+ Add', h.section08());
    assert.match(h.text(), /1 piece selected/, 'Add actually updates parent picks state');
    await h.click('+ Pick your own', h.section08());
    // Scope exclusion to the picker, not the section's selected-story card.
    assert.doesNotMatch(h.text(h.picker()), /New ransomware infrastructure uncovered/, 'takenIds excludes the picked story');
    await h.click('Cancel', h.section08());
    await h.click('Continue to drafts');
    const draft = h.observed().find(n => n.name === 'DraftCard');
    assert.ok(draft, 'actual parent renders a draft for the manual selection');
    assert.equal(draft.props.eventId, h.story.id);
    assert.equal(draft.props.functionId, 8);
    assert.equal(draft.props.sourceName, h.story.sourceName);
    await h.click('← Back');
    t.diagnostic('Add persisted: 1 piece selected, story excluded from picker, DraftCard receives section08/event/source. Only local selected-story feedback remains under test.');
    t.diagnostic(`Section08 after Add: ${h.text(h.section08())}`);
    assert.ok(h.html().includes('1 piece selected'), 'real react-dom/server renders selected count');
    assert.ok(h.text(h.section08()).includes(h.story.title),
      'Section08 must visibly retain the manually added story after the picker closes');
    assert.match(h.text(h.section08()), /Added — drafting next/);
    assert.match(h.text(h.section08()), /0 AI suggestions/, 'manual selection does not inflate the AI count');
  });
