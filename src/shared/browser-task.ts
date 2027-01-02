import { workspaceHttpUrl } from './workspace-web';

// The TypeBox command schema lives in `browser-task-schema.ts`: keeping it out of this module
// keeps TypeBox (and its top-level schema build) out of the renderer's startup bundle.
export type { BrowserTaskCommand } from './browser-task-schema';

export const BROWSER_TASK_PARTITION = 'pi-browser-task-';
/** The model-facing tool that drives the visible browser task. */
export const BROWSER_TASK_TOOL = 'pidesk_browser_task';
export const browserTaskPartition = (id: string, privateMode = false): string =>
  `${BROWSER_TASK_PARTITION}${privateMode ? 'private-' : ''}${id}`;
export const BROWSER_POINTER_BUTTONS = ['left', 'right', 'middle'] as const;
export const BROWSER_SECONDARY_ACTIONS = ['contextmenu', 'expand', 'collapse'] as const;
export const BROWSER_SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
export const BROWSER_CONTENT_FORMATS = ['html', 'markdown', 'text', 'json'] as const;
export type BrowserTaskPointerButton = (typeof BROWSER_POINTER_BUTTONS)[number];
export type BrowserTaskSecondaryAction = (typeof BROWSER_SECONDARY_ACTIONS)[number];
export type BrowserTaskScrollDirection = (typeof BROWSER_SCROLL_DIRECTIONS)[number];
export type BrowserTaskContentFormat = (typeof BROWSER_CONTENT_FORMATS)[number];
export type BrowserTaskDecision = 'approve' | 'resume' | 'cancel';

export interface BrowserTaskTabInfo {
  tabId: string;
  url: string;
  title?: string;
  active: boolean;
  privateMode: boolean;
}

export interface BrowserTaskDialog {
  type: string;
  message: string;
  defaultPrompt?: string;
}

export interface BrowserTaskWebTool {
  toolId: string;
  name?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: unknown;
}

/** The CSS viewport the AI asked the visible page to emulate; absent means the pane's own size. */
export interface BrowserTaskViewport {
  width: number;
  height: number;
}

export interface BrowserTaskView {
  id: string;
  origin: string;
  url: string;
  phase: 'approval' | 'opening' | 'active' | 'paused';
  instructions?: string;
  viewport?: BrowserTaskViewport;
  tabs: BrowserTaskTabInfo[];
  activeTabId: string | null;
}

export interface BrowserTaskReply {
  tab: string;
  tabId?: string;
  message: string;
  url?: string;
  title?: string;
  page?: unknown;
  screenshot?: BrowserTaskScreenshot;
  result?: unknown;
  content?: string;
  format?: BrowserTaskContentFormat;
  truncated?: boolean;
  tabs?: BrowserTaskTabInfo[];
  activeTabId?: string | null;
  capability?: 'supported' | 'unsupported';
  tools?: BrowserTaskWebTool[];
  dialog?: BrowserTaskDialog;
  viewport?: BrowserTaskViewport;
}

export interface BrowserTaskScreenshot {
  mimeType: 'image/png' | 'image/jpeg';
  data: string;
}

/** An explicitly approved local development origin, not the machine's general network. */
export function browserTaskUrl(input: string): URL | null {
  const url = workspaceHttpUrl(input);
  if (!url) return null;
  const parsed = new URL(url);
  return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) && parsed.port ? parsed : null;
}
