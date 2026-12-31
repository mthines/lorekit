'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { AnimatePresence, motion, useDragControls } from 'motion/react';
import { X, Bot, Zap, Clock, CalendarClock, Archive, RotateCcw, Github, Users, UserCircle, Timer, Layers, Cpu, Repeat, BookOpenCheck, MousePointerClick, Quote } from 'lucide-react';
import { Controller, useWatch, type UseFormReturn } from 'react-hook-form';
import { useQueryClient } from '@tanstack/react-query';
import { ScopeBadge } from '@/components/memory/ScopeBadge';
import { MemoryOrigin } from '@/components/memory/MemoryOrigin';
import { OwnershipBadge } from '@/components/memory/OwnershipBadge';
import { UtilityChip } from '@/components/memory/MemoryCard';
import { formatPerDay, formatPullThrough, lessonUtility } from '@/lib/lesson-utility';
import { Badge } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Tooltip } from '@/components/ui/Tooltip';
import { FilterableMetaValue } from '@/components/ui/FilterableMetaValue';
import { EditableField } from '@/components/ui/EditableField';
import { MarkdownPreview } from '@/components/ui/MarkdownPreview';
import { JsonViewer } from '@/components/ui/JsonViewer';
import { TagsField } from '@/components/ui/TagsField';
import { FormActionBar } from '@/components/ui/FormActionBar';
import { CONTENT_TABS, CONTENT_TAB_SHORTCUT_KEYS, DEFAULT_CONTENT_TAB, nextTabForKey, shortcutTabForKey, tabAfterSave, type ContentTab } from './content-tabs';
import { tryParseJsonContainer } from '@/lib/json-tree';
import { isTypingTarget } from '@/lib/lesson-list-nav';
import {
  metadataFilterTargets,
  applyMetadataFilterHref,
  metaValueFilterState,
  nextMetadataFilterState,
  type MetadataFilterTarget,
} from '@/lib/filter-from-metadata';
import { resolveFilters, valuePolarity, type Filter, type FilterField, type FilterPolarity } from '@/lib/filters';
import { isPathnameAllowed, useUrlState } from '@/lib/hooks/useUrlState';
import { useEditableForm } from '@/lib/hooks/useEditableForm';
import { useArchiveLesson, useRestoreLesson } from '@/lib/queries/lore';
import type { LessonEntry } from './LessonCard';
import { updateLesson } from '@/lib/lore';
import { listMemberIdentities } from '@/lib/org-members';
import { scopeRepoUrl } from '@/lib/scope';
import { originLinks } from '@/lib/origin';
import { useIsMobile } from '@/lib/hooks/useMediaQuery';
import { usePersistedPreference } from '@/lib/hooks/usePersistedPreference';
import {
  PREFERENCE_KEYS,
  parseFractionPreference,
  serializeFractionPreference,
} from '@/lib/persisted-preference';
import { panelWidthCss } from '@/lib/lesson-panel-width';
import { LessonPanelResizeHandle, type PanelWidthChange } from './LessonPanelResizeHandle';
import { MemoryConnections } from './MemoryConnections';
import { shouldDismissSheet } from '@/components/ui/bottom-sheet';
import { track } from '@/lib/analytics/track';
import { toast } from 'sonner';

// Module-scoped for reference stability across renders — `useUrlState`
// compares its default by reference for the "value equals default" check, the
// same reason `LoreExplorer.tsx` keeps its own `NO_TAGS` at module scope.
const NO_TAGS: string[] = [];

// ── Types ─────────────────────────────────────────────────────────────────────

interface LessonDetailSheetProps {
  lesson: LessonEntry | null;
  onClose: () => void;
  /**
   * Called after a successful archive, restore, or save so the parent can
   * refresh its list — and it OWNS the close on that path. The panel
   * deliberately does NOT also call `onClose` after a mutation: the provider
   * wires the two to different close reasons, so firing both reported a single
   * archive as two `lore.memory_closed` events in the same tick.
   */
  onMutated?: () => void;
  /**
   * Presentation: a right-side drawer (`drawer`) or a bottom sheet (`sheet`).
   * `auto` (default) picks the sheet below the `md` breakpoint and the drawer
   * above it. An explicit value overrides the breakpoint — used by Storybook to
   * snapshot each presentation deterministically.
   */
  layout?: 'auto' | 'drawer' | 'sheet';
  /**
   * Which Content tab is active on first render. Defaults to `preview`. An
   * explicit value is used by Storybook/tests to pin either tab deterministically
   * (the same rationale as `layout`); the product never sets it.
   */
  initialContentTab?: ContentTab;
}

interface LessonFormValues {
  value: string;
  tags: string[];
  /**
   * Free-text expiry duration typed by the user.
   * Supports: bare number (days), Nd, Nh, Nm, Nw — e.g. "7", "7d", "2w", "12h", "60m".
   * Empty string means "never expires" / clear any existing TTL.
   * Defaults to the remaining days of the current TTL on load (e.g. "30d"), or ""
   * when there is no TTL.  Only submitted when it differs from that initial value.
   */
  ttlInput: string;
}

// ── Promotion threshold ──────────────────────────────────────────────────────
// LoreKit's own documented promotion gate (packages/cli/skill/lorekit-setup/
// rules/self-improvement-loops.md → "Promotion (fast → slow)"): a lesson that
// has recurred at least this many times across runs is promotion-eligible —
// worth hardening into a permanent host rule rather than staying episodic.
// Kept as a named constant here (not re-derived) because the rules doc is the
// authority; this only needs to match its number for the affordance to be honest.
const PROMOTION_SEEN_COUNT_THRESHOLD = 3;

/**
 * Whether two tag sets are the same set.
 *
 * Order-insensitive, because `TagsField` appends and removes in place: a reader
 * who deletes a tag and re-adds it has changed nothing, and a naive
 * index-by-index comparison would report that as an edit. Used only to decide
 * what a save's `changed_tags` telemetry says — the tags themselves are the
 * reader's own labels and never leave the browser.
 */
function sameTags(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((tag, i) => tag === right[i]);
}

// ── TTL helpers ───────────────────────────────────────────────────────────────

/** Parse a human-readable duration string into API-ready TTL parameters. */
function parseTtlInput(raw: string): { ttlDays: number | null; clearTtl: boolean; error: string | null } {
  const s = raw.trim();
  if (!s) return { ttlDays: null, clearTtl: true, error: null };

  const m = /^(\d+(?:\.\d+)?)\s*(m(?:in)?|h(?:r|ours?)?|d(?:ays?)?|w(?:eeks?)?)?$/i.exec(s);
  if (!m) return { ttlDays: null, clearTtl: false, error: 'e.g. 7, 7d, 2w, 12h, 60m' };

  const n = parseFloat(m[1]);
  const unit = (m[2] ?? 'd')[0].toLowerCase();
  const days =
    unit === 'm' ? n / 1440 :
    unit === 'h' ? n / 24 :
    unit === 'w' ? n * 7 :
    n;

  const rounded = Math.ceil(days);
  if (rounded < 1)   return { ttlDays: null, clearTtl: false, error: 'Minimum is 1 day' };
  if (rounded > 365) return { ttlDays: null, clearTtl: false, error: 'Maximum is 365 days' };
  return { ttlDays: rounded, clearTtl: false, error: null };
}

/**
 * Format remaining TTL as a short string for the expiry input (e.g. "30d").
 * Returns "" when expired so the field starts empty and the user sets a fresh value.
 */
function formatRemainingTtl(expiresAt: string): string {
  const remaining = new Date(expiresAt).getTime() - Date.now();
  if (remaining <= 0) return '';
  return `${Math.ceil(remaining / 86_400_000)}d`;
}

