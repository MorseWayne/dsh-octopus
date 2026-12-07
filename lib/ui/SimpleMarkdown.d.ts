import * as React from 'react';
interface SimpleMarkdownProps {
    text: string;
    onOpenFile?: ((path: string, options?: {
        line?: number;
    }) => void) | undefined;
    className?: string;
}
export declare function SimpleMarkdown({ text, onOpenFile, className }: SimpleMarkdownProps): React.JSX.Element;
export {};
