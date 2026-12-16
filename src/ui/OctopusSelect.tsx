import * as React from 'react';
import { createPortal } from 'react-dom';

export interface OctopusSelectOption {
  value: string;
  label: string;
  detail?: string | undefined;
  group?: string | undefined;
  disabled?: boolean | undefined;
}

export type OctopusSelectVariant = 'form' | 'inline' | 'compact' | 'pill';
export type OctopusSelectAlign = 'start' | 'end';

export interface OctopusSelectProps {
  options: readonly OctopusSelectOption[];
  value?: string | undefined;
  defaultValue?: string | undefined;
  onChange?: ((value: string) => void) | undefined;
  placeholder?: string | undefined;
  name?: string | undefined;
  id?: string | undefined;
  disabled?: boolean | undefined;
  variant?: OctopusSelectVariant | undefined;
  size?: 'sm' | 'md' | undefined;
  align?: OctopusSelectAlign | undefined;
  searchable?: boolean | 'auto' | undefined;
  searchPlaceholder?: string | undefined;
  /** Show a group filter alongside search. */
  allGroupsLabel?: string | undefined;
  missingLabel?: string | undefined;
  emptyText?: string | undefined;
  minMenuWidth?: number | undefined;
  maxMenuWidth?: number | undefined;
  className?: string | undefined;
  menuClassName?: string | undefined;
  style?: React.CSSProperties | undefined;
  triggerRef?: React.Ref<HTMLButtonElement> | undefined;
  title?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-labelledby'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | 'true' | 'false' | undefined;
  'aria-required'?: boolean | 'true' | 'false' | undefined;
  showDetailInTrigger?: boolean | undefined;
  invalid?: boolean | undefined;
}

export interface RectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface PopoverPosition {
  placement: 'bottom' | 'top';
  left: number;
  top?: number | undefined;
  bottom?: number | undefined;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
}

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 5;
const DEFAULT_MAX_MENU_HEIGHT = 312;
const DEFAULT_MIN_MENU_WIDTH = 160;
const DEFAULT_MAX_MENU_WIDTH = 380;

export function computeSelectPopoverPosition(
  triggerRect: RectLike,
  viewport: { width: number; height: number },
  options?: {
    preferredMinWidth?: number | undefined;
    preferredMaxWidth?: number | undefined;
    estimatedHeight?: number | undefined;
    align?: OctopusSelectAlign | undefined;
  },
): PopoverPosition {
  const align = options?.align ?? 'start';
  const maxWidth = Math.max(
    120,
    Math.min(options?.preferredMaxWidth ?? DEFAULT_MAX_MENU_WIDTH, viewport.width - VIEWPORT_MARGIN * 2),
  );
  const minWidth = Math.min(
    maxWidth,
    Math.max(triggerRect.width, options?.preferredMinWidth ?? DEFAULT_MIN_MENU_WIDTH),
  );
  const spaceBelow = Math.max(0, viewport.height - triggerRect.bottom - MENU_GAP - VIEWPORT_MARGIN);
  const spaceAbove = Math.max(0, triggerRect.top - MENU_GAP - VIEWPORT_MARGIN);
  const desired = Math.min(options?.estimatedHeight ?? 260, DEFAULT_MAX_MENU_HEIGHT);
  const placement: 'bottom' | 'top' = spaceBelow < Math.min(desired, 220) && spaceAbove > spaceBelow ? 'top' : 'bottom';
  const availableVertical = placement === 'bottom' ? spaceBelow : spaceAbove;
  const maxHeight = Math.max(112, Math.min(DEFAULT_MAX_MENU_HEIGHT, Math.floor(availableVertical)));

  const rawLeft = align === 'end' ? triggerRect.right - minWidth : triggerRect.left;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - minWidth - VIEWPORT_MARGIN);
  const left = Math.round(Math.min(Math.max(VIEWPORT_MARGIN, rawLeft), maxLeft));

  if (placement === 'top') {
    return {
      placement,
      left,
      bottom: Math.round(Math.max(VIEWPORT_MARGIN, viewport.height - triggerRect.top + MENU_GAP)),
      minWidth: Math.round(minWidth),
      maxWidth: Math.round(maxWidth),
      maxHeight,
    };
  }
  return {
    placement,
    left,
    top: Math.round(Math.max(VIEWPORT_MARGIN, triggerRect.bottom + MENU_GAP)),
    minWidth: Math.round(minWidth),
    maxWidth: Math.round(maxWidth),
    maxHeight,
  };
}