// ── Component ─────────────────────────────────────────────────────────────────


// ── ExpiryControl ────────────────────────────────────────────────────────────
// Free-text TTL input. Accepts human-readable durations (7, 7d, 2w, 12h, 60m).
// Empty = never expires. Validates inline; conversion hints shown for non-day units.

interface ExpiryControlProps {
  currentExpiresAt?: string | null;
  form: UseFormReturn<LessonFormValues>;
  disabled?: boolean;
}

function ExpiryControl({ currentExpiresAt, form, disabled }: ExpiryControlProps) {
  const ttlInput = useWatch({ control: form.control, name: 'ttlInput' });

  const isExpired = currentExpiresAt != null && new Date(currentExpiresAt) < new Date();
  const inputTrimmed = ttlInput.trim();

  // Derive validation / conversion feedback from the current value on every render
  // — no local state needed since the input is controlled via useWatch.
  const parsed = inputTrimmed ? parseTtlInput(inputTrimmed) : null;
  // Show "→ Nd" when the entered unit converts to days (e.g. "2w" → "14d", "12h" → "1d").
  const showConversion =
    parsed != null && parsed.error === null && parsed.ttlDays != null &&
    /[mhw]/i.test(inputTrimmed);

  return (
    <div className="flex flex-col items-end gap-1">
      <input
        type="text"
        placeholder="Never"
        value={ttlInput}
        onChange={(e) => form.setValue('ttlInput', e.target.value, { shouldDirty: true })}
        disabled={disabled}
        aria-label="Expiry"
        className="w-20 bg-transparent text-right text-xs text-[var(--color-content-secondary)] placeholder:text-[var(--color-content-tertiary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)] rounded-sm disabled:cursor-default disabled:opacity-50"
      />
      {parsed?.error && (
        <span className="text-xs text-red-400" role="alert">{parsed.error}</span>
      )}
      {showConversion && parsed?.ttlDays != null && (
        <span className="text-xs text-[var(--color-content-tertiary)]">→ {parsed.ttlDays}d</span>
      )}
      {!inputTrimmed && isExpired && (
        <span className="text-xs text-amber-400">Expired</span>
      )}
    </div>
  );
}

// ── ContentSection ─────────────────────────────────────────────────────────
// The memory value with a Preview / Edit tab switch. Preview renders the value
// as safe GitHub-flavored markdown (`MarkdownPreview`); Edit is the raw textarea
// (`EditableField`). Matches the house tab a11y pattern (`ClientConfigTabs`):
// role tablist/tab/tabpanel, aria-selected/-controls, roving tabindex + arrow
// keys, and ≥44px (`min-h-11`) targets. Identical in the drawer and bottom sheet.
//
// The single `Controller` above stays mounted across a tab switch, so the form
// value/dirty state survives; only the rendered panel swaps. Editing dirties the
// form and the pinned Discard/Save bar appears regardless of which tab is shown.

const CONTENT_TAB_LABELS: Record<ContentTab, string> = { preview: 'Preview', edit: 'Edit' };

interface ContentSectionProps {
  tab: ContentTab;
  onTabChange: (tab: ContentTab) => void;
  /** False for archived lessons — the Edit tab is disabled and Preview is forced. */
  canEdit: boolean;
  value: string;
  onChange: (value: string) => void;
  onEditEnd: () => void;
  error?: string;
}

function ContentSection({ tab, onTabChange, canEdit, value, onChange, onEditEnd, error }: ContentSectionProps) {
  const tabRefs = useRef<Record<ContentTab, HTMLButtonElement | null>>({ preview: null, edit: null });
  const effectiveTab: ContentTab = canEdit ? tab : 'preview';
  // Some memory kinds (e.g. `bus` events, automation payloads) store a JSON
  // document as their value rather than prose. Detected on every render — the
  // parse is cheap (see `tryParseJsonContainer`'s pre-check) and value only
  // changes on user edits or opening a different lesson, not on scroll/focus.
  const jsonValue = useMemo(() => tryParseJsonContainer(value), [value]);

  function selectTab(next: ContentTab) {
    if (next === 'edit' && !canEdit) return;
    onTabChange(next);
  }

  function handleKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>) {
    const next = nextTabForKey(effectiveTab, e.key);
    if (!next) return;
    e.preventDefault();
    if (next === 'edit' && !canEdit) return;
    onTabChange(next);
    tabRefs.current[next]?.focus();
  }

  return (
    <section aria-label="Content" className="flex flex-col gap-2">
      {/* Compact segmented control, left-aligned. The heading is dropped — the
          tabs are self-explanatory — but `aria-label="Content"` keeps the
          region named for assistive tech. `w-fit` hugs the two tabs rather than
          stretching into a full-width bar. */}
      <div
        role="tablist"
        aria-label="Content view"
        aria-orientation="horizontal"
        className="flex w-fit gap-0.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5"
      >
        {CONTENT_TABS.map((id) => {
          const selected = effectiveTab === id;
          const disabled = id === 'edit' && !canEdit;
          return (
            <button
              key={id}
              ref={(el) => {
                tabRefs.current[id] = el;
              }}
              type="button"
              role="tab"
              id={`content-tab-${id}`}
              aria-selected={selected}
              aria-controls={`content-panel-${id}`}
              // Announce the global single-letter shortcut so it is
              // discoverable to assistive tech — but only while the tab can
              // actually be activated, matching `shortcutTabForKey`, which
              // returns null for Edit on an archived memory.
              aria-keyshortcuts={disabled ? undefined : CONTENT_TAB_SHORTCUT_KEYS[id]}
              tabIndex={selected ? 0 : -1}
              disabled={disabled}
              onClick={() => selectTab(id)}
              onKeyDown={handleKeyDown}
              // Compact on desktop (≈28px) but a ≥44px tap target on mobile.
              className={[
                'flex min-h-11 items-center justify-center rounded-md px-3 py-1 text-xs font-medium transition-colors duration-150 md:min-h-7',
                selected
                  ? 'bg-[var(--color-bg-raised)] text-[var(--color-content-primary)] shadow-sm'
                  : 'text-[var(--color-content-tertiary)] hover:text-[var(--color-content-secondary)]',
                disabled ? 'cursor-not-allowed opacity-40' : '',
              ].join(' ')}
            >
              {CONTENT_TAB_LABELS[id]}
            </button>
          );
        })}
      </div>

      {effectiveTab === 'preview' ? (
        // Preview renders directly on the panel background — no card/border/inset.
        <div
          role="tabpanel"
          id="content-panel-preview"
          aria-labelledby="content-tab-preview"
          tabIndex={0}
          // The panel is focusable (it is the tablist's target), so it needs a
          // visible ring — `outline-none` alone would land a keyboard user here
          // invisibly, against packages/web/CLAUDE.md's visible-focus floor.
          className="rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
        >
          {jsonValue !== undefined ? <JsonViewer value={jsonValue} /> : <MarkdownPreview value={value} />}
        </div>
      ) : (
        <div role="tabpanel" id="content-panel-edit" aria-labelledby="content-tab-edit">
          <EditableField
            label="Content"
            hideLabel
            value={value}
            onChange={onChange}
            onEditEnd={onEditEnd}
            isEditing
            placeholder="Enter memory content…"
            minRows={6}
            error={error}
          />
        </div>
      )}
    </section>
  );
}

