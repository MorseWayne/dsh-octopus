export declare const theme: {
    readonly borderSubtle: "1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.12))";
    readonly borderPrimary: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22))";
    readonly borderStrong: "1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.32))";
    readonly surfaceBase: "var(--dsw-alias-bg-base, Canvas)";
    readonly surfaceElevated: "var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, Canvas))";
    readonly surfaceLayer2: "var(--dsw-alias-bg-layer-2, var(--dsw-alias-card-fill, rgba(127, 127, 127, 0.06)))";
    readonly surfaceCard: "var(--dsw-alias-card-fill, rgba(127, 127, 127, 0.05))";
    readonly surfaceTile: "var(--dsw-alias-card-tile-fill, rgba(127, 127, 127, 0.06))";
    readonly surfaceHover: "var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08))";
    readonly surfaceActive: "var(--dsw-alias-interactive-bg-active, rgba(127, 127, 127, 0.14))";
    readonly surfaceInput: "var(--dsw-specific-input-major, var(--dsw-alias-bg-base, transparent))";
    readonly surfaceMask: "var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.38))";
    readonly textPrimary: "var(--dsw-alias-label-primary, CanvasText)";
    readonly textSecondary: "var(--dsw-alias-label-secondary, inherit)";
    readonly textTertiary: "var(--dsw-alias-label-tertiary, inherit)";
    readonly textOnPrimary: "var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-on-color, #ffffff))";
    readonly brandPrimary: "var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #1f2937))";
    readonly brandPrimaryHover: "var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary, #374151))";
    readonly accentBlue: "var(--dsw-alias-button-info-fill, var(--dsw-alias-state-business-primary, #3b82f6))";
    readonly accentBlueSoft: "var(--dsw-alias-state-business-tertiary, rgba(59, 130, 246, 0.14))";
    readonly stateSuccess: "var(--dsw-alias-state-success-primary, #22c55e)";
    readonly stateSuccessSoft: "var(--dsw-alias-state-success-tertiary, rgba(34, 197, 94, 0.14))";
    readonly stateWarn: "var(--dsw-alias-state-warn-primary, #f59e0b)";
    readonly stateWarnSoft: "var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.14))";
    readonly stateError: "var(--dsw-alias-state-error-primary, #ef4444)";
    readonly stateErrorSoft: "var(--dsw-alias-interactive-bg-hover-danger, rgba(239, 68, 68, 0.12))";
    readonly stateIdle: "var(--dsw-alias-state-idle-primary, #94a3b8)";
};
export declare const styles: {
    readonly panelNav: {
        readonly display: "flex";
        readonly flexWrap: "wrap";
        readonly gap: "6px";
        readonly marginBottom: "12px";
    };
    readonly sectionHeading: {
        readonly margin: "0 0 6px";
        readonly fontSize: "14px";
        readonly fontWeight: 600;
    };
    readonly card: {
        readonly borderRadius: "12px";
        readonly border: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22))";
        readonly padding: "14px 16px";
        readonly marginBottom: "14px";
        readonly backgroundColor: "var(--dsw-alias-card-fill, rgba(127, 127, 127, 0.05))";
    };
    readonly tile: {
        readonly padding: "10px 12px";
        readonly borderRadius: "10px";
        readonly backgroundColor: "var(--dsw-alias-card-tile-fill, rgba(127, 127, 127, 0.06))";
        readonly border: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22))";
        readonly marginBottom: "8px";
    };
    readonly input: {
        readonly width: "100%";
        readonly boxSizing: "border-box";
        readonly padding: "7px 10px";
        readonly borderRadius: "8px";
        readonly border: "1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.32))";
        readonly backgroundColor: "var(--dsw-specific-input-major, var(--dsw-alias-bg-base, transparent))";
        readonly color: "var(--dsw-alias-label-primary, CanvasText)";
        readonly fontSize: "13px";
    };
    readonly secondaryText: {
        readonly fontSize: "12px";
        readonly color: "var(--dsw-alias-label-secondary, inherit)";
    };
    readonly ghostButton: {
        readonly padding: "5px 11px";
        readonly borderRadius: "8px";
        readonly border: "1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22))";
        readonly background: "transparent";
        readonly color: "var(--dsw-alias-label-primary, CanvasText)";
        readonly cursor: "pointer";
        readonly font: "inherit";
        readonly fontSize: "12px";
    };
    readonly primaryButton: {
        readonly padding: "6px 14px";
        readonly borderRadius: "8px";
        readonly border: "none";
        readonly backgroundColor: "var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #1f2937))";
        readonly color: "var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-on-color, #ffffff))";
        readonly fontWeight: 500;
        readonly cursor: "pointer";
        readonly fontSize: "13px";
    };
    readonly dangerButton: {
        readonly padding: "5px 10px";
        readonly borderRadius: "8px";
        readonly border: "1px solid var(--dsw-alias-state-error-primary, #ef4444)";
        readonly background: "transparent";
        readonly color: "var(--dsw-alias-state-error-primary, #ef4444)";
        readonly cursor: "pointer";
        readonly fontSize: "12px";
    };
    readonly modalOverlay: {
        readonly position: "fixed";
        readonly inset: 0;
        readonly zIndex: 10000;
        readonly display: "flex";
        readonly alignItems: "center";
        readonly justifyContent: "center";
        readonly padding: "clamp(8px, 3vw, 24px)";
        readonly backgroundColor: "var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.38))";
    };
    readonly modalDialog: {
        readonly position: "relative";
        readonly display: "flex";
        readonly flexDirection: "column";
        readonly width: "min(820px, 100%)";
        readonly boxSizing: "border-box";
        readonly minWidth: 0;
        readonly maxHeight: "88vh";
        readonly overflow: "hidden";
        readonly borderRadius: "16px";
        readonly border: "1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.32))";
        readonly backgroundColor: "var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, Canvas))";
        readonly color: "var(--dsw-alias-label-primary, CanvasText)";
        readonly boxShadow: "0 24px 64px rgba(0, 0, 0, 0.28)";
    };
};
export declare function ensureAgyAcpStyles(): void;