export function filterSelectOptions(
  options: readonly OctopusSelectOption[],
  query: string,
): OctopusSelectOption[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...options];
  return options.filter((opt) => (
    opt.label.toLocaleLowerCase().includes(needle)
    || (opt.detail !== undefined && opt.detail.toLocaleLowerCase().includes(needle))
    || opt.value.toLocaleLowerCase().includes(needle)
    || (opt.group !== undefined && opt.group.toLocaleLowerCase().includes(needle))
  ));
}

export function findEdgeEnabledIndex(
  options: readonly OctopusSelectOption[],
  edge: 'first' | 'last',
): number {
  if (edge === 'first') {
    return options.findIndex((opt) => !opt.disabled);
  }
  for (let i = options.length - 1; i >= 0; i -= 1) {
    if (!options[i]?.disabled) return i;
  }
  return -1;
}

export function findNextEnabledIndex(
  options: readonly OctopusSelectOption[],
  startIndex: number,
  delta: 1 | -1,
): number {
  const len = options.length;
  if (len === 0) return -1;
  let cursor = startIndex < 0 || startIndex >= len ? (delta === 1 ? -1 : len) : startIndex;
  for (let step = 0; step < len; step += 1) {
    cursor = (cursor + delta + len) % len;
    if (!options[cursor]?.disabled) return cursor;
  }
  return -1;
}

export function findTypeaheadIndex(
  options: readonly OctopusSelectOption[],
  buffer: string,
  startIndex: number,
): number {
  const needle = buffer.trim().toLocaleLowerCase();
  const len = options.length;
  if (!needle || len === 0) return -1;
  const origin = startIndex >= 0 ? startIndex : 0;
  for (let offset = 0; offset < len; offset += 1) {
    const idx = (origin + offset) % len;
    const opt = options[idx];
    if (opt && !opt.disabled && opt.label.toLocaleLowerCase().startsWith(needle)) {
      return idx;
    }
  }
  for (let offset = 0; offset < len; offset += 1) {
    const idx = (origin + offset) % len;
    const opt = options[idx];
    if (
      opt
      && !opt.disabled
      && (opt.label.toLocaleLowerCase().includes(needle) || opt.value.toLocaleLowerCase().includes(needle))
    ) {
      return idx;
    }
  }
  return -1;
}

const STYLE_ID = 'oct-select-styles';

