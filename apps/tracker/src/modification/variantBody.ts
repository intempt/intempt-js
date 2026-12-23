import { exposeRendered } from './exposure.ts';
import type { EffectiveVariantBody, Store } from './shared/store.ts';
import { hasVariantCodeOwner, onVariantOwnerChange } from './variant.ts';
import { productBodyFor } from './productBody.ts';
import {
  bodyHashOf,
  isVariantBodyObject,
  type VariantBody,
} from './variantBodyLimits.ts';

const FORBIDDEN_TAGS = new Set([
  'script',
  'iframe',
  'frame',
  'object',
  'embed',
  'animate',
  'set',
  'base',
  'meta',
  'link',
  'style',
]);

const URL_ATTRIBUTES = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'poster',
  'background',
  'cite',
  'data',
  'xlink:href',
  'manifest',
  'ping',
  'srcset',
  'longdesc',
  'usemap',
  'dynsrc',
  'lowsrc',
]);

const SCRIPT_URL =
  /^(?:javascript|vbscript|data:text\/html|data:image\/svg\+xml):/i;
// eslint-disable-next-line no-control-regex
const IGNORED_URL_CHARS = /[\u0000-\u0020]/g;

/** Safe CSS properties allowed from a body's style change (plan 403: style values validated). */
const SAFE_STYLE_PROPERTIES = new Set([
  'color',
  'background-color',
  'font',
  'font-size',
  'font-family',
  'font-weight',
  'font-style',
  'line-height',
  'text-align',
  'text-decoration',
  'letter-spacing',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-width',
  'border-style',
  'border-color',
  'border-radius',
  'inset',
  'width',
  'height',
  'max-width',
  'min-width',
  'max-height',
  'min-height',
  'display',
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'opacity',
  'gap',
  'row-gap',
  'column-gap',
  'flex-direction',
  'flex-wrap',
  'justify-content',
  'align-items',
  'align-self',
  'object-fit',
  'overflow',
  'white-space',
  'z-index',
]);

