import type { Controller } from "@sqa/shared";

export interface BrowserFrame {
  data: Buffer;
  width: number;
  height: number;
  at: number;
}

/**
 * How the authoritative browser is shown to the user. The Electron host shows the page natively in a
 * WebContentsView, so frames are only used for thumbnails and recordings; a streaming implementation could render
 * frames in the renderer instead.
 */
export interface BrowserPresentation {
  start(): Promise<void>;
  presentFrame(frame: BrowserFrame): Promise<void>;
  setController(controller: Controller): Promise<void>;
  stop(): Promise<void>;
}