export const octopusSelectStyles = `
button.oct-sel-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 33px;
  padding: 5px 9px 5px 10px;
  margin: 0;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  border-radius: 8px;
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-base, Canvas));
  color: var(--dsw-alias-label-primary, CanvasText);
  font: inherit;
  font-size: 12.5px;
  font-weight: 450;
  line-height: 1.35;
  text-align: start;
  cursor: pointer;
  user-select: none;
  transition: background-color 140ms cubic-bezier(.22,1,.36,1), border-color 140ms cubic-bezier(.22,1,.36,1), color 140ms cubic-bezier(.22,1,.36,1), box-shadow 140ms cubic-bezier(.22,1,.36,1);
}
button.oct-sel-trigger:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 26%, transparent));
  background: color-mix(in srgb, var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent)) 75%, var(--dsw-specific-input-major, var(--dsw-alias-bg-base, Canvas)));
}
button.oct-sel-trigger[aria-expanded="true"]:not(:disabled) {
  border-color: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 32%, transparent));
  box-shadow: 0 0 0 2px color-mix(in srgb, currentColor 7%, transparent);
}
button.oct-sel-trigger:focus-visible {
  outline: none;
  border-color: var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 38%, transparent));
  box-shadow: 0 0 0 2.5px color-mix(in srgb, currentColor 10%, transparent);
}
button.oct-sel-trigger:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
button.oct-sel-trigger[data-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #c44747);
}
button.oct-sel-trigger.dtr-field-attention {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 68%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 6%, var(--dsw-alias-bg-base, Canvas));
}
button.oct-sel-trigger[data-size="sm"] {
  min-height: 28px;
  padding: 3px 7px 3px 9px;
  font-size: 12px;
  border-radius: 7px;
}
button.oct-sel-trigger[data-variant="inline"] {
  width: auto;
  max-width: 100%;
}
button.oct-sel-trigger[data-variant="compact"],
button.oct-sel-trigger[data-variant="pill"] {
  width: auto;
  max-width: 210px;
  min-height: 26px;
  padding: 2px 7px 2px 8px;
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
  font-size: 12px;
  font-weight: 480;
  gap: 4px;
}
button.oct-sel-trigger[data-variant="pill"] {
  border-radius: 999px;
  padding: 2px 9px 2px 10px;
  background: color-mix(in srgb, currentColor 5%, transparent);
}
button.oct-sel-trigger[data-variant="compact"]:hover:not(:disabled),
button.oct-sel-trigger[data-variant="compact"][aria-expanded="true"]:not(:disabled),
button.oct-sel-trigger[data-variant="pill"]:hover:not(:disabled),
button.oct-sel-trigger[data-variant="pill"][aria-expanded="true"]:not(:disabled) {
  border-color: transparent;
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent));
  color: var(--dsw-alias-label-primary, CanvasText);
  box-shadow: none;
}
button.oct-sel-trigger[data-placeholder="true"] .oct-sel-label {
  color: var(--dsw-alias-label-tertiary, GrayText);
}
.oct-sel-value {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}
.oct-sel-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.oct-sel-trigger-detail {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, GrayText);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.oct-sel-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 14px;
  height: 14px;
  color: var(--dsw-alias-label-tertiary, GrayText);
  transition: transform 150ms cubic-bezier(.22,1,.36,1), color 140ms ease;
}
button.oct-sel-trigger:hover:not(:disabled) .oct-sel-chevron,
button.oct-sel-trigger[aria-expanded="true"] .oct-sel-chevron {
  color: var(--dsw-alias-label-secondary, currentColor);
}
button.oct-sel-trigger[aria-expanded="true"] .oct-sel-chevron {
  transform: rotate(180deg);
}

.oct-sel-menu {
  position: fixed;
  z-index: 12000;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent));
  background: color-mix(in srgb, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, Canvas))) 96%, transparent);
  backdrop-filter: blur(16px) saturate(1.15);
  -webkit-backdrop-filter: blur(16px) saturate(1.15);
  color: var(--dsw-alias-label-primary, CanvasText);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.24), 0 2px 8px rgba(0, 0, 0, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.04);
  font-family: var(--ds-font-family-sans, inherit);
  font-size: 12.5px;
  line-height: 1.4;
  animation: oct-sel-enter-down 120ms cubic-bezier(.22,1,.36,1);
  transform-origin: top center;
}
.oct-sel-menu[data-placement="top"] {
  animation-name: oct-sel-enter-up;
  transform-origin: bottom center;
}
@keyframes oct-sel-enter-down {
  from { opacity: 0; transform: translateY(-3px) scale(0.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes oct-sel-enter-up {
  from { opacity: 0; transform: translateY(3px) scale(0.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.oct-sel-search-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 9%, transparent));
  color: var(--dsw-alias-label-tertiary, GrayText);
  flex: none;
}
.oct-sel-search-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary, CanvasText);
  font: inherit;
  font-size: 12px;
  padding: 0;
}
.oct-sel-search-input::placeholder {
  color: var(--dsw-alias-label-tertiary, GrayText);
}
.oct-sel-filters {
  display: flex;
  gap: 4px;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  padding: 5px 6px;
  scrollbar-width: thin;
  flex: none;
}
.oct-sel-filters button {
  flex: none;
  white-space: nowrap;
  font: inherit;
  color: inherit;
  background: transparent;
  border: 0;
  border-radius: 6px;
  padding: 4px 7px;
  cursor: pointer;
}
.oct-sel-filters button:is(:hover, [aria-pressed="true"]) {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent));
}
.oct-sel-filters + .oct-sel-list .oct-sel-option-detail {
  white-space: normal;
  overflow-wrap: anywhere;
  font: inherit;
}
.oct-sel-list {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, currentColor 20%, transparent) transparent;
}
.oct-sel-group {
  padding: 6px 8px 3px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--dsw-alias-label-tertiary, GrayText);
  user-select: none;
}
.oct-sel-group:not(:first-child) {
  margin-top: 3px;
  padding-top: 7px;
  border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 8%, transparent));
}
.oct-sel-option {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 8px;
  border-radius: 6px;
  color: var(--dsw-alias-label-primary, CanvasText);
  cursor: pointer;
  user-select: none;
  transition: background-color 90ms ease;
}
.oct-sel-option[data-highlighted="true"] {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 9%, transparent));
}
.oct-sel-option[aria-selected="true"] {
  background: color-mix(in srgb, currentColor 6%, transparent);
}
.oct-sel-option[aria-selected="true"][data-highlighted="true"] {
  background: var(--dsw-alias-interactive-bg-active, color-mix(in srgb, currentColor 11%, transparent));
}
.oct-sel-option[aria-disabled="true"] {
  opacity: 0.44;
  cursor: not-allowed;
}
.oct-sel-option-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1 1 auto;
  gap: 1px;
}
.oct-sel-option-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 450;
}
button.oct-sel-trigger.oct-merge-branch .oct-sel-label,
.oct-sel-menu.oct-merge-branches .oct-sel-option-label {
  overflow: visible;
  white-space: normal;
  overflow-wrap: anywhere;
  text-overflow: clip;
}
@media (pointer: coarse), (max-width: 530px) {
  .oct-sel-menu.oct-merge-branches .oct-sel-option { min-height: 44px; }
}
.oct-sel-option[aria-selected="true"] .oct-sel-option-label {
  font-weight: 560;
}
.oct-sel-option-detail {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, GrayText);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.oct-sel-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--dsw-alias-label-primary, CanvasText);
  opacity: 0.9;
}
.oct-sel-empty {
  padding: 12px 10px;
  text-align: center;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, GrayText);
}
@media (prefers-reduced-motion: reduce) {
  button.oct-sel-trigger,
  .oct-sel-chevron,
  .oct-sel-menu,
  .oct-sel-option {
    transition: none !important;
    animation: none !important;
  }
}
`;