const UNSAFE_STYLE_VALUE =
  /(?:url\s*\(|expression\s*\(|javascript:|vbscript:|@import|\\|\/\*)/i;

type Pointer = {
  _xPathSelector?: string;
  _xPathIndex?: number;
  xPathSelector?: string;
  xPathIndex?: number;
  iweId?: string;
  iwePtrId?: string;
  _iweId?: string;
  _iwePtrId?: string;
};

type Modification = {
  type?: unknown;
  blockId?: unknown;
  parent?: Pointer | null;
  refNode?: Pointer | null;
  iweId?: string;
  iwePtrId?: string;
  xPathSelector?: string;
  xPathIndex?: number;
  html?: unknown;
  js?: unknown;
  style?: Record<string, unknown> | string;
  attributes?: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeCssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, '');
}

function pointerAttribute(pointer?: Pointer | null): string | undefined {
  if (!pointer) return undefined;
  const raw =
    pointer._iwePtrId ?? pointer.iwePtrId ?? pointer._iweId ?? pointer.iweId;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function elementByPointerAttributes(
  pointer: Pointer | null | undefined,
  doc: Document,
): Element | null {
  const attr = pointerAttribute(pointer);
  if (!attr) return null;
  try {
    return doc.querySelector(`[${safeCssEscape(attr)}="true"]`);
  } catch {
    return null;
  }
}

function elementByXPath(
  xpath: string | undefined,
  index: number | undefined,
  doc: Document,
): Element | null {
  if (!xpath) return null;
  try {
    const result = doc.evaluate(
      xpath,
      doc,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null,
    );
    const node = result.snapshotItem(index ?? 0);
    return node && node.nodeType === 1 ? (node as Element) : null;
  } catch {
    return null;
  }
}

function resolvePointer(
  pointer: Pointer | null | undefined,
  doc: Document,
): Element | null {
  if (!pointer) return null;
  const byAttr = elementByPointerAttributes(pointer, doc);
  if (byAttr) return byAttr;
  return elementByXPath(
    pointer._xPathSelector ?? pointer.xPathSelector,
    pointer._xPathIndex ?? pointer.xPathIndex,
    doc,
  );
}

function resolveChangeTarget(
  change: Modification,
  doc: Document,
): Element | null {
  const byAttr = elementByPointerAttributes(
    { iweId: change.iweId, iwePtrId: change.iwePtrId },
    doc,
  );
  if (byAttr) return byAttr;
  return elementByXPath(change.xPathSelector, change.xPathIndex, doc);
}

function isSafeUrlValue(value: string): boolean {
  const normalized = value.replace(IGNORED_URL_CHARS, '');
  if (SCRIPT_URL.test(normalized)) return false;
  if (/^data:/i.test(normalized)) {
    return /^data:image\/(?:png|jpeg|jpg|gif|webp);/i.test(normalized);
  }
  return true;
}

function isSafeSrcset(value: string): boolean {
  const candidates = value.split(',').map((part) => part.trim());
  return candidates.every((candidate) => {
    if (!candidate) return true;
    const url = candidate.split(/\s+/)[0] ?? '';
    return isSafeUrlValue(url);
  });
}

export function sanitizeCssStyle(value: string): string {
  const declarations: string[] = [];
  for (const decl of value.split(';')) {
    const colon = decl.indexOf(':');
    if (colon <= 0) continue;
    const property = decl.slice(0, colon).trim().toLowerCase();
    const rawValue = decl.slice(colon + 1).trim();
    if (!SAFE_STYLE_PROPERTIES.has(property)) continue;
    if (!rawValue) continue;
    if (/[<>]/.test(rawValue)) continue;
    if (UNSAFE_STYLE_VALUE.test(rawValue)) continue;
    declarations.push(`${property}: ${rawValue}`);
  }
  return declarations.join('; ');
}

function sanitizeElement(el: Element): void {
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    if (name.startsWith('on')) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (name === 'style') {
      const safe = sanitizeCssStyle(attr.value);
      if (safe) el.setAttribute('style', safe);
      else el.removeAttribute('style');
      continue;
    }
    if (name === 'srcdoc') {
      el.removeAttribute(attr.name);
      continue;
    }
    if (URL_ATTRIBUTES.has(name)) {
      const safe =
        name === 'srcset'
          ? isSafeSrcset(attr.value)
          : isSafeUrlValue(attr.value);
      if (!safe) el.removeAttribute(attr.name);
    }
  }
}

function sanitizeChildren(parent: Node): void {
  for (const child of Array.from(parent.childNodes)) {
    sanitizeNode(child);
  }
}

function sanitizeNode(node: Node): void {
  if (node.nodeType === 1) {
    const el = node as Element;
    if (FORBIDDEN_TAGS.has(el.localName.toLowerCase())) {
      el.remove();
      return;
    }
    sanitizeElement(el);
    if (el.localName.toLowerCase() === 'template') {
      sanitizeChildren((el as HTMLTemplateElement).content);
    }
  }
  sanitizeChildren(node);
}

/** Parses and sanitizes an HTML string into an inert DocumentFragment; never executes code. */
export function sanitizeVariantHtml(
  html: string,
  doc: Document,
): DocumentFragment {
  // HTMLTemplateElement parses into an inert content fragment (scripts never run, resources never load).
  const template = doc.createElement('template');
  template['innerHTML'] = html;
  sanitizeChildren(template.content);
  return template.content;
}

function insertFragment(
  parent: Node,
  fragment: DocumentFragment,
  ref: Node | null,
): Node[] {
  const nodes = Array.from(fragment.childNodes);
  if (nodes.length === 0) return [];
  const before = ref && ref.parentNode === parent ? ref : null;
  parent.insertBefore(fragment, before);
  return nodes;
}

function removeNodesWithUndo(nodes: Node[], undo: Array<() => void>): void {
  undo.push(() => {
    for (const node of nodes) {
      if (node.parentNode) node.parentNode.removeChild(node);
    }
  });
}

function removeElementWithUndo(el: Element, undo: Array<() => void>): void {
  const parent = el.parentNode;
  if (!parent) return;
  const next = el.nextSibling;
  const index = Array.prototype.indexOf.call(parent.childNodes, el);
  el.remove();
  undo.push(() => {
    if (el.parentNode) return;
    if (next && next.parentNode === parent) {
      parent.insertBefore(el, next);
    } else if (index >= 0 && index <= parent.childNodes.length) {
      parent.insertBefore(el, parent.childNodes[index] ?? null);
    } else {
      parent.appendChild(el);
    }
  });
}

function styleString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) return null;
  return Object.entries(value)
    .map(([property, val]) => `${property}: ${String(val)}`)
    .join('; ');
}