export function LessonDetailSheet({ lesson, onClose, onMutated, layout = 'auto', initialContentTab = DEFAULT_CONTENT_TAB }: LessonDetailSheetProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  // Non-modal master-detail focus model (WAI-ARIA): the panel is an OBSERVER
  // of list selection, not a focus-stealing dialog, on the desktop drawer —
  // the list keeps keyboard ownership so ArrowUp/Down keeps working right
  // after a click opens the panel. `previouslyFocused` remembers the list
  // item that was focused at the moment THIS lesson became the open one
  // (updated on every open/switch below, via the `shownLessonIdRef` effect) —
  // both a click and R2's arrow-nav already leave focus there natively, so
  // this doesn't reach into LoreExplorer's DOM, it just remembers what was
  // already focused. Used to: (a) skip the open-focus steal for the drawer,
  // (b) return focus there on Escape/close. Mirrors `ConfirmDialog`'s
  // `previouslyFocused` pattern, generalized to "switch" as well as "open".
  const previouslyFocused = useRef<HTMLElement | null>(null);
  // Content view: Preview (rendered markdown, default) vs Edit (raw textarea).
  const [contentTab, setContentTab] = useState<ContentTab>(initialContentTab);
  const queryClient = useQueryClient();
  const router = useRouter();

  // R3: filter state lives entirely in the URL (`?filters=`/`?scope=`), and
  // this panel is rendered globally by `MemorySidebarProvider`, outside the
  // Explorer's own state. So it reads the SAME URL params the Explorer does
  // (mirroring `LoreExplorer.tsx`'s own `useUrlState` calls exactly — options
  // included, so a filter written from here is a Back-button step just like one
  // from the menu — and legacy `?tags=`/`?owner=` too, so a value toggled from
  // here folds in whatever a shared legacy link already selected).
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [scopeParam, setScopeParam] = useUrlState<string | null>('scope', null, { cleanOnPathname: '/lore' });
  const [rawFilters, setRawFilters] = useUrlState<Filter[] | null>('filters', null, {
    cleanOnPathname: '/lore',
    navigationMode: 'push',
  });
  const [legacyTags] = useUrlState<string[]>('tags', NO_TAGS, { cleanOnPathname: '/lore' });
  const [legacyOwner] = useUrlState<unknown>('owner', 'all', { cleanOnPathname: '/lore' });
  // The COMMITTED search, mirroring `LoreExplorer`'s own non-debounced read of
  // the same param — the apply is a full navigation, so an unforwarded `?q=`
  // clears a search the reader never touched.
  const [searchParam] = useUrlState<string>('q', '', { cleanOnPathname: '/lore' });
  const resolvedFilters = useMemo(
    () => resolveFilters(rawFilters, legacyTags, legacyOwner),
    [rawFilters, legacyTags, legacyOwner],
  );

  function handleApplyFilterTarget(target: MetadataFilterTarget, polarity: FilterPolarity = 'include') {
    const current = {
      filters: resolvedFilters,
      scope: scopeParam,
      // `?lesson=`/`?memoryId=` are opaque pass-through strings —
      // `searchParams.get` already decodes them, matching what
      // `applyMetadataFilterHref` expects (see its own docblock).
      lesson: searchParams.get('lesson'),
      memoryId: searchParams.get('memoryId'),
      q: searchParam,
      legacyTags,
      legacyOwner,
    };

    // On the Explorer itself, write the one param that changes through the
    // same URL state the Explorer reads. `useUrlState` shares a pending write
    // across every instance of the key, so the pill, the list query and this
    // panel all update at once instead of after the navigation's server round
    // trip — and every other param in the URL (sort, retention, the open
    // lesson) is left exactly as it was.
    if (isPathnameAllowed(pathname, '/lore')) {
      const next = nextMetadataFilterState(current, target, polarity);
      if (target.kind === 'scope') setScopeParam(next.scope);
      else setRawFilters(next.filters);
      return;
    }

    // Anywhere else the panel can be open, applying a filter means going to the
    // Explorer, so it is a real navigation to the `/lore` link it builds.
    router.push(applyMetadataFilterHref(current, target, polarity));
  }

  // Wraps a metadata row's VALUE in the hover-reveal filter in / filter out
  // affordance when a target exists for it, else renders the bare value — the
  // one shape every metadata row below shares, so a fifth filterable field
  // costs one call site rather than a fifth copy of this ternary. Also carries
  // the passive "already filtered in / out" cue (`metaValueFilterState`),
  // computed against the SAME `resolvedFilters`/`scopeParam` the Explorer's own
  // filter bar reads — this panel has no separate notion of "applied". The
  // scope has no "out" (there is no "every scope but this one" filter), so its
  // flyout offers filter in alone.
  function metaFilterValue(
    target: MetadataFilterTarget | undefined,
    subject: string,
    value: ReactNode,
  ): ReactNode {
    if (!target) return value;
    return (
      <FilterableMetaValue
        subject={subject}
        onFilterIn={() => handleApplyFilterTarget(target, 'include')}
        onFilterOut={target.kind === 'filter' ? () => handleApplyFilterTarget(target, 'exclude') : undefined}
        state={metaValueFilterState(target, resolvedFilters, scopeParam)}
      >
        {value}
      </FilterableMetaValue>
    );
  }

  // Same filter-state read, keyed by field directly rather than a precomputed
  // target — used by the two callers below (`TagsField`, `MemoryOrigin`) that
  // build their own per-row targets internally instead of going through
  // `metadataFilterTargets`.
  function fieldValueFilterState(field: FilterField, value: string): FilterPolarity | null {
    return valuePolarity(resolvedFilters, field, value);
  }

  // The applicable filter/scope targets for THIS lesson's metadata — computed
  // once from the single source of truth (`metadataFilterTargets`) rather than
  // re-deriving field mappings at each row below. `scopeTarget` covers both
  // the header's `ScopeBadge` chip and the scope-derived "Repo" row: both mean
  // "narrow to this scope" (Decision D2), so they share one target.
  const metadataTargets = useMemo(
    () => (lesson ? metadataFilterTargets(lesson) : []),
    [lesson],
  );
  const scopeTarget = metadataTargets.find((t) => t.kind === 'scope');
  const kindTarget = metadataTargets.find((t) => t.kind === 'filter' && t.field === 'kind');
  const hostTarget = metadataTargets.find((t) => t.kind === 'filter' && t.field === 'host');
  const agentTarget = metadataTargets.find((t) => t.kind === 'filter' && t.field === 'agent');
  const triggerTarget = metadataTargets.find((t) => t.kind === 'filter' && t.field === 'trigger');
  // Below `md` the panel is a bottom sheet; at/above it a right-side drawer.
  // `useIsMobile` shares one matchMedia listener across all consumers. An
  // explicit `layout` overrides the breakpoint (Storybook).
  const belowMd = useIsMobile();
  const isSheet = layout === 'sheet' || (layout === 'auto' && belowMd);
  const dragControls = useDragControls();
  // The desktop drawer's width: a per-browser preference stored as a fraction of
  // the viewport, rendered through a CSS `clamp()` whose bounds also follow the
  // viewport (`lib/lesson-panel-width.ts`). Unresolved or absent both mean the
  // default width — unlike a disclosure, there is no "neutral" width to hold
  // while the store is unread, and the default is the panel's historical 512px
  // (lifted by the 15vw floor only on screens wider than ~3413px).
  const panelWidthPref = usePersistedPreference(PREFERENCE_KEYS.lessonPanelWidth);
  const panelWidthFraction = parseFractionPreference(panelWidthPref.raw);
  const { write: writePanelWidth } = panelWidthPref;
  const handlePanelWidthCommit = useCallback(
    ({ fraction, source, viewportPercent }: PanelWidthChange) => {
      // `''` is the store's "nothing stored", so a reset goes back to the default
      // in this tab and, through the `storage` event, in every other one.
      writePanelWidth(fraction === null ? '' : serializeFractionPreference(fraction));
      track({ name: 'lore.memory_panel_resized', source, viewportPercent });
    },
    [writePanelWidth],
  );
  const archiveMutation = useArchiveLesson();
  const restoreMutation = useRestoreLesson();
  const isPending = archiveMutation.isPending || restoreMutation.isPending;

  const isArchived = Boolean(lesson?.archived_at);

  const [memberCount, setMemberCount] = useState<number | null>(null);
  const [updatedByHandle, setUpdatedByHandle] = useState<string | null>(null);

  // Org-owned lore: resolve "Visible to N members" and, where resolvable, the
  // last-updated-by author's real GitHub handle from the single Phase 4
  // identity RPC (`lorekit_org_members_list`, via `listMemberIdentities`). The
  // member count is just that list's length — no separate `listMembers`
  // round-trip. Falls back to a generic "a team member" when the author can't
  // be resolved (e.g. they've since left the org) — never fabricates a handle.
  useEffect(() => {
    const org = lesson?.org;
    if (!org) {
      setMemberCount(null);
      setUpdatedByHandle(null);
      return undefined;
    }
    let cancelled = false;
    const updatedBy = lesson?.updated_by ?? null;
    (async () => {
      const identities = await listMemberIdentities(org.id);
      if (cancelled) return;
      setMemberCount(identities.length);
      const author = updatedBy ? identities.find((i) => i.user_id === updatedBy) : undefined;
      setUpdatedByHandle(author?.handle ?? null);
    })();
    return () => {
      cancelled = true;
    };
    // Depend on the stable identifying fields (org id, updated_by), not the
    // whole `lesson` object, so this doesn't re-fetch on every unrelated
    // field change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lesson?.org?.id, lesson?.updated_by]);

  // Derive default form values from the current lesson. Changing lesson (user
  // opens a different entry) resets the form automatically inside useEditableForm.
  const defaultValues = useMemo<LessonFormValues>(
    () => ({
      value: lesson?.value ?? '',
      tags: lesson?.tags ?? [],
      // Show remaining days on load (e.g. "30d"), or "" when there is no TTL.
      ttlInput: lesson?.expires_at ? formatRemainingTtl(lesson.expires_at) : '',
    }),
    // Deliberately key on lesson identity (scope + key) so that opening the same
    // lesson again after a save does not reset the form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lesson?.scope, lesson?.key, lesson?.value, lesson?.tags, lesson?.expires_at],
  );

  const editForm = useEditableForm<LessonFormValues>({
    defaultValues,
    onSave: async (data) => {
      if (!lesson) return 'No memory selected';
      // Only update the TTL when the user actually changed the input from its
      // initial value — avoids nudging the expiry timestamp on every save.
      const initialTtlInput = lesson.expires_at ? formatRemainingTtl(lesson.expires_at) : '';
      // WHICH of the three editable fields moved. The panel saves all three in
      // one form, so without this every save is the same undifferentiated
      // event — and "people only ever re-tag" and "people rewrite bodies" ask
      // for very different products. Computed against the loaded lesson, so it
      // is the diff the user actually made; no field VALUE is recorded.
      const changed = {
        changedValue: data.value !== (lesson.value ?? ''),
        changedTags: !sameTags(data.tags, lesson.tags ?? []),
        changedTtl: data.ttlInput !== initialTtlInput,
      };
      let ttlDays: number | null = null;
      let clearTtl = false;
      if (data.ttlInput !== initialTtlInput) {
        const parsed = parseTtlInput(data.ttlInput);
        if (parsed.error) {
          track({ name: 'lore.memory_edit', action: 'save', outcome: 'error', ...changed });
          return parsed.error;
        }
        ttlDays = parsed.ttlDays;
        clearTtl = parsed.clearTtl;
      }
      const result = await updateLesson(lesson.scope, lesson.key, {
        value: data.value,
        tags: data.tags,
        ttl_days: ttlDays,
        clear_ttl: clearTtl,
      });
      if (result.error) {
        track({ name: 'lore.memory_edit', action: 'save', outcome: 'error', ...changed });
        return result.error;
      }
      track({ name: 'lore.memory_edit', action: 'save', outcome: 'success', ...changed });
      // Keep the sidebar open — the user may want to keep reading or editing.
      // Invalidate the list caches so the updated value/tags appear behind the
      // panel without requiring a page refresh. `lore-facets` is included
      // because an edit can add or remove a label, which changes the filter
      // menu's catalog and its per-value counts; without this they stay stale
      // for the 90s staleTime.
      void queryClient.invalidateQueries({ queryKey: ['memories'] });
      void queryClient.invalidateQueries({ queryKey: ['lore'] });
      void queryClient.invalidateQueries({ queryKey: ['lore-facets'] });
      toast.success('Memory saved', { description: lesson.key });
    },
    // Escape-while-dirty and the Discard button both land here (see
    // `useEditableForm`), so one hook covers both ways of throwing an edit away.
    onDiscard: () => track({ name: 'lore.memory_edit', action: 'discard' }),
    // After a successful save, return to the Preview tab so the user sees the
    // freshly-rendered saved markdown. Deliberately NOT reported as a tab
    // change: it is the app moving the tab, not the reader.
    onSaveSuccess: () => setContentTab(tabAfterSave()),
  });

  const { form, isSaving, saveError, isDirty, handleSubmit, discard } = editForm;

  // Identity of the open lesson (null while the panel is closed).
  const lessonId = lesson ? `${lesson.scope}\u0000${lesson.key}` : null;
  // Reset to Preview whenever a *different* lesson opens. The ref is seeded
  // with the mount-time identity so the first run is a no-op — otherwise this
  // effect would overwrite `initialContentTab` before paint.
  const shownLessonIdRef = useRef(lessonId);
  useEffect(() => {
    if (shownLessonIdRef.current === lessonId) return;
    shownLessonIdRef.current = lessonId;
    setContentTab(DEFAULT_CONTENT_TAB);
    // Remember whatever was focused at the moment of THIS open/switch — for a
    // click that's the clicked card's own button (native click-focus); for
    // R2's arrow-nav it's the card `handleListKeyDown` already called
    // `.focus()` on before this effect runs. Not captured on close
    // (`lessonId === null`) — there is nothing to remember returning to.
    if (lessonId !== null) previouslyFocused.current = document.activeElement as HTMLElement | null;
  }, [lessonId]);

  // Focus INTO the panel on open — MOBILE SHEET ONLY (modality-aware, mirrors
  // R1's backdrop gate). The sheet covers the list and is a true modal, so
  // moving focus in (and trapping it, via the Escape/close behavior below) is
  // the correct dialog pattern. The desktop drawer is deliberately NON-MODAL:
  // the list stays visible and clickable, and per WAI-ARIA's master-detail
  // pattern the list keeps keyboard ownership, so opening/switching the panel
  // must NOT steal focus away from the active list item — that is exactly
  // what broke ArrowUp/ArrowDown right after a click (the bug this fixes).
  // Entering the panel on desktop is a DELIBERATE action (Tab from the list).
  //
  // The delay lets the open animation start first, which means focus can
  // already be somewhere inside the panel by the time it fires (a fast click
  // straight into the Content textarea) — pulling it back to the close button
  // would swallow the keystrokes that follow. So this only ever moves focus
  // INTO the panel, never within it.
  useEffect(() => {
    if (lesson && isSheet) {
      const timer = setTimeout(() => {
        const close = closeRef.current;
        if (!close) return;
        const panel = close.closest('[role="dialog"]');
        if (panel?.contains(document.activeElement)) return;
        close.focus();
      }, 80);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [lesson, isSheet]);

  // Restore focus to the list on close — for BOTH presentations, standard
  // return-focus-to-trigger dialog hygiene (mirrors `ConfirmDialog`). Skipped
  // if the remembered element is no longer in the document (e.g. the list
  // re-rendered a shorter page while the panel was open).
  useEffect(() => {
    if (lesson !== null) return undefined;
    const target = previouslyFocused.current;
    previouslyFocused.current = null;
    if (target?.isConnected) target.focus();
    return undefined;
  }, [lesson]);

  // Escape — modality-aware (only when the form is clean; useEditableForm
  // captures Escape first when the form is dirty to trigger a discard).
  // Mobile sheet: a genuine modal, so Escape closes it directly (focus then
  // returns to the list via the restore-on-close effect above).
  // Desktop drawer: non-modal, so Escape is a two-step "back out" rather than
  // an immediate close — least-surprising for a panel the user can still see
  // and click around: the FIRST Escape (focus is inside the panel, e.g. the
  // user tabbed in to edit) returns focus to the active list item WITHOUT
  // closing, so a reader can glance back at the list without losing their
  // place in the panel's content; a SECOND Escape (focus is now back in the
  // list, or was already there — an arrow-nav user never left it) closes.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape' || !lesson || isDirty) return;
      if (!isSheet) {
        const panel = closeRef.current?.closest('[role="dialog"]');
        const focusInsidePanel = panel ? panel.contains(document.activeElement) : false;
        if (focusInsidePanel && previouslyFocused.current?.isConnected) {
          e.preventDefault();
          previouslyFocused.current.focus();
          return;
        }
      }
      onClose();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [lesson, onClose, isDirty, isSheet]);

  // Global P / E shortcuts switch the Content tab — but never while focus is in
  // a form field (so typing "p"/"e" into the textarea, tags or expiry input is
  // untouched) and never with a command modifier held (`shortcutTabForKey`).
  useEffect(() => {
    if (!lesson) return undefined;
    function onKeyDown(e: KeyboardEvent) {
      // `isTypingTarget` (lib/lesson-list-nav.ts) is the ONE canonical home
      // for "is focus in a form field" — the Explorer's arrow-key list
      // navigation (R2) needs the identical check, so this delegates rather
      // than keeping a second inline copy that could drift from it.
      const inFormField = isTypingTarget(document.activeElement);
      const hasModifier = e.metaKey || e.ctrlKey || e.altKey;
      const next = shortcutTabForKey(e.key, { hasModifier, inFormField, canEdit: !isArchived });
      if (!next) return;
      e.preventDefault();
      // `shortcut`, not `click`: whether the single-letter accelerators are
      // discovered at all is the question this attribute exists to answer.
      track({ name: 'lore.memory_content_tab', tab: next, source: 'shortcut' });
      setContentTab(next);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [lesson, isArchived]);

  function handleArchive() {
    if (!lesson) return;
    const { scope, key } = lesson;
    // An org record is named with its org, so your own record of the same key
    // is left alone (and a kept-personal key still reaches the org's).
    const org = lesson.org?.slug;
    if (isArchived) {
      restoreMutation.mutate({ scope, key, org }, {
        onSuccess: (result) => {
          if (result.error) {
            track({ name: 'lore.memory_archive_toggled', action: 'restore', outcome: 'error' });
            toast.error('Failed to restore', { description: result.error });
            return;
          }
          track({ name: 'lore.memory_archive_toggled', action: 'restore', outcome: 'success' });
          toast.success('Memory restored', { description: key });
          // `onMutated` closes the panel (see its docblock) — it is the one
          // close on this path, and it is the one that carries the accurate
          // `mutated` reason.
          onMutated?.();
        },
        // A REJECTED mutation (offline, 5xx) never reaches `onSuccess`, so
        // without this the one failure mode that leaves no toast either also
        // left no telemetry — the outcome was unobservable from both ends.
        onError: () =>
          track({ name: 'lore.memory_archive_toggled', action: 'restore', outcome: 'error' }),
      });
    } else {
      archiveMutation.mutate({ scope, key, org }, {
        onSuccess: (result) => {
          if (result.error) {
            track({ name: 'lore.memory_archive_toggled', action: 'archive', outcome: 'error' });
            toast.error('Failed to archive', { description: result.error });
            return;
          }
          track({ name: 'lore.memory_archive_toggled', action: 'archive', outcome: 'success' });
          toast.success('Memory archived', { description: key });
          // Same as the restore branch above: one close, one reason.
          onMutated?.();
        },
        onError: () =>
          track({ name: 'lore.memory_archive_toggled', action: 'archive', outcome: 'error' }),
      });
    }
  }

  return (
    <AnimatePresence>
      {lesson && (
        <>
          {/* Backdrop — MOBILE SHEET ONLY (R1). A bottom sheet without a scrim
              is a broken pattern (it covers the list behind it anyway), but the
              desktop drawer is deliberately non-modal: the list stays visible
              AND clickable behind it, so clicking a different row swaps the
              open memory without closing the panel first. */}
          {isSheet && (
            <motion.div
              key="backdrop"
              data-testid="lesson-sheet-backdrop"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm"
              onClick={onClose}
              aria-hidden
            />
          )}

          {/* Panel — a right-side drawer on desktop, a native-style bottom sheet
              on mobile (same convention as the Explorer's filters; the sheet
              geometry + drag-to-close reuse `shouldDismissSheet`, but the panel
              hosts a pinned footer, which the single-scroll `BottomSheet` body
              can't, so it adopts the geometry directly rather than nesting). */}
          <motion.aside
            key="panel"
            drag={isSheet ? 'y' : false}
            dragControls={dragControls}
            dragListener={false}
            dragConstraints={{ top: 0, bottom: 0 }}
            dragElastic={{ top: 0, bottom: 0.7 }}
            onDragEnd={
              isSheet
                ? (_e, info) => {
                    if (shouldDismissSheet({ offsetY: info.offset.y, velocityY: info.velocity.y })) {
                      onClose();
                    }
                  }
                : undefined
            }
            initial={isSheet ? { y: '100%' } : { x: '100%', opacity: 0 }}
            animate={isSheet ? { y: 0 } : { x: 0, opacity: 1 }}
            exit={isSheet ? { y: '100%' } : { x: '100%', opacity: 0 }}
            transition={
              isSheet
                ? { type: 'spring', damping: 34, stiffness: 340 }
                : { duration: 0.25, ease: [0.16, 1, 0.3, 1] }
            }
            className={[
              'fixed z-50 flex flex-col bg-[var(--color-bg-raised)] shadow-2xl',
              isSheet
                ? 'inset-x-0 bottom-0 max-h-[90vh] rounded-t-2xl border-t border-[var(--color-border)] pb-[env(safe-area-inset-bottom)]'
                : 'inset-y-0 right-0 max-w-full border-l border-[var(--color-border)]',
            ].join(' ')}
            // The drawer's width is inline because its bounds are viewport-
            // relative and the preferred value is the reader's — see
            // `panelWidthCss`. The sheet spans the screen and has no width.
            // `max-w-full` is inert against the viewport (70vw is the cap) but
            // keeps the drawer inside a NARROWER containing block, which `vw`
            // cannot see — a transformed frame, like the stories' device frames.
            style={isSheet ? undefined : { width: panelWidthCss(panelWidthFraction) }}
            role="dialog"
            // Only the mobile sheet is modal — see the backdrop above (R1).
            // `undefined` (not `false`) omits the attribute entirely for the
            // drawer, matching how `aria-modal` is conventionally absent
            // rather than explicitly false on a non-modal dialog.
            aria-modal={isSheet ? true : undefined}
            aria-label="Memory detail"
            // Static id — exactly one instance of this panel ever renders
            // (globally, via `MemorySidebarProvider`) — so the list can point
            // `aria-controls` at it (see `LoreExplorer.tsx`'s results list),
            // announcing that selecting a row updates this panel.
            id="lesson-detail-panel"
          >
            {/* Resize edge — desktop drawer only. Drag the left edge (or focus it
                and use the arrow keys) to change the width; double-click resets. */}
            {!isSheet && (
              <LessonPanelResizeHandle
                fraction={panelWidthFraction}
                onCommit={handlePanelWidthCommit}
              />
            )}

            {/* Drag handle — bottom sheet only. Grabbing it starts the drag; the
                body scrolls independently (dragListener is off). */}
            {isSheet && (
              <div
                data-testid="lesson-sheet-drag-handle"
                onPointerDown={(e) => dragControls.start(e)}
                className="flex shrink-0 cursor-grab touch-none justify-center pb-1 pt-2.5 active:cursor-grabbing"
              >
                <span aria-hidden className="h-1 w-9 rounded-full bg-[var(--color-border)]" />
              </div>
            )}

            {/* Header */}
            <div className="flex items-start justify-between gap-3 border-b border-[var(--color-border)] p-5">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  {metaFilterValue(
                    scopeTarget,
                    `scope "${lesson.scope}"`,
                    <ScopeBadge scope={lesson.scope} type={lesson.scope_type} showPath linkRepo />,
                  )}
                  <OwnershipBadge org={lesson.org} />
                  {isArchived && (
                    <span className="rounded-full bg-[var(--color-bg-elevated)] px-2 py-0.5 text-xs text-[var(--color-content-tertiary)]">
                      archived
                    </span>
                  )}
                  {isDirty && (
                    <motion.span
                      key="unsaved-badge"
                      initial={{ opacity: 0, scale: 0.85 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.85 }}
                      transition={{ duration: 0.15 }}
                      className="rounded-full bg-[var(--color-accent-subtle)] border border-[var(--color-accent-glow)] px-2 py-0.5 text-xs text-[var(--color-accent)]"
                      aria-live="polite"
                    >
                      unsaved
                    </motion.span>
                  )}
                </div>
                <code className="font-mono text-sm font-medium text-[var(--color-content-primary)]">
                  {lesson.key}
                </code>
              </div>
              <IconButton
                ref={closeRef}
                variant="ghost"
                size="lg"
                icon={<X className="size-4" />}
                label="Close detail panel"
                analyticsId="lesson-detail.close"
                onClick={onClose}
              />
            </div>

            {/* Body — scrollable */}
            <form
              onSubmit={handleSubmit}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
              aria-label="Edit memory"
            >
              {/* `min-h-0` is load-bearing: without it a flex child's default
                  `min-height:auto` refuses to shrink below its content, so
                  `overflow-y-auto` never engages and a tall memory overflows the
                  sheet's `max-h-[90vh]` (clipping the content and pushing the
                  pinned footer off-screen) instead of scrolling inside it. */}
              <div className="group flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-5">
                {/* Content — Preview (rendered markdown) / Edit (raw textarea) */}
                <Controller
                  name="value"
                  control={form.control}
                  rules={{ required: 'Content is required', minLength: { value: 1, message: 'Content cannot be empty' } }}
                  render={({ field, fieldState }) => (
                    <ContentSection
                      tab={contentTab}
                      onTabChange={(next) => {
                        // Direct manipulation of the tablist — a pointer click
                        // or its arrow keys. The GLOBAL P/E accelerators report
                        // `shortcut` from their own handler above.
                        track({ name: 'lore.memory_content_tab', tab: next, source: 'click' });
                        setContentTab(next);
                      }}
                      canEdit={!isArchived}
                      value={field.value}
                      onChange={field.onChange}
                      onEditEnd={field.onBlur}
                      error={fieldState.error?.message}
                    />
                  )}
                />

                {/* Tags — editable */}
                <Controller
                  name="tags"
                  control={form.control}
                  render={({ field }) => (
                    <TagsField
                      label="Tags"
                      tags={field.value}
                      onChange={field.onChange}
                      editable={!isArchived}
                      onTagFilter={(tag, polarity) =>
                        handleApplyFilterTarget(
                          {
                            kind: 'filter',
                            field: 'label',
                            value: tag,
                            label: `Filter by label "${tag}"`,
                          },
                          polarity,
                        )
                      }
                      tagFilterState={(tag) => fieldValueFilterState('label', tag)}
                    />
                  )}
                />

                {/* Metadata — read-only */}
                <section aria-label="Metadata">
                  <h2 className="mb-3 text-xs font-medium uppercase tracking-wide text-[var(--color-content-tertiary)]">
                    Metadata
                  </h2>
                  {(() => {
                    const repoUrl = scopeRepoUrl(lesson.scope);
                    const repoDisplay = lesson.scope.replace(/^(repo|branch)::/, '');
                    const hasOrigin = originLinks(lesson, lesson.scope).length > 0;
                    // Grouped into related clusters (ownership · source ·
                    // timeline · location & provenance) separated by a larger
                    // gap so the list is scannable. Each group renders only
                    // when it has at least one row, so an empty group never
                    // leaves a stray gap.
                    // The `<dl>` gap gives the intra-cluster rhythm; the first
                    // row of every cluster after the first adds a top margin
                    // (`mt-2`) so clusters read as grouped WITHOUT a second
                    // `<div>` nesting layer — every `<dt>`/`<dd>` pair stays a
                    // direct `dl > div` child, which the HTML `dl` content model
                    // requires (a `<div>` that wraps more `<div>`s drops the
                    // term/definition semantics for assistive tech).
                    const clusterStart = 'mt-2';
                    return (
                      <dl className="flex flex-col gap-2">
                        {/* Ownership (org-owned lore only) — Owner,
                            last-updated-by author, and "Visible to N members",
                            resolved from the Phase 4 identity RPC above.
                            First cluster: no top margin. */}
                        {lesson.org && (
                          <>
                            <div className="flex items-center gap-2 text-xs">
                              <Users className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                              <dt className="text-[var(--color-content-tertiary)]">Owner</dt>
                              <dd className="ml-auto font-medium text-[var(--color-content-secondary)]">
                                {lesson.org.name}
                              </dd>
                            </div>
                            <div className="flex items-center gap-2 text-xs">
                              <UserCircle className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                              <dt className="text-[var(--color-content-tertiary)]">Last updated by</dt>
                              <dd className="ml-auto text-[var(--color-content-secondary)]">
                                {updatedByHandle ? `@${updatedByHandle}` : 'a team member'}
                              </dd>
                            </div>
                            {memberCount !== null && (
                              <div className="flex items-center gap-2 text-xs">
                                <Users className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                <dt className="text-[var(--color-content-tertiary)]">Visible to</dt>
                                <dd className="ml-auto text-[var(--color-content-secondary)]">
                                  {memberCount} {memberCount === 1 ? 'member' : 'members'}
                                </dd>
                              </div>
                            )}
                          </>
                        )}

                        {/* Source — the memory's taxonomy (kind/host), which
                            agent recorded it, what triggered it, and how many
                            times it has recurred. Every field is nullable: a
                            row written before migration 00048/00056 (or
                            00059 for recurrence) carries fewer of them, and
                            `lessonFromMemoryEntry` has already reused the
                            shared `inferKindHost` to backfill kind/host from
                            the legacy `loop::<host>-lessons` tag where
                            possible, so this section never re-parses tags
                            itself. First row present starts a new cluster
                            only when Ownership rendered above it. */}
                        {(lesson.kind || lesson.host || lesson.source_agent || lesson.trigger || lesson.seen_count != null || lesson.read_count != null || lesson.last_opened_at !== undefined) && (
                          <>
                            {lesson.kind && (
                              <div className={`flex items-center gap-2 text-xs ${lesson.org ? clusterStart : ''}`}>
                                <Layers className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                <dt className="text-[var(--color-content-tertiary)]">Kind</dt>
                                <dd className="ml-auto font-mono text-[var(--color-content-secondary)]">
                                  {metaFilterValue(kindTarget, `kind "${lesson.kind}"`, lesson.kind)}
                                </dd>
                              </div>
                            )}
                            {lesson.host && (
                              <div className={`flex items-center gap-2 text-xs ${lesson.org && !lesson.kind ? clusterStart : ''}`}>
                                <Cpu className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                <dt className="text-[var(--color-content-tertiary)]">Host</dt>
                                <dd className="ml-auto font-mono text-[var(--color-content-secondary)]">
                                  {metaFilterValue(hostTarget, `host "${lesson.host}"`, lesson.host)}
                                </dd>
                              </div>
                            )}
                            {lesson.source_agent && (
                              <div className={`flex items-center gap-2 text-xs ${lesson.org && !lesson.kind && !lesson.host ? clusterStart : ''}`}>
                                <Bot className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                <dt className="text-[var(--color-content-tertiary)]">Source agent</dt>
                                <dd className="ml-auto font-mono text-[var(--color-content-secondary)]">
                                  {metaFilterValue(
                                    agentTarget,
                                    `agent "${lesson.source_agent}"`,
                                    lesson.source_agent,
                                  )}
                                </dd>
                              </div>
                            )}
                            {lesson.trigger && (
                              <div className={`flex items-center gap-2 text-xs ${lesson.org && !lesson.kind && !lesson.host && !lesson.source_agent ? clusterStart : ''}`}>
                                <Zap className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                <dt className="text-[var(--color-content-tertiary)]">Trigger</dt>
                                <dd className="ml-auto font-mono text-[var(--color-content-secondary)]">
                                  {metaFilterValue(triggerTarget, `trigger "${lesson.trigger}"`, lesson.trigger)}
                                </dd>
                              </div>
                            )}
                            {(() => {
                              const seenCount = lesson.seen_count;
                              if (seenCount == null) return null;
                              const eligibleForPromotion = seenCount >= PROMOTION_SEEN_COUNT_THRESHOLD;
                              return (
                                <div
                                  className={`flex items-center gap-2 text-xs ${
                                    lesson.org && !lesson.kind && !lesson.host && !lesson.source_agent && !lesson.trigger
                                      ? clusterStart
                                      : ''
                                  }`}
                                >
                                  <Repeat className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                  <dt className="text-[var(--color-content-tertiary)]">Recurrence</dt>
                                  <dd className="ml-auto flex items-center gap-1.5">
                                    <span className="text-[var(--color-content-secondary)]">seen {seenCount}×</span>
                                    {eligibleForPromotion && (
                                      <Badge
                                        variant="amber"
                                        className="normal-case"
                                        title={`Recurred ${seenCount} times \u2014 LoreKit's own promotion gate (seen_count >= ${PROMOTION_SEEN_COUNT_THRESHOLD}) suggests hardening this into a permanent rule.`}
                                      >
                                        promote?
                                      </Badge>
                                    )}
                                  </dd>
                                </div>
                              );
                            })()}
                            {/* Delivered and Chosen are two rows, not one
                               "Consumption" number, because they answer
                               different questions and only their RATIO is
                               comparable between scopes. Delivered is a COST
                               (context spent every time the lesson rides along
                               in a list page); Chosen is UPTAKE. A `global`
                               lesson is delivered on every session and a
                               `branch` lesson almost never, so the raw
                               Delivered figure ranks scope breadth — which is
                               exactly why it is shown as a RATE here: nobody
                               can calibrate "1,417", everybody can calibrate
                               "4.2/day". */}
                            {(() => {
                              const readCount = lesson.read_count;
                              if (readCount == null) return null;
                              const verdict = lessonUtility(lesson);
                              return (
                                <div
                                  className={`flex items-center gap-2 text-xs ${
                                    lesson.org && !lesson.kind && !lesson.host && !lesson.source_agent && !lesson.trigger && lesson.seen_count == null
                                      ? clusterStart
                                      : ''
                                  }`}
                                >
                                  <BookOpenCheck className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                  <dt className="text-[var(--color-content-tertiary)]">Delivered</dt>
                                  <dd className="ml-auto">
                                    <Tooltip
                                      content="How many times this lesson was put in front of an agent — every read, including riding along in a bulk memory.list/.search page. It is a COST, not a compliment: each delivery spends context. Counts only SINCE per-memory tracking began, so a 0 means not read since then, not necessarily never."
                                      side="top"
                                      align="right"
                                    >
                                      <span className="text-[var(--color-content-secondary)]">
                                        {readCount === 0
                                          ? 'never delivered'
                                          : `${readCount.toLocaleString()}×${verdict ? ` · ${formatPerDay(verdict.deliveredPerDay)}` : ''}`}
                                      </span>
                                    </Tooltip>
                                  </dd>
                                </div>
                              );
                            })()}
                            {(() => {
                              const verdict = lessonUtility(lesson);
                              if (!verdict) return null;
                              return (
                                <div className="flex items-center gap-2 text-xs">
                                  <MousePointerClick className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                  <dt className="text-[var(--color-content-tertiary)]">Chosen</dt>
                                  <dd className="ml-auto flex items-center gap-1.5">
                                    <Tooltip
                                      content="How many times an agent DELIBERATELY fetched this exact lesson, and what share of its deliveries that is (pull-through). The ratio is the only figure here comparable between a global lesson and a branch one, because scope breadth appears in both halves and cancels. It measures SELECTION, not influence: a lesson injected at session start is already in context and never needs a second fetch."
                                      side="top"
                                      align="right"
                                    >
                                      <span className="text-[var(--color-content-secondary)]">
                                        {verdict.chosen === 0
                                          ? 'never chosen'
                                          : `${verdict.chosen.toLocaleString()}×${
                                              verdict.pullThrough === null
                                                ? ''
                                                : ` · ${formatPullThrough(verdict.pullThrough)} pull-through`
                                            }`}
                                      </span>
                                    </Tooltip>
                                    {/* The SAME chip the lesson card shows, so
                                       the verdict a reader scanned the list by
                                       and the verdict in the sheet cannot
                                       disagree — and there is one tone map, not
                                       two. */}
                                    <UtilityChip utility={verdict} />
                                  </dd>
                                </div>
                              );
                            })()}
                            {/* Cited sits under Chosen because it answers the
                               question Chosen cannot. Pull-through measures
                               SELECTION — it moves only on a deliberate fetch —
                               and a lesson injected at session start is already
                               in context and is applied without one. So the
                               ratio above under-counts the dominant delivery
                               path by construction, and this row is the only
                               place an agent gets to say "I used this."

                               Deliberately NOT shown as a rate or a share of
                               deliveries: citing is voluntary, so the
                               denominator would be fiction. A zero is captioned
                               as silence rather than as "never used", which is
                               the opposite reading of the two zeros above. */}
                            {(() => {
                              const citedCount = lesson.cited_count;
                              if (citedCount == null) return null;
                              return (
                                <div className="flex items-center gap-2 text-xs">
                                  <Quote className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                  <dt className="text-[var(--color-content-tertiary)]">Cited</dt>
                                  <dd className="ml-auto">
                                    <Tooltip
                                      content="How many times an agent explicitly credited this lesson when writing up what it learned — the only signal that distinguishes a lesson that was applied from one that was merely delivered. Citing is voluntary, so a 0 means nothing said so, not that the lesson went unused."
                                      side="top"
                                      align="right"
                                    >
                                      <span className="text-[var(--color-content-secondary)]">
                                        {citedCount === 0
                                          ? 'no agent has said so'
                                          : `credited ${citedCount.toLocaleString()}×${
                                              lesson.last_cited_at
                                                ? ` · last ${new Date(lesson.last_cited_at).toLocaleDateString()}`
                                                : ''
                                            }`}
                                      </span>
                                    </Tooltip>
                                  </dd>
                                </div>
                              );
                            })()}
                            {(() => {
                              const lastOpenedAt = lesson.last_opened_at;
                              if (lastOpenedAt === undefined) return null;
                              return (
                                <div
                                  className={`flex items-center gap-2 text-xs ${
                                    lesson.org &&
                                    !lesson.kind &&
                                    !lesson.host &&
                                    !lesson.source_agent &&
                                    !lesson.trigger &&
                                    lesson.seen_count == null &&
                                    lesson.read_count == null
                                      ? clusterStart
                                      : ''
                                  }`}
                                >
                                  <MousePointerClick className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                  <dt className="text-[var(--color-content-tertiary)]">Last agent open</dt>
                                  <dd className="ml-auto">
                                    <Tooltip
                                      content="When an agent last retrieved THIS lesson individually over MCP (memory.read) or the lorekit CLI (read/show) — the signal unseen_days retention filtering uses. A bulk memory.list/.search result and a human viewing this sheet do not count. Never opened: unseen_days counts from the created date instead, so a young lesson is not treated as long-unread."
                                      side="top"
                                      align="right"
                                    >
                                      <span className="text-[var(--color-content-secondary)]">
                                        {lastOpenedAt ? `opened ${new Date(lastOpenedAt).toLocaleDateString()}` : 'never opened by an agent'}
                                      </span>
                                    </Tooltip>
                                  </dd>
                                </div>
                              );
                            })()}
                           </>
                         )}

                         {/* Timeline — created / updated / expiry / archived.
                            Preceded by ownership and/or source, so the first row
                            always starts a new cluster. */}
                        <div
                          className={`flex items-center gap-2 text-xs ${
                            lesson.org || lesson.kind || lesson.host || lesson.source_agent || lesson.trigger || lesson.seen_count != null || lesson.read_count != null || lesson.last_opened_at !== undefined
                              ? clusterStart
                              : ''
                          }`}
                        >
                          <CalendarClock className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                          <dt className="text-[var(--color-content-tertiary)]">Created</dt>
                          <dd className="ml-auto text-[var(--color-content-secondary)]">
                            {new Date(lesson.created_at).toLocaleString()}
                          </dd>
                        </div>
                        <div className="flex items-center gap-2 text-xs">
                          <Clock className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                          <dt className="text-[var(--color-content-tertiary)]">Last updated</dt>
                          <dd className="ml-auto text-[var(--color-content-secondary)]">
                            {new Date(lesson.updated_at).toLocaleString()}
                          </dd>
                        </div>
                        {/* Expiry — editable TTL control */}
                        {!isArchived && (
                          <div className="flex items-start gap-2 text-xs">
                            <Timer className="size-3.5 shrink-0 mt-0.5 text-[var(--color-content-tertiary)]" aria-hidden />
                            <dt className="text-[var(--color-content-tertiary)] pt-0.5">Expires</dt>
                            <dd className="ml-auto">
                              <ExpiryControl
                                currentExpiresAt={lesson.expires_at}
                                form={form}
                                disabled={isSaving}
                              />
                            </dd>
                          </div>
                        )}
                        {isArchived && lesson.expires_at && (
                          <div className="flex items-center gap-2 text-xs">
                            <Timer className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                            <dt className="text-[var(--color-content-tertiary)]">Expires</dt>
                            <dd className="ml-auto text-[var(--color-content-secondary)]">
                              {new Date(lesson.expires_at) < new Date()
                                ? <span className="text-amber-400">Expired</span>
                                : new Date(lesson.expires_at).toLocaleString()}
                            </dd>
                          </div>
                        )}
                        {lesson.archived_at && (
                          <div className="flex items-center gap-2 text-xs">
                            <Archive className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                            <dt className="text-[var(--color-content-tertiary)]">Archived</dt>
                            <dd className="ml-auto text-[var(--color-content-secondary)]">
                              {new Date(lesson.archived_at).toLocaleString()}
                            </dd>
                          </div>
                        )}

                        {/* Location & provenance — the Repo the lesson APPLIES
                            to (derived from the scope) plus where it was
                            RECORDED FROM (the PR / branch / commit the agent was
                            working in, migration 00048). The scope is passed to
                            `MemoryOrigin`/`originLinks` so these rows COMPLEMENT
                            the Repo row instead of repeating it: an origin the
                            Repo row already links (same repo, or a `branch::`
                            scope's own branch) is dropped. Timeline always
                            precedes it, so the first row starts a new cluster.
                            `MemoryOrigin` returns bare `div > dt/dd` rows, which
                            land as direct `dl` children here. */}
                        {(repoUrl || hasOrigin) && (
                          <>
                            {repoUrl && (
                              <div className={`flex items-center gap-2 text-xs ${clusterStart}`}>
                                <Github className="size-3.5 shrink-0 text-[var(--color-content-tertiary)]" aria-hidden />
                                <dt className="text-[var(--color-content-tertiary)]">Repo</dt>
                                <dd className="ml-auto">
                                  {/* Derived from the SCOPE, so its affordance
                                      narrows by scope, not a `repo` filter
                                      (Decision D2) — the same target the
                                      header's ScopeBadge chip uses. */}
                                  {metaFilterValue(
                                    scopeTarget,
                                    `scope "${lesson.scope}"`,
                                    <a
                                      href={repoUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="font-mono text-[var(--color-content-secondary)] hover:text-[var(--color-accent)] hover:underline transition-colors duration-150"
                                    >
                                      {repoDisplay}
                                    </a>,
                                  )}
                                </dd>
                              </div>
                            )}
                            {/* `MemoryOrigin` returns a Fragment of bare
                                `div > dt/dd` rows, so it renders straight into
                                the `<dl>` as direct children — no wrapper, which
                                would push its pairs two levels below the `<dl>`
                                and break the `dl` content model. When there is a
                                Repo row it already carries the cluster's top
                                margin; when there isn't, the intra-cluster
                                `gap-2` still visually separates these rows from
                                the timeline above. */}
                            <MemoryOrigin
                              origin={lesson}
                              scope={lesson.scope}
                              onFilterOrigin={(field, value, polarity) =>
                                handleApplyFilterTarget(
                                  {
                                    kind: 'filter',
                                    field,
                                    value,
                                    label: `Filter by ${field} "${value}"`,
                                  },
                                  polarity,
                                )
                              }
                              valueFilterState={fieldValueFilterState}
                            />
                          </>
                        )}
                      </dl>
                    );
                  })()}
                </section>

                {/* Connections — flag-gated (`memory-graph`); renders nothing when off. */}
                <MemoryConnections lesson={lesson} />
              </div>

              {/* Sticky footer — archive action + save/discard bar */}
              <div className="shrink-0">
                {/* Archive / restore button */}
                <div className="border-t border-[var(--color-border)] p-4">
                  <Button
                    variant="secondary"
                    size="md"
                    fullWidth
                    leftIcon={isArchived ? <RotateCcw className="size-4" /> : <Archive className="size-4" />}
                    disabled={isPending || isSaving}
                    aria-busy={isPending}
                    analyticsId="lesson-detail.archive-toggle"
                    onClick={handleArchive}
                  >
                    {isArchived ? (isPending ? 'Restoring…' : 'Restore') : isPending ? 'Archiving…' : 'Archive'}
                  </Button>
                </div>

                {/* Animated save/discard bar — appears only when form is dirty */}
                <FormActionBar
                  isDirty={isDirty && !isArchived}
                  isSaving={isSaving}
                  saveError={saveError}
                  onSave={handleSubmit}
                  onDiscard={discard}
                />
              </div>
            </form>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
