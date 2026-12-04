import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import { EVENT_CHANNELS, type EventChannel, INVOKE_CHANNELS, type InvokeChannel } from "../shared/channels";

/**
 * The only API the app renderer gets. Channels are allow-listed; payloads are validated again in main. Target
 * pages never get this preload.
 */
const api = {
  invoke(channel: InvokeChannel, payload?: unknown): Promise<unknown> {
    if (!INVOKE_CHANNELS.includes(channel)) return Promise.reject(new Error(`unknown channel ${channel}`));
    return ipcRenderer.invoke(channel, payload ?? {});
  },
  on(channel: EventChannel, listener: (payload: unknown) => void): () => void {
    if (!EVENT_CHANNELS.includes(channel)) throw new Error(`unknown channel ${channel}`);
    const wrapped = (_e: IpcRendererEvent, payload: unknown) => listener(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
};

export type SqaApi = typeof api;
contextBridge.exposeInMainWorld("sqa", api);
