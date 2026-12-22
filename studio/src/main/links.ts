// Links open in the browser, never in Studio's own window.
//
// The Teach tab shows lesson pages, and they are full of links. A click used to load the link in place of Studio: no Stop
// button, no way back, and the recording still running behind it.
import { shell, type BrowserWindow } from "electron";

export function openLinksOutside(win: BrowserWindow) {
  const outside = (url: string) => { if (/^(https?|mailto):/i.test(url)) shell.openExternal(url).catch(() => {}); };
  win.webContents.setWindowOpenHandler(({ url }) => { outside(url); return { action: "deny" }; });
  // only the page itself can cause this one; loadFile() and the menu's Reload do not
  win.webContents.on("will-navigate", (e) => { e.preventDefault(); outside(e.url); });
}
