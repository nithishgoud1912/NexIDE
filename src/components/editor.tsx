"use client";

import { useEffect, useRef, useCallback, useState } from "react";
import Editor, { Monaco, BeforeMount } from "@monaco-editor/react";
import { useIDEStore } from "@/store/use-ide-store";
import { emmetHTML, emmetJSX, emmetCSS } from "emmet-monaco-es";
import { registerThemes } from "@/lib/themes";

// --- AI Inline Completion Logic ---
let inlineProviderDisposable: { dispose: () => void } | null = null;
let completionDebounceTimer: NodeJS.Timeout | null = null;
let activeAbortController: AbortController | null = null;
let isRequestInFlight = false;

// Simple cache to avoid re-fetching for the same position
const completionCache = new Map<string, string>();
const MAX_CACHE_SIZE = 20;

function getCacheKey(prefix: string, language: string): string {
  return `${language}:${prefix.slice(-200)}`;
}

async function fetchAICompletion(
  prefix: string,
  suffix: string,
  language: string,
  filePath: string,
  signal: AbortSignal,
): Promise<string> {
  try {
    const response = await fetch("/api/ai/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prefix, suffix, language, filePath }),
      signal,
    });

    if (!response.ok) return "";

    const reader = response.body?.getReader();
    if (!reader) return "";

    const decoder = new TextDecoder();
    let fullText = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        const lines = chunk.split("\n");

        for (const line of lines) {
          if (line.startsWith("data: ")) {
            const data = line.slice(6).trim();
            if (data === "[DONE]") break;

            try {
              const parsed = JSON.parse(data);
              fullText += parsed.text || "";
            } catch {
              // Ignore parse errors
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    return fullText.trim();
  } catch (e: unknown) {
    if (e instanceof Error && e.name === "AbortError") return "";
    console.error("fetchAICompletion error:", e);
    return "";
  }
}

function registerInlineCompletionProvider(monaco: Monaco) {
  if (inlineProviderDisposable) {
    inlineProviderDisposable.dispose();
    inlineProviderDisposable = null;
  }

  const allLanguages = monaco.languages
    .getLanguages()
    .map((l: { id: string }) => l.id);

  inlineProviderDisposable = monaco.languages.registerInlineCompletionsProvider(
    allLanguages,
    {
      provideInlineCompletions: async (
        model: any,
        position: any,
        _context: any,
        token: any,
      ) => {
        if (activeAbortController) {
          activeAbortController.abort();
          activeAbortController = null;
        }

        if (isRequestInFlight) {
          return { items: [] };
        }

        // Build prefix early so we can use total context length as the gate.
        // Using the full prefix (not just current line) means suggestions still
        // fire on new/empty lines as long as there is meaningful code above.
        const startLine = Math.max(1, position.lineNumber - 100);
        const prefix = model.getValueInRange({
          startLineNumber: startLine,
          startColumn: 1,
          endLineNumber: position.lineNumber,
          endColumn: position.column,
        });

        // Need at least some real code context to suggest from
        if (prefix.trim().length < 15) {
          return { items: [] };
        }

        // Don't suggest inside comment lines
        const lineContent = model.getLineContent(position.lineNumber);
        const beforeCursor = lineContent.substring(0, position.column - 1);
        const trimmedLine = beforeCursor.trim();
        if (
          trimmedLine.startsWith("//") ||
          trimmedLine.startsWith("/*") ||
          trimmedLine.startsWith("*") ||
          trimmedLine.startsWith("#")
        ) {
          return { items: [] };
        }

        const language = model.getLanguageId();
        const cacheKey = getCacheKey(prefix, language);

        // Fast path: return cached suggestion immediately (no debounce needed)
        if (completionCache.has(cacheKey)) {
          const cached = completionCache.get(cacheKey)!;
          if (cached) {
            return {
              items: [
                {
                  insertText: cached,
                  range: {
                    startLineNumber: position.lineNumber,
                    startColumn: position.column,
                    endLineNumber: position.lineNumber,
                    endColumn: position.column,
                  },
                },
              ],
            };
          }
          return { items: [] };
        }

        // Debounce: wait for the user to pause typing
        await new Promise<void>((resolve) => {
          if (completionDebounceTimer) clearTimeout(completionDebounceTimer);
          completionDebounceTimer = setTimeout(resolve, 280);
        });

        if (token.isCancellationRequested) {
          return { items: [] };
        }

        const totalLines = model.getLineCount();
        const endLine = Math.min(totalLines, position.lineNumber + 80);
        const suffix = model.getValueInRange({
          startLineNumber: position.lineNumber,
          startColumn: position.column,
          endLineNumber: endLine,
          endColumn: model.getLineMaxColumn(endLine),
        });

        const filePath = model.uri.path || "";
        const abortController = new AbortController();
        activeAbortController = abortController;
        token.onCancellationRequested(() => abortController.abort());

        isRequestInFlight = true;

        try {
          let suggestion = await fetchAICompletion(
            prefix,
            suffix,
            language,
            filePath,
            abortController.signal,
          );

          if (suggestion && suffix) {
            // Pass 1: line-level deduplication
            // Remove any suggestion lines that already exist verbatim in the suffix.
            // This is the main culprit when the model repeats existing code.
            const suffixLineSet = new Set(
              suffix
                .split("\n")
                .map((l: string) => l.trim())
                .filter((l: string) => l.length > 4), // ignore tiny lines like "}"
            );
            const suggestionLines = suggestion.split("\n");
            const deduped = [];
            let trailingRepeat = false;
            for (const line of suggestionLines) {
              if (suffixLineSet.has(line.trim()) && line.trim().length > 4) {
                // Once we hit a line that's already in the suffix we stop —
                // everything after it is also likely repeated.
                trailingRepeat = true;
                break;
              }
              deduped.push(line);
            }
            if (!trailingRepeat || deduped.length > 0) {
              const deduped_str = deduped.join("\n").trimEnd();
              if (deduped_str.trim()) suggestion = deduped_str;
              else suggestion = "";
            }

            // Pass 2: trailing boundary overlap trim (catches partial-line overlaps)
            if (suggestion && suffix.trim()) {
              const trimmedSuffix = suffix.trim();
              for (let i = Math.min(suggestion.length, 300); i > 3; i--) {
                const tail = suggestion.slice(-i);
                if (trimmedSuffix.startsWith(tail.trimStart())) {
                  suggestion = suggestion.slice(0, -i).trimEnd();
                  break;
                }
              }
            }
          }

          // Only cache if not cancelled — aborted requests return "" which
          // would poison the cache and block future suggestions at this position.
          if (!token.isCancellationRequested) {
            if (completionCache.size >= MAX_CACHE_SIZE) {
              const firstKey = completionCache.keys().next().value;
              if (firstKey) completionCache.delete(firstKey);
            }
            completionCache.set(cacheKey, suggestion);
          }

          if (!suggestion || token.isCancellationRequested) {
            return { items: [] };
          }

          return {
            items: [
              {
                insertText: suggestion,
                range: {
                  startLineNumber: position.lineNumber,
                  startColumn: position.column,
                  endLineNumber: position.lineNumber,
                  endColumn: position.column,
                },
              },
            ],
          };
        } finally {
          isRequestInFlight = false;
          activeAbortController = null;
        }
      },
      // Monaco v0.43+ renamed freeInlineCompletions → disposeInlineCompletions.
      // The old name causes an uncaught TypeError on every ghost-text cleanup cycle.
      disposeInlineCompletions: () => {},
    },
  );
}

interface EditorProps {
  initialValue: string | Uint8Array;
  language?: string;
  theme?: string;
  onChange?: (value: string) => void;
  onSave?: (value: string) => void;
  path?: string;
  onFocus?: () => void;
  onBlur?: () => void;
  /** Called when Monaco navigates to a different file (e.g. Go to Definition) */
  onOpenFile?: (path: string, content: string) => void;
}

/**
 * Derive the Monaco-compatible baseUrl and @/* path alias from a file path.
 * WebContainer paths look like: "src/app/page.tsx" or "packages/ui/src/index.ts"
 * We walk up the path segments to find the segment that contains "src" or
 * a tsconfig.json neighbour, defaulting to the root if nothing is found.
 */
function deriveProjectRoot(filePath?: string): string {
  if (!filePath) return "file:///";

  // Normalize: strip leading slash so we always work with relative segments
  const normalized = filePath.replace(/^\/+/, "");
  const parts = normalized.split("/");

  // Find the deepest ancestor that looks like a project root.
  // Heuristic: the segment BEFORE a "src" directory is the project root.
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === "src") {
      // Everything before index i is the project root
      const rootParts = parts.slice(0, i);
      const rootPath = rootParts.length > 0 ? rootParts.join("/") + "/" : "";
      return `file:///${rootPath}`;
    }
  }

  // Fallback: use the filesystem root
  return "file:///";
}