export interface AppliedBody {
  /** True when the body matched a DOM-change shape that applyVariant owns. */
  applied: boolean;
  cleanup: () => void;
}

/**
 * Applies a JSON-object variant body to the document. Only the legacy/web contract
 * `{ changes: Modification[] }` is a DOM-mutating shape; every other JSON object is a read-only
 * value for `experienceBody()`. `js` is ignored unconditionally (plan.md 403), every HTML-bearing
 * string is sanitized before insertion, and style values are allow-listed and URL-checked.
 * Returns a cleanup journal that restores the original DOM (for live swaps / control / kill).
 */
export function applyVariantBodyToDocument(
  body: VariantBody,
  doc: Document,
): AppliedBody {
  const rawChanges = body.changes;
  if (!Array.isArray(rawChanges)) {
    return { applied: false, cleanup: () => {} };
  }
  const undo: Array<() => void> = [];
  for (const raw of rawChanges) {
    if (!isRecord(raw)) continue;
    const change = raw as Modification;
    const type = typeof change.type === 'string' ? change.type : '';
    if (type === 'insert') {
      const parent = resolvePointer(change.parent, doc);
      if (!parent) continue;
      const ref = resolvePointer(change.refNode, doc);
      const html = typeof change.html === 'string' ? change.html : '';
      const fragment = sanitizeVariantHtml(html, doc);
      const inserted = insertFragment(parent, fragment, ref);
      if (inserted.length > 0) removeNodesWithUndo(inserted, undo);
      if (change.blockId === 'base') {
        const target = resolveChangeTarget(change, doc);
        if (target) removeElementWithUndo(target, undo);
      }
      continue;
    }
    if (type === 'update') {
      const parent = resolvePointer(change.parent, doc);
      const target = resolveChangeTarget(change, doc);
      if (!parent || !target) continue;
      const ref = resolvePointer(change.refNode, doc);
      const html = typeof change.html === 'string' ? change.html : '';
      const fragment = sanitizeVariantHtml(html, doc);
      const inserted = insertFragment(parent, fragment, ref);
      if (inserted.length > 0) removeNodesWithUndo(inserted, undo);
      removeElementWithUndo(target, undo);
      continue;
    }
    if (type === 'remove') {
      const target = resolveChangeTarget(change, doc);
      if (target) removeElementWithUndo(target, undo);
      continue;
    }
    if (type === 'style') {
      const target = resolveChangeTarget(change, doc);
      if (!target) continue;
      const attributes = isRecord(change.attributes)
        ? change.attributes
        : undefined;
      const rawStyle =
        typeof attributes?.style === 'string'
          ? attributes.style
          : (styleString(change.style) ?? '');
      const safe = sanitizeCssStyle(rawStyle);
      const hadStyle = target.hasAttribute('style');
      const previous = target.getAttribute('style');
      const appliedStyle = safe || null;
      if (appliedStyle) target.setAttribute('style', appliedStyle);
      else target.removeAttribute('style');
      undo.push(() => {
        // Only reverse our own write: another still-applied handle may own the style now.
        if (target.getAttribute('style') !== appliedStyle) return;
        if (hadStyle && previous !== null) {
          target.setAttribute('style', previous);
        } else {
          target.removeAttribute('style');
        }
      });
    }
    // 'js' and any unknown change types are ignored; no script is ever inserted by the SDK.
  }
  return {
    applied: true,
    cleanup: () => {
      for (let i = undo.length - 1; i >= 0; i--) {
        try {
          undo[i]();
        } catch {
          // cleanup must never break a live swap
        }
      }
    },
  };
}

interface AppliedEntry {
  armKey: string;
  bodyHash: string;
  cleanup: () => void;
  selectorName: string | null;
  domApplied: boolean;
}

interface ControllerState {
  applied: Map<string, AppliedEntry>;
  order: string[];
  started: boolean;
  offAnswers: (() => void) | null;
  offNav: (() => void) | null;
  offOwner: (() => void) | null;
}

const controllers = new WeakMap<Store, ControllerState>();

function controllerState(store: Store): ControllerState {
  let state = controllers.get(store);
  if (!state) {
    state = {
      applied: new Map<string, AppliedEntry>(),
      order: [],
      started: false,
      offAnswers: null,
      offNav: null,
      offOwner: null,
    };
    controllers.set(store, state);
  }
  return state;
}