export function ensureOctopusSelectStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ID)) return;
  const el = document.createElement('style');
  el.id = STYLE_ID;
  el.textContent = octopusSelectStyles;
  document.head.appendChild(el);
}

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as React.MutableRefObject<T | null>).current = value;
  }
}

export function OctopusSelect({
  options,
  value,
  defaultValue,
  onChange,
  placeholder = '',
  name,
  id,
  disabled = false,
  variant = 'form',
  size = 'md',
  align = 'start',
  searchable = 'auto',
  searchPlaceholder,
  allGroupsLabel,
  missingLabel,
  emptyText,
  minMenuWidth,
  maxMenuWidth,
  className,
  menuClassName,
  style,
  triggerRef,
  title,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  'aria-required': ariaRequired,
  showDetailInTrigger = false,
  invalid = false,
}: OctopusSelectProps): React.ReactElement {
  const isControlled = value !== undefined;
  const initialUncontrolled = defaultValue !== undefined ? defaultValue : (options[0]?.value ?? '');
  const [internalValue, setInternalValue] = React.useState<string>(initialUncontrolled);
  const currentValue = isControlled ? value : internalValue;

  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [group, setGroup] = React.useState('');
  const [highlightedIndex, setHighlightedIndex] = React.useState(-1);
  const [position, setPosition] = React.useState<PopoverPosition | null>(null);

  const listboxId = React.useId();
  const buttonElRef = React.useRef<HTMLButtonElement | null>(null);
  const menuElRef = React.useRef<HTMLDivElement | null>(null);
  const listElRef = React.useRef<HTMLDivElement | null>(null);
  const searchElRef = React.useRef<HTMLInputElement | null>(null);
  const hiddenInputRef = React.useRef<HTMLInputElement | null>(null);
  const typeaheadRef = React.useRef<{ buffer: string; timer: ReturnType<typeof setTimeout> | null }>({
    buffer: '',
    timer: null,
  });

  const showSearch = searchable === true || (searchable === 'auto' && options.length >= 8);
  const groups = React.useMemo(() => allGroupsLabel && open
    ? [...new Set(options.flatMap(option => option.group ? [option.group] : []))] : [], [options, allGroupsLabel, open]);
  const filteredGroup = group && groups.includes(group) ? group : '';
  const groupOptions = React.useMemo(() => filteredGroup ? options.filter(o => o.group === filteredGroup) : options,
    [options, filteredGroup]);
  const filteredOptions = React.useMemo(
    () => (showSearch && query ? filterSelectOptions(groupOptions, query) : groupOptions),
    [groupOptions, showSearch, query],
  );
  const selectedOption = React.useMemo(
    () => options.find((opt) => opt.value === currentValue),
    [options, currentValue],
  );

  React.useEffect(() => {
    ensureOctopusSelectStyles();
  }, []);

  // Reset uncontrolled state when an enclosing native <form> resets.
  React.useEffect(() => {
    if (isControlled) return;
    const form = hiddenInputRef.current?.form;
    if (!form) return;
    const handleReset = () => {
      setInternalValue(initialUncontrolled);
    };
    form.addEventListener('reset', handleReset);
    return () => form.removeEventListener('reset', handleReset);
  }, [isControlled, initialUncontrolled]);

  // Clear pending typeahead timeout on unmount.
  React.useEffect(() => () => {
    if (typeaheadRef.current.timer !== null) {
      clearTimeout(typeaheadRef.current.timer);
    }
  }, []);

  const optionsRef = React.useRef(options);
  optionsRef.current = options;

  const updatePosition = React.useCallback(() => {
    if (typeof window === 'undefined') return;
    const btn = buttonElRef.current;
    if (!btn) return;
    const currentOptions = optionsRef.current;
    const rect = btn.getBoundingClientRect();
    const estimatedRows = Math.min(currentOptions.length, 8);
    const hasDetails = currentOptions.some((opt) => Boolean(opt.detail));
    const estimatedHeight = estimatedRows * (hasDetails ? 44 : 31) + (showSearch ? 42 : 12);
    setPosition(
      computeSelectPopoverPosition(
        rect,
        { width: window.innerWidth, height: window.innerHeight },
        {
          preferredMinWidth: minMenuWidth,
          preferredMaxWidth: maxMenuWidth,
          estimatedHeight,
          align,
        },
      ),
    );
  }, [align, maxMenuWidth, minMenuWidth, showSearch]);

  const closeMenu = React.useCallback((restoreFocus = false) => {
    setOpen(false);
    setQuery('');
    setGroup('');
    setHighlightedIndex(-1);
    if (restoreFocus) {
      buttonElRef.current?.focus();
    }
  }, []);

  React.useEffect(() => {
    if (disabled && open) closeMenu();
  }, [disabled, open, closeMenu]);

  const openMenu = React.useCallback((focusEdge?: 'first' | 'last') => {
    if (disabled) return;
    ensureOctopusSelectStyles();
    updatePosition();
    setQuery('');
    const selectedIdx = options.findIndex((opt) => opt.value === currentValue && !opt.disabled);
    const nextIdx = focusEdge
      ? findEdgeEnabledIndex(options, focusEdge)
      : selectedIdx >= 0
        ? selectedIdx
        : findEdgeEnabledIndex(options, 'first');
    setHighlightedIndex(nextIdx);
    setOpen(true);
  }, [currentValue, disabled, options, updatePosition]);

  const commitValue = React.useCallback((nextValue: string) => {
    if (!isControlled) {
      setInternalValue(nextValue);
    }
    closeMenu(true);
    if (nextValue !== currentValue) {
      onChange?.(nextValue);
    }
  }, [closeMenu, currentValue, isControlled, onChange]);

  React.useEffect(() => {
    if (!open || !showSearch || typeof window === 'undefined') return;
    const raf = requestAnimationFrame(() => {
      searchElRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, showSearch]);

  React.useEffect(() => {
    if (!open || typeof window === 'undefined' || typeof document === 'undefined') return;
    updatePosition();

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (buttonElRef.current?.contains(target) || menuElRef.current?.contains(target)) return;
      closeMenu(false);
    };

    const handleKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeMenu(true);
      }
    };

    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && menuElRef.current?.contains(target)) return;
      updatePosition();
    };

    document.addEventListener('mousedown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDownCapture, true);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDownCapture, true);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [closeMenu, open, showSearch, updatePosition]);

  // Keep highlighted row scrolled into view.
  React.useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const container = listElRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(`[data-option-index="${highlightedIndex}"]`);
    if (!el) return;
    // Scroll just the listbox. Moving the settings page can detach a fixed menu
    // from its trigger when a filter or a long list changes the highlighted row.
    const list = container.getBoundingClientRect();
    const row = el.getBoundingClientRect();
    if (row.top < list.top) container.scrollTop += row.top - list.top;
    else if (row.bottom > list.bottom) container.scrollTop += row.bottom - list.bottom;
  }, [open, highlightedIndex, filteredOptions.length]);

  const handleTypeahead = (char: string, selectImmediately: boolean) => {
    const store = typeaheadRef.current;
    if (store.timer !== null) clearTimeout(store.timer);
    store.buffer += char;
    store.timer = setTimeout(() => {
      store.buffer = '';
      store.timer = null;
    }, 520);
    const start = open ? Math.max(0, highlightedIndex) : Math.max(0, options.findIndex((o) => o.value === currentValue));
    const list = open ? filteredOptions : options;
    const matched = findTypeaheadIndex(list, store.buffer, start);
    if (matched >= 0) {
      if (selectImmediately && !open) {
        const opt = list[matched];
        if (opt && !opt.disabled) {
          if (!isControlled) setInternalValue(opt.value);
          if (opt.value !== currentValue) onChange?.(opt.value);
        }
      } else {
        setHighlightedIndex(matched);
      }
    }
  };

  const handleNavigationKey = (event: React.KeyboardEvent, fromSearch: boolean) => {
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openMenu();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        openMenu('last');
      } else if (event.key === 'Home') {
        event.preventDefault();
        openMenu('first');
      } else if (event.key === 'End') {
        event.preventDefault();
        openMenu('last');
      } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        if (showSearch) {
          openMenu('first');
          setQuery(event.key);
        } else {
          handleTypeahead(event.key, true);
        }
      }
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlightedIndex((prev) => findNextEnabledIndex(filteredOptions, prev, 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlightedIndex((prev) => findNextEnabledIndex(filteredOptions, prev, -1));
    } else if (event.key === 'Home' && !fromSearch) {
      event.preventDefault();
      setHighlightedIndex(findEdgeEnabledIndex(filteredOptions, 'first'));
    } else if (event.key === 'End' && !fromSearch) {
      event.preventDefault();
      setHighlightedIndex(findEdgeEnabledIndex(filteredOptions, 'last'));
    } else if (event.key === 'Enter' || (event.key === ' ' && !fromSearch)) {
      event.preventDefault();
      const chosen = filteredOptions[highlightedIndex];
      if (chosen && !chosen.disabled) {
        commitValue(chosen.value);
      }
    } else if (event.key === 'Tab' && (!fromSearch || event.shiftKey || !groups.length)) {
      closeMenu(false);
    } else if (!fromSearch && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      handleTypeahead(event.key, false);
    }
  };

  const isInvalid = invalid || ariaInvalid === true || ariaInvalid === 'true';
  const displayLabel = selectedOption?.label ?? (currentValue ? missingLabel ?? currentValue : placeholder);
  const showingPlaceholder = !selectedOption && !currentValue;
  const activeOptionId = open && highlightedIndex >= 0 ? `${listboxId}-opt-${highlightedIndex}` : undefined;
  const isZh = typeof document !== 'undefined' && document.documentElement?.lang?.toLowerCase().startsWith('zh');
  const resolvedSearchPlaceholder = searchPlaceholder ?? (isZh ? '筛选选项…' : 'Filter options…');
  const resolvedEmptyText = emptyText ?? (isZh ? '无匹配选项' : 'No matching options');

  const combinedClassName = className ? `oct-sel-trigger ${className}` : 'oct-sel-trigger';

  const setButtonNode = React.useCallback((node: HTMLButtonElement | null) => {
    buttonElRef.current = node;
    assignRef(triggerRef, node);
  }, [triggerRef]);

  let lastGroup: string | undefined;

  const popover = open && !disabled && position && typeof document !== 'undefined' && document.body
    ? createPortal(
      <div
        ref={menuElRef}
        className={menuClassName ? `oct-sel-menu ${menuClassName}` : 'oct-sel-menu'}
        data-placement={position.placement}
        style={{
          left: position.left,
          ...(position.top !== undefined ? { top: position.top } : {}),
          ...(position.bottom !== undefined ? { bottom: position.bottom } : {}),
          minWidth: position.minWidth,
          maxWidth: `min(${position.maxWidth}px, calc(100vw - ${position.left + VIEWPORT_MARGIN}px))`,
          maxHeight: position.maxHeight,
        }}
        onMouseDown={(event) => {
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        {showSearch && (
          <div className="oct-sel-search-wrap">
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" aria-hidden="true">
              <circle cx="7" cy="7" r="4.5" />
              <path d="m10.5 10.5 3.1 3.1" />
            </svg>
            <input
              ref={searchElRef}
              type="text"
              className="oct-sel-search-input"
              value={query}
              placeholder={resolvedSearchPlaceholder}
              aria-label={resolvedSearchPlaceholder}
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              onChange={(event) => {
                const nextQuery = event.currentTarget.value;
                setQuery(nextQuery);
                const nextList = filterSelectOptions(groupOptions, nextQuery);
                setHighlightedIndex(findEdgeEnabledIndex(nextList, 'first'));
              }}
              onKeyDown={(event) => handleNavigationKey(event, true)}
            />
          </div>
        )}
        {groups.length > 0 && <div className="oct-sel-filters" role="group" aria-label={allGroupsLabel}>
          {['', ...groups].map((name, index) => <button type="button" key={name} aria-pressed={filteredGroup === name}
            onKeyDown={event => {
              if (event.key === 'Tab' && !event.shiftKey && index === groups.length) {
                event.preventDefault();
                closeMenu(true);
              }
            }}
            onClick={event => {
              const button = event.currentTarget;
              const bar = button.parentElement!;
              const left = button.offsetLeft - bar.offsetLeft;
              if (left < bar.scrollLeft) bar.scrollLeft = left;
              else if (left + button.offsetWidth > bar.scrollLeft + bar.clientWidth)
                bar.scrollLeft = left + button.offsetWidth - bar.clientWidth;
              setGroup(name);
              const next = name ? options.filter(o => o.group === name) : options;
              setHighlightedIndex(findEdgeEnabledIndex(filterSelectOptions(next, query), 'first'));
              searchElRef.current?.focus({preventScroll:true});
            }}>{name || allGroupsLabel}</button>)}
        </div>}
        <div
          ref={listElRef}
          id={listboxId}
          role="listbox"
          className="oct-sel-list"
          aria-label={ariaLabel}
        >
          {filteredOptions.length === 0 ? (
            <div className="oct-sel-empty">{resolvedEmptyText}</div>
          ) : (
            filteredOptions.map((opt, index) => {
              const showGroupHeader = opt.group !== undefined && opt.group !== lastGroup;
              lastGroup = opt.group;
              const isSelected = opt.value === currentValue;
              const isHighlighted = index === highlightedIndex;
              return (
                <React.Fragment key={`${opt.group ?? ''}\0${opt.value}\0${index}`}>
                  {showGroupHeader && <div className="oct-sel-group" role="presentation">{opt.group}</div>}
                  <div
                    id={`${listboxId}-opt-${index}`}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={opt.disabled || undefined}
                    data-option-index={index}
                    data-highlighted={isHighlighted ? 'true' : undefined}
                    className="oct-sel-option"
                    onMouseEnter={() => {
                      if (!opt.disabled) setHighlightedIndex(index);
                    }}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      if (!opt.disabled) commitValue(opt.value);
                    }}
                  >
                    <span className="oct-sel-option-copy">
                      <span className="oct-sel-option-label">{opt.label}</span>
                      {opt.detail && opt.detail !== opt.label && (
                        <span className="oct-sel-option-detail">{opt.detail}</span>
                      )}
                    </span>
                    {isSelected && (
                      <span className="oct-sel-check" aria-hidden="true">
                        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M3.5 8.5 6.5 11.5 12.5 4.8" />
                        </svg>
                      </span>
                    )}
                  </div>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>,
      // A modal dialog makes portals outside its top layer inert.
      buttonElRef.current?.closest('dialog[open]') ?? document.body,
    )
    : null;

  return (
    <>
      {name !== undefined && (
        <input
          ref={hiddenInputRef}
          type="hidden"
          name={name}
          value={currentValue}
          disabled={disabled}
        />
      )}
      <button
        ref={setButtonNode}
        type="button"
        id={id}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid ?? (isInvalid ? true : undefined)}
        aria-required={ariaRequired}
        disabled={disabled}
        className={combinedClassName}
        style={style}
        title={title ?? (selectedOption?.detail ? `${selectedOption.label} (${selectedOption.detail})` : displayLabel || undefined)}
        data-variant={variant}
        data-size={size}
        data-invalid={isInvalid ? 'true' : undefined}
        data-placeholder={showingPlaceholder ? 'true' : undefined}
        onClick={(event) => {
          event.preventDefault();
          if (open) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={(event) => handleNavigationKey(event, false)}
      >
        <span className="oct-sel-value">
          <span className="oct-sel-label">{displayLabel}</span>
          {showDetailInTrigger && selectedOption?.detail && selectedOption.detail !== selectedOption.label && (
            <span className="oct-sel-trigger-detail">{selectedOption.detail}</span>
          )}
        </span>
        <span className="oct-sel-chevron" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="m4.25 6.25 3.75 3.75 3.75-3.75" />
          </svg>
        </span>
      </button>
      {popover}
    </>
  );
}