function buildCompilerOptions(monaco: Monaco, filePath?: string) {
  const baseUrl = deriveProjectRoot(filePath);
  // @/* → <projectRoot>/src/*
  const srcBase = baseUrl === "file:///" ? "file:///src/*" : `${baseUrl}src/*`;

  return {
    target: monaco.languages.typescript.ScriptTarget.ESNext,
    allowNonTsExtensions: true,
    moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
    module: monaco.languages.typescript.ModuleKind.CommonJS,
    noEmit: true,
    esModuleInterop: true,
    jsx: monaco.languages.typescript.JsxEmit.ReactJSX,
    allowJs: true,
    typeRoots: ["node_modules/@types"],
    baseUrl,
    paths: {
      "@/*": [srcBase],
      "~/*": [srcBase],
    },
    lib: ["dom", "esnext"],
  };
}

/** Diagnostic codes that are false positives in a WebContainer IDE environment
 * where node_modules/@types are not available to Monaco's virtual FS. */
const IGNORED_DIAGNOSTIC_CODES = [
  2307, // Cannot find module '...' or its corresponding type declarations
  2304, // Cannot find name '...'
  7016, // Could not find a declaration file for module
  2786, // 'X' cannot be used as a JSX component (missing React types)
  2322, // Type '...' is not assignable (prop type mismatches without types)
  2339, // Property '...' does not exist on type
  2345, // Argument of type '...' is not assignable to parameter of type
  2571, // Object is of type 'unknown'
  7006, // Parameter '...' implicitly has an 'any' type
  17004, // Cannot use JSX unless '--jsx' flag is provided
  2774, // This condition will always return true since this function is always defined
  2554, // Expected N arguments, but got M
  2532, // Object is possibly 'undefined'
  2531, // Object is possibly 'null'
  2488, // Type must have a '[Symbol.iterator]()' method that returns an iterator
];

