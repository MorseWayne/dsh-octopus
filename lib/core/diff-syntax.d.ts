/**
 * Lightweight, zero-dependency, line-oriented syntax tokenizer for the diff reviewer.
 * Preserves the invariant `tokenizeSyntaxLine(line, lang).map(t => t.text).join('') === line`.
 */
export type DiffLanguage = 'ts' | 'js' | 'css' | 'json' | 'html' | 'markdown' | 'yaml' | 'shell' | 'python' | 'go' | 'rust' | 'sql' | 'plain';
export type SyntaxTokenKind = 'plain' | 'keyword' | 'type' | 'string' | 'number' | 'comment' | 'operator' | 'punctuation' | 'property' | 'tag' | 'attr' | 'variable' | 'heading' | 'fn';
export interface SyntaxToken {
    text: string;
    kind: SyntaxTokenKind;
}
export declare function detectDiffLanguage(filePath: string): DiffLanguage;
export declare function tokenizeSyntaxLine(line: string, language: DiffLanguage): SyntaxToken[];
