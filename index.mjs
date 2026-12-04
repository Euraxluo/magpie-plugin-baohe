// @euraxluo/magpie-plugin-baohe：在 magpie 窗口里加一个「宝盒网络」页面。
//
// 三件事：
//   1. 作为 OpenCode v1 插件被 magpie 的 Bun 宿主加载。
//   2. 加载即启动内置守望（lib/watcher.mjs）—— 本插件取代 launchd 守护 com.zto.baohe-auth：
//      断网三源检测 + 无头协议重连 + UI 点击兜底 + 补丁自动重打。
//   3. 起本地 HTTP 服务（默认 127.0.0.1:3491），窗口里的页面把自己导航过来，
//      面板与 magpie 主题同源直连，可看守望状态/手动触发动作/启停守望。
import "./lib/watcher.mjs";
import { startServer } from "./lib/server.mjs";

const DEFAULT_PORT = 3491;
const RETRY_MS = 1000;
let current = null; // { port, close }
let task = null; // { port, cancelled, promise } — the one bind loop, so a caller and a hook don't race

function pickPort(options) {
  const p = Number(options?.port);
  return p > 0 && p <= 65535 ? p : DEFAULT_PORT;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// magpie restarts hosts by running the new one beside the old one until the old
// one's calls finish, so for a moment both load this plugin and the second host
// gets EADDRINUSE from the first host's server. Giving up there left the page
// dead after every update (the old host exited, and nobody bound the port again).
// Keep trying: the port frees as soon as the old host ends, and an independent
// `node serve.mjs` is replaced the same way when it exits.
function ensureServer(options) {
  const port = pickPort(options);
  if (current && current.port === port) return Promise.resolve(current);
  if (task && task.port === port) return task.promise;
  if (task) task.cancelled = true;

  const t = { port, cancelled: false, promise: null };
  t.promise = (async () => {
    if (current) {
      const old = current;
      current = null;
      await old.close().catch(() => null);
    }
    let announced = false;
    for (;;) {
      if (t.cancelled) return null;
      try {
        const server = await startServer({ options: { port } });
        if (t.cancelled) {
          await server.close().catch(() => null);
          return null;
        }
        current = server;
        console.log(`[magpie-plugin-baohe] listening on http://127.0.0.1:${current.port}`);
        return server;
      } catch (e) {
        if (e?.code !== "EADDRINUSE") throw e;
        if (!announced) {
          announced = true;
          console.log(`[magpie-plugin-baohe] port ${port} is held by the previous plugin host; waiting to take over`);
        }
        await sleep(RETRY_MS);
      }
    }
  })().finally(() => {
    if (task === t) task = null;
  });
  task = t;
  return t.promise;
}

ensureServer({ port: DEFAULT_PORT }).catch((e) => console.error("[magpie-plugin-baohe] could not start:", e?.message || e));

export default {
  id: "baohe",
  server: (input, options) => {
    // Don't make the host wait on a port the previous host may hold for a while.
    ensureServer(options || { port: DEFAULT_PORT }).catch((e) =>
      console.error("[magpie-plugin-baohe] restart failed:", e?.message || e)
    );
    return {};
  },
};
