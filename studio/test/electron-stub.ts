// Stands in for "electron" when main-process code is tested under plain node (build.mjs swaps it in for teach-test.js).
// Nothing starts: the app never becomes ready, so no window, no bridge and no capture engine.
export const handlers = new Map<string, (...a: any[]) => any>();
export const sent: { channel: string; payload: any }[] = [];
export const opened: string[] = [];
export let onSend: ((channel: string, payload: any) => void) | undefined;
export const setOnSend = (f: typeof onSend) => { onSend = f; };

const window = { isDestroyed: () => false, webContents: { send(channel: string, payload: any) { sent.push({ channel, payload }); onSend?.(channel, payload); } } };

export const app = {
  commandLine: { appendSwitch() {} }, setName() {}, exit() {}, quit() {}, on() {}, requestSingleInstanceLock: () => true,
  whenReady: () => new Promise<void>(() => {}), getAppPath: () => process.cwd(), getPath: () => process.env.TEACH_TEST_DIR!,
};
export const ipcMain = { handle(channel: string, f: (...a: any[]) => any) { handlers.set(channel, f); } };
export class BrowserWindow { static getAllWindows() { return [window]; } }
export class Notification { static isSupported() { return false; } show() {} }
export const shell = { openExternal(url: string) { opened.push(url); return Promise.resolve(); }, async trashItem() {}, showItemInFolder() {}, openPath() {} };
export const Menu = {}, dialog = {}, powerSaveBlocker = {}, contextBridge = {}, ipcRenderer = {};
