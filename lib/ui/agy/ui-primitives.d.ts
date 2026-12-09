import React from 'react';
export interface ToggleSwitchProps {
    checked: boolean;
    onChange: (checked: boolean) => void;
    title: string;
    description?: string | undefined;
    ariaLabel?: string;
    style?: Record<string, unknown>;
}
export declare const ToggleSwitch: React.NamedExoticComponent<ToggleSwitchProps>;
export interface SegmentOption<T extends string> {
    readonly value: T;
    readonly label: string;
    readonly title?: string | undefined;
    readonly accent?: boolean;
}
export interface SegmentedControlProps<T extends string> {
    ariaLabel: string;
    value: T;
    options: readonly SegmentOption<T>[];
    onChange: (value: T) => void;
    disabled?: boolean;
}
export declare function SegmentedControl<T extends string>({ ariaLabel, value, options, onChange, disabled, }: SegmentedControlProps<T>): React.ReactNode;
export interface ProgressBarProps {
    valuePct: number;
    ariaLabel: string;
    color?: string;
    height?: number;
    style?: Record<string, unknown>;
}
export declare const ProgressBar: React.NamedExoticComponent<ProgressBarProps>;
export declare function formatTokens(n: number): string;
export declare function formatTime(ms: number): string;
