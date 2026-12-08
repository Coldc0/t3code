import { ipcMain } from "electron";
import { metrics } from "./metrics.mjs";

// 只接受本地主窗口的会话路由。远程环境不能借用本机账号的读数。
ipcMain.handle("t3-meter:read", async (event, environment, thread) => {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame || !frame.url.startsWith("t3code://app/"))
    return null;
  if (typeof environment !== "string" || typeof thread !== "string" || thread.length > 256)
    return null;
  try {
    return await metrics(environment, thread);
  } catch {
    return null;
  }
});