let reactTypeStubRegistered = false;

/**
 * Inject a minimal React + JSX type stub into Monaco's extra libs.
 * This prevents false "cannot be used as JSX component" errors when
 * @types/react is not physically available in Monaco's virtual FS.
 */
function registerReactTypeStubs(monaco: Monaco) {
  if (reactTypeStubRegistered) return;
  reactTypeStubRegistered = true;

  const reactDts = `
declare module 'react' {
  export type ReactNode = ReactChild | ReactFragment | ReactPortal | boolean | null | undefined;
  export type ReactChild = ReactElement | string | number;
  export type ReactFragment = {} | ReactNodeArray;
  export interface ReactNodeArray extends Array<ReactNode> {}
  export interface ReactPortal extends ReactElement { key: Key | null; children: ReactNode; }
  export type Key = string | number;
  export type Ref<T> = RefCallback<T> | RefObject<T> | null;
  export type RefCallback<T> = (instance: T | null) => void;
  export interface RefObject<T> { readonly current: T | null; }
  export interface ReactElement<P = any> { type: any; props: P; key: Key | null; }
  export type FC<P = {}> = FunctionComponent<P>;
  export interface FunctionComponent<P = {}> {
    (props: P): ReactElement<any> | null;
    displayName?: string;
  }
  export type ComponentType<P = {}> = FunctionComponent<P>;
  export function useState<S>(initialState: S | (() => S)): [S, Dispatch<SetStateAction<S>>];
  export function useEffect(effect: EffectCallback, deps?: DependencyList): void;
  export function useCallback<T extends Function>(callback: T, deps: DependencyList): T;
  export function useMemo<T>(factory: () => T, deps: DependencyList | undefined): T;
  export function useRef<T>(initialValue: T): MutableRefObject<T>;
  export function useRef<T>(initialValue: T | null): RefObject<T>;
  export function useRef<T = undefined>(): MutableRefObject<T | undefined>;
  export function useContext<T>(context: Context<T>): T;
  export function useReducer<R extends Reducer<any, any>>(reducer: R, initialState: ReducerState<R>): [ReducerState<R>, Dispatch<ReducerAction<R>>];
  export type Dispatch<A> = (value: A) => void;
  export type SetStateAction<S> = S | ((prevState: S) => S);
  export type EffectCallback = () => (void | (() => void | undefined));
  export type DependencyList = ReadonlyArray<unknown>;
  export interface MutableRefObject<T> { current: T; }
  export interface Context<T> { Provider: Provider<T>; Consumer: Consumer<T>; }
  export type Provider<T> = ComponentType<{ value: T; children?: ReactNode }>;
  export type Consumer<T> = ComponentType<{ children: (value: T) => ReactNode }>;
  export type Reducer<S, A> = (prevState: S, action: A) => S;
  export type ReducerState<R extends Reducer<any, any>> = R extends Reducer<infer S, any> ? S : never;
  export type ReducerAction<R extends Reducer<any, any>> = R extends Reducer<any, infer A> ? A : never;
  export function createContext<T>(defaultValue: T): Context<T>;
  export function memo<P>(Component: FunctionComponent<P>): FunctionComponent<P>;
  export function forwardRef<T, P = {}>(render: (props: P, ref: Ref<T>) => ReactElement | null): FunctionComponent<P & { ref?: Ref<T> }>;
  export interface HTMLAttributes<T> extends AriaAttributes, DOMAttributes<T> { className?: string; id?: string; style?: CSSProperties; [key: string]: any; }
  export interface AriaAttributes { [key: string]: any; }
  export interface DOMAttributes<T> { children?: ReactNode; onClick?: (e: any) => void; onChange?: (e: any) => void; onSubmit?: (e: any) => void; [key: string]: any; }
  export interface CSSProperties { [key: string]: any; }
  export const Fragment: unique symbol;
  export const StrictMode: ComponentType<{ children?: ReactNode }>;
  export const Suspense: ComponentType<{ children?: ReactNode; fallback?: ReactNode }>;
  export default { useState, useEffect, useCallback, useMemo, useRef, useContext, createContext, memo, forwardRef, Fragment, StrictMode, Suspense };
}

declare module 'react/jsx-runtime' {
  export function jsx(type: any, props: any, key?: any): any;
  export function jsxs(type: any, props: any, key?: any): any;
  export const Fragment: unique symbol;
}

declare namespace JSX {
  interface Element {}
  interface IntrinsicElements { [elemName: string]: any; }
  interface ElementAttributesProperty { props: {}; }
  interface ElementChildrenAttribute { children: {}; }
}
`;

  monaco.languages.typescript.typescriptDefaults.addExtraLib(
    reactDts,
    "file:///node_modules/@types/react/index.d.ts",
  );
  monaco.languages.typescript.typescriptDefaults.addExtraLib(
    reactDts,
    "file:///node_modules/react/index.d.ts",
  );
  monaco.languages.typescript.javascriptDefaults.addExtraLib(
    reactDts,
    "file:///node_modules/@types/react/index.d.ts",
  );
}