function armKeyOf(entry: EffectiveVariantBody): string {
  if (entry.control || entry.variantKey === null) return 'control';
  return `${entry.variantId ?? ''}|${entry.variantKey}`;
}

function findEntry(
  store: Store,
  nameOrId: string,
): { id: string; entry: EffectiveVariantBody } | null {
  const bodies = store.get('variantBodies');
  if (!bodies) return null;
  if (bodies[nameOrId]) return { id: nameOrId, entry: bodies[nameOrId] };
  for (const [id, entry] of Object.entries(bodies)) {
    if (entry.selectorName === nameOrId) return { id, entry };
  }
  return null;
}

/** A product-scoped entry carries no body (JS-97); its body is this tab's own, from productBody.ts. */
function entryBody(
  store: Store,
  experienceId: string,
  entry: EffectiveVariantBody,
): VariantBody | null {
  if (entry.productScoped) {
    // A preview (or fall-through) can show another arm than the record's: its body is not this one.
    const record = store.get('assignments')?.[experienceId];
    return record?.variantKey === entry.variantKey
      ? productBodyFor(experienceId, record)
      : null;
  }
  return isVariantBodyObject(entry.body) ? entry.body : null;
}

function bodyForEntry(
  store: Store,
  experienceId: string,
  entry: EffectiveVariantBody,
): VariantBody | null {
  if (hasVariantCodeOwner(experienceId)) return null;
  if (entry.control) return null;
  return entryBody(store, experienceId, entry);
}

function removeApplied(state: ControllerState, experienceId: string): void {
  const previous = state.applied.get(experienceId);
  if (previous) {
    try {
      previous.cleanup();
    } catch {
      // ignore a failing cleanup from an earlier body
    }
    state.applied.delete(experienceId);
  }
  state.order = state.order.filter((id) => id !== experienceId);
}

function cleanupAll(state: ControllerState): void {
  for (let i = state.order.length - 1; i >= 0; i--) {
    const entry = state.applied.get(state.order[i]!);
    try {
      entry?.cleanup();
    } catch {
      // ignore
    }
  }
  state.applied.clear();
  state.order = [];
}

function applyEntry(
  store: Store,
  state: ControllerState,
  experienceId: string,
  entry: EffectiveVariantBody,
): boolean {
  const armKey = armKeyOf(entry);
  const body = bodyForEntry(store, experienceId, entry);
  const bodyHash = bodyHashOf(body);
  const previous = state.applied.get(experienceId);
  if (
    previous &&
    previous.armKey === armKey &&
    previous.bodyHash === bodyHash
  ) {
    previous.selectorName = entry.selectorName;
    return false;
  }
  if (previous) removeApplied(state, experienceId);
  if (!body) return false;
  if (typeof document === 'undefined') return false;
  const result = applyVariantBodyToDocument(body, document);
  state.applied.set(experienceId, {
    armKey,
    bodyHash,
    cleanup: result.cleanup,
    selectorName: entry.selectorName,
    domApplied: result.applied,
  });
  state.order.push(experienceId);
  if (result.applied) {
    exposeRendered(experienceId, 'block', store);
    return true;
  }
  return false;
}

interface DesiredEntry {
  id: string;
  entry: EffectiveVariantBody;
  armKey: string;
  bodyHash: string;
}

/**
 * Desired DOM-body applications in priority order (`answerOrder`, tie id), excluding control,
 * invalid bodies and experiences owned by a code block / `<intempt-variant>` (MAP-BODY-61-R1 4.3).
 */
function desiredEntries(store: Store): DesiredEntry[] {
  const bodies = store.get('variantBodies');
  if (!bodies) return [];
  const answerOrder = store.get('answerOrder') ?? [];
  const ids = [
    ...answerOrder.filter((id) =>
      Object.prototype.hasOwnProperty.call(bodies, id),
    ),
    ...Object.keys(bodies).filter((id) => !answerOrder.includes(id)),
  ];
  const desired: DesiredEntry[] = [];
  for (const id of ids) {
    const entry = bodies[id];
    if (!entry) continue;
    const body = bodyForEntry(store, id, entry);
    if (!body) continue;
    desired.push({
      id,
      entry,
      armKey: armKeyOf(entry),
      bodyHash: bodyHashOf(body),
    });
  }
  return desired;
}

