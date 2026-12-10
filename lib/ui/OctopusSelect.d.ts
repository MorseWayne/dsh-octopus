import * as React from 'react';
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
export declare function computeSelectPopoverPosition(triggerRect: RectLike, viewport: {
    width: number;
    height: number;
}, options?: {
    preferredMinWidth?: number | undefined;
    preferredMaxWidth?: number | undefined;
    estimatedHeight?: number | undefined;
    align?: OctopusSelectAlign | undefined;
}): PopoverPosition;
export declare function filterSelectOptions(options: readonly OctopusSelectOption[], query: string): OctopusSelectOption[];
export declare function findEdgeEnabledIndex(options: readonly OctopusSelectOption[], edge: 'first' | 'last'): number;
export declare function findNextEnabledIndex(options: readonly OctopusSelectOption[], startIndex: number, delta: 1 | -1): number;
export declare function findTypeaheadIndex(options: readonly OctopusSelectOption[], buffer: string, startIndex: number): number;
export declare const octopusSelectStyles = "\nbutton.oct-sel-trigger {\n  position: relative;\n  display: inline-flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 6px;\n  box-sizing: border-box;\n  width: 100%;\n  min-width: 0;\n  min-height: 33px;\n  padding: 5px 9px 5px 10px;\n  margin: 0;\n  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));\n  border-radius: 8px;\n  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-base, Canvas));\n  color: var(--dsw-alias-label-primary, CanvasText);\n  font: inherit;\n  font-size: 12.5px;\n  font-weight: 450;\n  line-height: 1.35;\n  text-align: start;\n  cursor: pointer;\n  user-select: none;\n  transition: background-color 140ms cubic-bezier(.22,1,.36,1), border-color 140ms cubic-bezier(.22,1,.36,1), color 140ms cubic-bezier(.22,1,.36,1), box-shadow 140ms cubic-bezier(.22,1,.36,1);\n}\nbutton.oct-sel-trigger:hover:not(:disabled) {\n  border-color: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 26%, transparent));\n  background: color-mix(in srgb, var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent)) 75%, var(--dsw-specific-input-major, var(--dsw-alias-bg-base, Canvas)));\n}\nbutton.oct-sel-trigger[aria-expanded=\"true\"]:not(:disabled) {\n  border-color: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 32%, transparent));\n  box-shadow: 0 0 0 2px color-mix(in srgb, currentColor 7%, transparent);\n}\nbutton.oct-sel-trigger:focus-visible {\n  outline: none;\n  border-color: var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 38%, transparent));\n  box-shadow: 0 0 0 2.5px color-mix(in srgb, currentColor 10%, transparent);\n}\nbutton.oct-sel-trigger:disabled {\n  opacity: 0.5;\n  cursor: not-allowed;\n}\nbutton.oct-sel-trigger[data-invalid=\"true\"] {\n  border-color: var(--dsw-alias-state-error-primary, #c44747);\n}\nbutton.oct-sel-trigger.dtr-field-attention {\n  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 68%, transparent);\n  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 6%, var(--dsw-alias-bg-base, Canvas));\n}\nbutton.oct-sel-trigger[data-size=\"sm\"] {\n  min-height: 28px;\n  padding: 3px 7px 3px 9px;\n  font-size: 12px;\n  border-radius: 7px;\n}\nbutton.oct-sel-trigger[data-variant=\"inline\"] {\n  width: auto;\n  max-width: 100%;\n}\nbutton.oct-sel-trigger[data-variant=\"compact\"],\nbutton.oct-sel-trigger[data-variant=\"pill\"] {\n  width: auto;\n  max-width: 210px;\n  min-height: 26px;\n  padding: 2px 7px 2px 8px;\n  border-color: transparent;\n  background: transparent;\n  color: var(--dsw-alias-label-secondary, GrayText);\n  font-size: 12px;\n  font-weight: 480;\n  gap: 4px;\n}\nbutton.oct-sel-trigger[data-variant=\"pill\"] {\n  border-radius: 999px;\n  padding: 2px 9px 2px 10px;\n  background: color-mix(in srgb, currentColor 5%, transparent);\n}\nbutton.oct-sel-trigger[data-variant=\"compact\"]:hover:not(:disabled),\nbutton.oct-sel-trigger[data-variant=\"compact\"][aria-expanded=\"true\"]:not(:disabled),\nbutton.oct-sel-trigger[data-variant=\"pill\"]:hover:not(:disabled),\nbutton.oct-sel-trigger[data-variant=\"pill\"][aria-expanded=\"true\"]:not(:disabled) {\n  border-color: transparent;\n  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent));\n  color: var(--dsw-alias-label-primary, CanvasText);\n  box-shadow: none;\n}\nbutton.oct-sel-trigger[data-placeholder=\"true\"] .oct-sel-label {\n  color: var(--dsw-alias-label-tertiary, GrayText);\n}\n.oct-sel-value {\n  display: inline-flex;\n  align-items: baseline;\n  gap: 6px;\n  min-width: 0;\n  flex: 1 1 auto;\n}\n.oct-sel-label {\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n.oct-sel-trigger-detail {\n  flex: 0 1 auto;\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  font-size: 11px;\n  color: var(--dsw-alias-label-tertiary, GrayText);\n  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);\n}\n.oct-sel-chevron {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  flex: none;\n  width: 14px;\n  height: 14px;\n  color: var(--dsw-alias-label-tertiary, GrayText);\n  transition: transform 150ms cubic-bezier(.22,1,.36,1), color 140ms ease;\n}\nbutton.oct-sel-trigger:hover:not(:disabled) .oct-sel-chevron,\nbutton.oct-sel-trigger[aria-expanded=\"true\"] .oct-sel-chevron {\n  color: var(--dsw-alias-label-secondary, currentColor);\n}\nbutton.oct-sel-trigger[aria-expanded=\"true\"] .oct-sel-chevron {\n  transform: rotate(180deg);\n}\n\n.oct-sel-menu {\n  position: fixed;\n  z-index: 12000;\n  box-sizing: border-box;\n  display: flex;\n  flex-direction: column;\n  overflow: hidden;\n  border-radius: 10px;\n  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent));\n  background: color-mix(in srgb, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, Canvas))) 96%, transparent);\n  backdrop-filter: blur(16px) saturate(1.15);\n  -webkit-backdrop-filter: blur(16px) saturate(1.15);\n  color: var(--dsw-alias-label-primary, CanvasText);\n  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.24), 0 2px 8px rgba(0, 0, 0, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.04);\n  font-family: var(--ds-font-family-sans, inherit);\n  font-size: 12.5px;\n  line-height: 1.4;\n  animation: oct-sel-enter-down 120ms cubic-bezier(.22,1,.36,1);\n  transform-origin: top center;\n}\n.oct-sel-menu[data-placement=\"top\"] {\n  animation-name: oct-sel-enter-up;\n  transform-origin: bottom center;\n}\n@keyframes oct-sel-enter-down {\n  from { opacity: 0; transform: translateY(-3px) scale(0.985); }\n  to { opacity: 1; transform: translateY(0) scale(1); }\n}\n@keyframes oct-sel-enter-up {\n  from { opacity: 0; transform: translateY(3px) scale(0.985); }\n  to { opacity: 1; transform: translateY(0) scale(1); }\n}\n.oct-sel-search-wrap {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  padding: 7px 10px;\n  border-bottom: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 9%, transparent));\n  color: var(--dsw-alias-label-tertiary, GrayText);\n  flex: none;\n}\n.oct-sel-search-input {\n  flex: 1 1 auto;\n  min-width: 0;\n  border: 0;\n  outline: none;\n  background: transparent;\n  color: var(--dsw-alias-label-primary, CanvasText);\n  font: inherit;\n  font-size: 12px;\n  padding: 0;\n}\n.oct-sel-search-input::placeholder {\n  color: var(--dsw-alias-label-tertiary, GrayText);\n}\n.oct-sel-list {\n  overflow-y: auto;\n  overscroll-behavior: contain;\n  padding: 4px;\n  display: flex;\n  flex-direction: column;\n  gap: 1px;\n  scrollbar-width: thin;\n  scrollbar-color: color-mix(in srgb, currentColor 20%, transparent) transparent;\n}\n.oct-sel-group {\n  padding: 6px 8px 3px;\n  font-size: 10.5px;\n  font-weight: 600;\n  letter-spacing: 0.02em;\n  color: var(--dsw-alias-label-tertiary, GrayText);\n  user-select: none;\n}\n.oct-sel-group:not(:first-child) {\n  margin-top: 3px;\n  padding-top: 7px;\n  border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 8%, transparent));\n}\n.oct-sel-option {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 10px;\n  padding: 6px 8px;\n  border-radius: 6px;\n  color: var(--dsw-alias-label-primary, CanvasText);\n  cursor: pointer;\n  user-select: none;\n  transition: background-color 90ms ease;\n}\n.oct-sel-option[data-highlighted=\"true\"] {\n  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 9%, transparent));\n}\n.oct-sel-option[aria-selected=\"true\"] {\n  background: color-mix(in srgb, currentColor 6%, transparent);\n}\n.oct-sel-option[aria-selected=\"true\"][data-highlighted=\"true\"] {\n  background: var(--dsw-alias-interactive-bg-active, color-mix(in srgb, currentColor 11%, transparent));\n}\n.oct-sel-option[aria-disabled=\"true\"] {\n  opacity: 0.44;\n  cursor: not-allowed;\n}\n.oct-sel-option-copy {\n  display: flex;\n  flex-direction: column;\n  min-width: 0;\n  flex: 1 1 auto;\n  gap: 1px;\n}\n.oct-sel-option-label {\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  font-size: 12.5px;\n  font-weight: 450;\n}\n.oct-sel-option[aria-selected=\"true\"] .oct-sel-option-label {\n  font-weight: 560;\n}\n.oct-sel-option-detail {\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  font-size: 11px;\n  color: var(--dsw-alias-label-tertiary, GrayText);\n  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);\n}\n.oct-sel-check {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  width: 14px;\n  height: 14px;\n  flex: none;\n  color: var(--dsw-alias-label-primary, CanvasText);\n  opacity: 0.9;\n}\n.oct-sel-empty {\n  padding: 12px 10px;\n  text-align: center;\n  font-size: 12px;\n  color: var(--dsw-alias-label-tertiary, GrayText);\n}\n@media (prefers-reduced-motion: reduce) {\n  button.oct-sel-trigger,\n  .oct-sel-chevron,\n  .oct-sel-menu,\n  .oct-sel-option {\n    transition: none !important;\n    animation: none !important;\n  }\n}\n";
export declare function ensureOctopusSelectStyles(): void;
export declare function OctopusSelect({ options, value, defaultValue, onChange, placeholder, name, id, disabled, variant, size, align, searchable, searchPlaceholder, emptyText, minMenuWidth, maxMenuWidth, className, menuClassName, style, triggerRef, title, 'aria-label': ariaLabel, 'aria-labelledby': ariaLabelledBy, 'aria-describedby': ariaDescribedBy, 'aria-invalid': ariaInvalid, 'aria-required': ariaRequired, showDetailInTrigger, invalid, }: OctopusSelectProps): React.ReactElement;