let emmetRegistered = false;

function registerAllEmmet(monaco: Monaco) {
  if (emmetRegistered) return;
  try {
    emmetHTML(monaco, ["html"]);
    emmetJSX(monaco, ["javascript", "typescript"]);
    emmetCSS(monaco, ["css", "scss", "less"]);
    emmetRegistered = true;
  } catch {
    // Ignore emmet registration errors
  }
}

function getLanguageFromPath(name?: string): string {
  if (!name) return "javascript";
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "html":
    case "htm":
      return "html";
    case "css":
      return "css";
    case "scss":
      return "scss";
    case "less":
      return "less";
    case "ts":
    case "tsx":
      return "typescript";
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
      return "javascript";
    case "json":
      return "json";
    case "md":
    case "mdx":
      return "markdown";
    case "py":
      return "python";
    case "yaml":
    case "yml":
      return "yaml";
    case "xml":
    case "svg":
      return "xml";
    case "sh":
    case "bash":
      return "shell";
    case "sql":
      return "sql";
    case "graphql":
    case "gql":
      return "graphql";
    case "dockerfile":
      return "dockerfile";
    case "vue":
      return "html";
    default:
      if (name.toLowerCase() === "dockerfile") return "dockerfile";
      if (name.toLowerCase().includes(".gitignore")) return "plaintext";
      if (name.toLowerCase().includes(".env")) return "plaintext";
      return "plaintext";
  }
}