/**
 * Reconciles applied bodies to the desired ordered set. A change tears down and reapplies the
 * affected suffix in reverse-apply/priority order, so overlapping edits (same node/style) restore
 * the original DOM and replay in priority order without clobbering another still-applied handle.
 */
function syncAll(store: Store, state: ControllerState): void {
  const desired = desiredEntries(store);
  let earliest = 0;
  const max = Math.max(desired.length, state.order.length);
  while (earliest < max) {
    const want = desired[earliest];
    const haveId = state.order[earliest];
    if (!want || !haveId || want.id !== haveId) break;
    const have = state.applied.get(haveId);
    if (
      !have ||
      have.armKey !== want.armKey ||
      have.bodyHash !== want.bodyHash
    ) {
      break;
    }
    have.selectorName = want.entry.selectorName;
    earliest++;
  }
  if (earliest === max) return;
  for (let i = state.order.length - 1; i >= earliest; i--) {
    const id = state.order[i]!;
    const previous = state.applied.get(id);
    try {
      previous?.cleanup();
    } catch {
      // ignore
    }
    state.applied.delete(id);
  }
  state.order = state.order.slice(0, earliest);
  for (let i = earliest; i < desired.length; i++) {
    const item = desired[i]!;
    applyEntry(store, state, item.id, item.entry);
  }
}

/** Starts live DOM-body application for a store; returns the stop function. */
export function startVariantBodyApply(store: Store): () => void {
  const state = controllerState(store);
  if (state.started) return () => {};
  state.started = true;
  const sync = (): void => syncAll(store, state);
  const offAnswers = store.subscribe('answers', sync);
  state.offAnswers = offAnswers;
  const offOwner = onVariantOwnerChange(sync);
  state.offOwner = offOwner;
  const onNav = (): void => {
    cleanupAll(state);
    sync();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('locationchange', onNav);
    state.offNav = () => window.removeEventListener('locationchange', onNav);
  }
  sync();
  return () => {
    state.offAnswers?.();
    state.offAnswers = null;
    state.offOwner?.();
    state.offOwner = null;
    state.offNav?.();
    state.offNav = null;
    cleanupAll(state);
    state.started = false;
  };
}

/** Waits for this page's first variantBodies map (at most timeoutMs); never rejects. */
export function waitForVariantBodies(
  store: Store,
  timeoutMs = 2000,
): Promise<void> {
  if (!store.active) return Promise.resolve();
  if (store.get('variantBodies') !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let off = () => {};
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      off();
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    off = store.subscribe('variantBodies', () => {
      if (store.get('variantBodies') !== null) finish();
    });
    if (store.get('variantBodies') !== null) finish();
  });
}

/**
 * Public read: the rendered JSON-object body for an experience, looked up by selector name
 * (or experience id). Control, absent and unknown return `fallback`; no request and no exposure.
 */
export async function readVariantBody<T = unknown>(
  store: Store,
  nameOrId: string,
  fallback: T | null = null,
): Promise<T | VariantBody | null> {
  if (!store.active) return fallback;
  await waitForVariantBodies(store);
  const found = findEntry(store, nameOrId);
  if (!found || found.entry.control) return fallback;
  const body = entryBody(store, found.id, found.entry);
  if (!body) return fallback;
  return body;
}

export type ApplyVariantStatus = 'applied' | 'control' | 'unavailable';

/**
 * Public apply: applies the current effective body for `nameOrId` to the open page (same
 * controller as live pushes), recording exposure once per rendered arm. Control tears down an
 * applied body and returns 'control'. A non-DOM JSON body is read-only ('unavailable').
 */
export function applyVariantNow(
  store: Store,
  nameOrId: string,
): ApplyVariantStatus {
  const found = findEntry(store, nameOrId);
  if (!found) return 'unavailable';
  const state = controllerState(store);
  if (hasVariantCodeOwner(found.id)) {
    removeApplied(state, found.id);
    return 'unavailable';
  }
  if (found.entry.control) {
    applyEntry(store, state, found.id, found.entry);
    return 'control';
  }
  const body = entryBody(store, found.id, found.entry);
  if (!body) return 'unavailable';
  if (!Array.isArray(body.changes)) return 'unavailable';
  const applied = applyEntry(store, state, found.id, found.entry);
  const current = state.applied.get(found.id);
  if (applied) return 'applied';
  return current && current.armKey === armKeyOf(found.entry)
    ? 'applied'
    : 'unavailable';
}