export default function CodeEditor({
  initialValue,
  theme: themeProp = "vs-dark",
  onSave,
  onChange,
  path,
  onFocus,
  onBlur,
  onOpenFile,
}: EditorProps) {
  const editorRef = useRef<any>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const isTypingRef = useRef(false);
  const typingTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastReportedContentRef = useRef<string>("");

  const {
    fontSize,
    theme: storeTheme,
    showLineNumbers,
    wordWrap,
    emmetEnabled,
    isAutoSave,
    autoSaveDelay,
  } = useIDEStore();

  const themeToUse = storeTheme || themeProp;
  const saveDebounceTimerRef = useRef<NodeJS.Timeout | null>(null);
  const latestOnSave = useRef(onSave);
  latestOnSave.current = onSave;

  const displayValue =
    typeof initialValue === "string"
      ? initialValue
      : new TextDecoder().decode(initialValue);

  useEffect(() => {
    lastReportedContentRef.current = displayValue;
  }, [displayValue]);

  useEffect(() => {
    return () => {
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      if (saveDebounceTimerRef.current) clearTimeout(saveDebounceTimerRef.current);
    };
  }, []);

  // Re-apply TypeScript compiler options (especially @/* path alias) whenever
  // the active file changes — this handles multi-project workspaces where each
  // project has its own src/ root (e.g., NetflixClone vs NexIDE).
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    const opts = buildCompilerOptions(monaco, path);
    monaco.languages.typescript.typescriptDefaults.setCompilerOptions(opts);
    monaco.languages.typescript.javascriptDefaults.setCompilerOptions(opts);
  }, [path]);

  useEffect(() => {
    if (!editorRef.current || !monacoRef.current) return;
    const editor = editorRef.current;
    const model = editor.getModel();
    if (!model) return;
    const currentValue = editor.getValue();
    if (displayValue !== currentValue && !isTypingRef.current) {
      const position = editor.getPosition();
      const scrollTop = editor.getScrollTop();
      model.pushEditOperations(
        [],
        [{ range: model.getFullModelRange(), text: displayValue }],
        () => null,
      );
      if (position) {
        requestAnimationFrame(() => {
          editor.setPosition(position);
          editor.setScrollTop(scrollTop);
        });
      }
      lastReportedContentRef.current = displayValue;
    }
  }, [displayValue]);

  const handleBeforeMount: BeforeMount = useCallback(
    (monaco: Monaco) => {
      if (emmetEnabled) registerAllEmmet(monaco);
      registerThemes(monaco);
      // Inject React type stubs early so JSX is understood from the first render
      registerReactTypeStubs(monaco);
    },
    [emmetEnabled],
  );

  function handleEditorDidMount(editor: any, monaco: Monaco) {
    editorRef.current = editor;
    monacoRef.current = monaco;
    if (typeof window !== "undefined") {
      (window as any).monaco = monaco;
    }

    if (emmetEnabled) registerAllEmmet(monaco);
    registerInlineCompletionProvider(monaco);

    const model = editor.getModel();
    if (model && path) {
      const expectedLang = getLanguageFromPath(path);
      const actualLang = model.getLanguageId();
      if (actualLang !== expectedLang) {
        monaco.editor.setModelLanguage(model, expectedLang);
      }
    }

    const compilerOptions = buildCompilerOptions(monaco, path);
    monaco.languages.typescript.typescriptDefaults.setCompilerOptions(
      compilerOptions,
    );
    monaco.languages.typescript.javascriptDefaults.setCompilerOptions(
      compilerOptions,
    );
    // Allow Monaco to validate across models without strict module resolution errors
    monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: false,
      noSyntaxValidation: false,
      diagnosticCodesToIgnore: IGNORED_DIAGNOSTIC_CODES,
    });
    monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: false,
      noSyntaxValidation: false,
      diagnosticCodesToIgnore: IGNORED_DIAGNOSTIC_CODES,
    });
    // Inject React type stubs so JSX elements don't show false red lines
    registerReactTypeStubs(monaco);

    // ──────────────────────────────────────────────
    // Intercept "Go to Definition" for node_modules
    // ──────────────────────────────────────────────
    // When Monaco resolves a definition to a file URI that contains
    // node_modules, we fetch it on-demand from the PTY server which
    // has access to the host filesystem.
    const editorService = (editor as any)._codeEditorService;
    if (editorService) {
      const origOpenCodeEditor = editorService.openCodeEditor?.bind(editorService);
      editorService.openCodeEditor = async (
        input: any,
        source: any,
        sideBySide?: boolean,
      ) => {
        const targetUri = input?.resource;
        if (targetUri) {
          const uriStr = targetUri.toString();
          const uriPath = targetUri.path || "";

          // Check if this is a node_modules file
          if (uriPath.includes("node_modules/") || uriPath.includes("node_modules\\")) {
            // Extract the relative path: strip leading file:/// and slashes
            let relativePath = uriPath.replace(/^\/+/, "");

            // Ensure it starts with node_modules/
            const nmIndex = relativePath.indexOf("node_modules/");
            if (nmIndex >= 0) {
              relativePath = relativePath.substring(nmIndex);
            }

            console.log(`[Editor] Go-to-Definition intercepted for: ${relativePath}`);

            // Check if model already exists
            let model = monaco.editor.getModel(targetUri);

            if (!model) {
              // Request file from host via PTY server through a window event
              const fileData = await new Promise<{ content: string } | null>(
                (resolve) => {
                  const handleResponse = (e: Event) => {
                    const detail = (e as CustomEvent).detail;
                    if (detail?.path === relativePath) {
                      window.removeEventListener(
                        "pty-file-response",
                        handleResponse,
                      );
                      resolve(detail);
                    }
                  };

                  window.addEventListener(
                    "pty-file-response",
                    handleResponse,
                  );

                  // Dispatch request to shell context
                  window.dispatchEvent(
                    new CustomEvent("pty-file-request", {
                      detail: { path: relativePath },
                    }),
                  );

                  // Timeout after 8 seconds
                  setTimeout(() => {
                    window.removeEventListener(
                      "pty-file-response",
                      handleResponse,
                    );
                    resolve(null);
                  }, 8000);
                },
              );

              if (fileData?.content) {
                const lang = getLanguageFromPath(relativePath);
                model = monaco.editor.createModel(
                  fileData.content,
                  lang,
                  targetUri,
                );
                console.log(
                  `[Editor] Created model for node_modules file: ${relativePath}`,
                );
              } else {
                console.warn(
                  `[Editor] Could not fetch node_modules file: ${relativePath}`,
                );
                // Fall through to original handler
              }
            }

            // If we have a model, open it in the current editor
            if (model) {
              editor.setModel(model);

              // Jump to the specific position if requested
              if (input.options?.selection) {
                const sel = input.options.selection;
                editor.revealLineInCenter(
                  sel.startLineNumber || sel.selectionStartLineNumber || 1,
                );
                editor.setPosition({
                  lineNumber: sel.startLineNumber || sel.selectionStartLineNumber || 1,
                  column: sel.startColumn || sel.selectionStartColumn || 1,
                });
              }

              // Notify parent that we opened a node_modules file
              if (onOpenFile) {
                onOpenFile(relativePath, model.getValue());
              }

              return editor;
            }
          }
        }

        // Fall back to the original handler for non-node_modules files
        if (origOpenCodeEditor) {
          return origOpenCodeEditor(input, source, sideBySide);
        }
        return null;
      };
    }

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, async () => {
      const val = editor.getValue();
      if (saveDebounceTimerRef.current) clearTimeout(saveDebounceTimerRef.current);
      try {
        await latestOnSave.current?.(val);
      } catch (error) {
        console.error("Save failed:", error);
      }
    });

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Space, () => {
      editor.trigger("keyboard", "editor.action.triggerSuggest", {});
    });

    if (emmetEnabled) {
      editor.addCommand(
        monaco.KeyCode.Tab,
        () => {
          const model = editor.getModel();
          const position = editor.getPosition();
          if (!model || !position) {
            editor.trigger("source", "editor.action.indentLines", null);
            return;
          }
          const lineContent = model.getLineContent(position.lineNumber);
          const beforeCursor = lineContent.substring(0, position.column - 1);
          if (beforeCursor.length > 0 && /\S$/.test(beforeCursor)) {
            editor.trigger("emmet", "editor.action.triggerSuggest", {});
          } else {
            editor.trigger("source", "editor.action.indentLines", null);
          }
        },
        "editorTextFocus && !suggestWidgetVisible && !editorHasSelection && !inSnippetMode && !editorTabMovesFocus && !inlineSuggestionVisible",
      );
    }

    editor.addCommand(
      monaco.KeyCode.Tab,
      () => {
        editor.trigger("keyboard", "editor.action.inlineSuggest.commit", {});
      },
      "editorTextFocus && inlineSuggestionVisible",
    );

    editor.onDidChangeModelContent((e: any) => {
      isTypingRef.current = true;
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = setTimeout(() => {
        isTypingRef.current = false;
      }, 2000);
      if (path && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("user-edit", { detail: path }));
      }

      // Monaco doesn't auto-trigger provideInlineCompletions on a new empty line
      // because there are no typed characters — only cursor movement. We detect a
      // plain Enter press and manually fire the inline suggest trigger so the AI
      // can suggest code based on the context above the cursor.
      const isPlainNewline =
        e.changes.length === 1 &&
        (e.changes[0].text === "\n" || e.changes[0].text === "\r\n");
      if (isPlainNewline) {
        setTimeout(() => {
          if (editor.hasTextFocus()) {
            editor.trigger("keyboard", "editor.action.inlineSuggest.trigger", {});
          }
        }, 120);
      }
    });

    editor.onDidFocusEditorText(() => onFocus?.());
    editor.onDidBlurEditorText(() => onBlur?.());
    editor.focus();
  }

  const handleChange = (value: string | undefined) => {
    const newValue = value || "";
    if (newValue !== lastReportedContentRef.current) {
      lastReportedContentRef.current = newValue;
      onChange?.(newValue);
      
      if (isAutoSave && onSave) {
        if (saveDebounceTimerRef.current) {
          clearTimeout(saveDebounceTimerRef.current);
        }
        saveDebounceTimerRef.current = setTimeout(async () => {
          try {
            // A newer editor value takes precedence, even if its save is still waiting.
            if (newValue === lastReportedContentRef.current) {
              await latestOnSave.current?.(newValue);
            }
          } catch (e) {
            console.error("Auto-save failed:", e);
          }
        }, autoSaveDelay);
      }
    }
  };

  return (
    <div
      className={`h-full w-full border-t border-white/5 transition-all duration-300 ${path ? "editor-glow-active" : ""}`}
    >
      <div className="h-full">
        <Editor
          height="100%"
          path={path}
          language={getLanguageFromPath(path)}
          defaultValue={displayValue}
          theme={themeToUse}
          beforeMount={handleBeforeMount}
          onMount={handleEditorDidMount}
          onChange={handleChange}
          options={{
            fontSize: fontSize || 14,
            fontFamily: "'Consolas', 'Menlo', 'Liberation Mono', monospace",
            fontLigatures: true,
            minimap: { enabled: true },
            padding: { top: 16 },
            automaticLayout: true,
            lineNumbers: showLineNumbers ? "on" : "off",
            glyphMargin: true,
            folding: true,
            wordWrap: wordWrap,
            scrollBeyondLastLine: false,
            renderWhitespace: "selection",
            stickyScroll: { enabled: true },
            smoothScrolling: true,
            mouseWheelZoom: true,
            tabSize: 2,
            autoClosingBrackets: "always",
            autoClosingQuotes: "always",
            autoIndent: "full",
            // @ts-ignore
            autoClosingTags: true,
            linkedEditing: true,
            bracketPairColorization: { enabled: true },
            formatOnType: false,
            formatOnPaste: true,
            suggestOnTriggerCharacters: true,
            acceptSuggestionOnEnter: "on",
            acceptSuggestionOnCommitCharacter: true,
            tabCompletion: "on",
            wordBasedSuggestions: "allDocuments",
            wordBasedSuggestionsOnlySameLanguage: true,
            snippetSuggestions: "inline",
            suggestSelection: "first",
            quickSuggestions: { other: true, comments: true, strings: true },
            quickSuggestionsDelay: 100,
            suggest: {
              showKeywords: true,
              showSnippets: true,
              showFunctions: true,
              showConstructors: true,
              showFields: true,
              showVariables: true,
              showClasses: true,
              showInterfaces: true,
              showModules: true,
              showProperties: true,
              showEvents: true,
              showOperators: true,
              showUnits: true,
              showValues: true,
              showConstants: true,
              showEnums: true,
              showEnumMembers: true,
              showColors: true,
              showFiles: true,
              showReferences: true,
              showFolders: true,
              showTypeParameters: true,
              showMethods: true,
              showStructs: true,
              showWords: true,
              filterGraceful: true,
              localityBonus: true,
              shareSuggestSelections: true,
              snippetsPreventQuickSuggestions: false,
              showIcons: true,
              preview: true,
              previewMode: "subwordSmart",
              showStatusBar: true,
              insertMode: "insert",
              showDeprecated: false,
            },
            parameterHints: { enabled: true, cycle: true },
            guides: {
              indentation: true,
              bracketPairs: true,
              bracketPairsHorizontal: true,
              highlightActiveBracketPair: true,
              highlightActiveIndentation: true,
            },
            hover: { enabled: true, delay: 300 },
            stablePeek: true,
            inlineSuggest: { enabled: true },
            unicodeHighlight: { ambiguousCharacters: false },
          }}
        />
      </div>
    </div>
  );
}
