// baohe 探测/执行层：所有对宝盒的动作都收敛在这里。
// 只依赖本机既有设施：baohe-auth CLI（~/.local/bin）、launchd 守护、认证门户 10.10.9.2。
import { spawn, execFile } from "node:child_process";
import { readFile, stat, open } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const APP_PATH = "/Applications/宝盒lite.app";
const MAIN_JS = APP_PATH + "/Contents/Resources/app/dist/main.js";
const BACKUP_JS = MAIN_JS + ".original";
const CLI = path.join(os.homedir(), ".local/bin/baohe-auth");
const LOG = path.join(os.homedir(), "Library/Logs/baohe-auth.log");
const ERR_LOG = path.join(os.homedir(), "Library/Logs/baohe-auth.err.log");
const PORTAL = "http://10.10.9.2";
const LABEL = "com.zto.baohe-auth";
const NOON_LABEL = "local.baohe.network-recovery.noon";
const PATCH_MARKER = "BAOHE_AUTH_PATCH_V1";
const REAUTH_URL = "ztoimbox://reauth";

function run(file, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, out: String(stdout || ""), err: String(stderr || "") });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 全部探测走 node:http/https 直连：Bun 的 fetch 会读 HTTP_PROXY/ALL_PROXY 环境变量，
// 代理出口没过校园网 NAC 时 10.10.9.2 会被门户劫持成 AC 重定向页，面板于是把
// 「代理链路问题」报成「未认证/被重定向」（2026-12-04 实证：NO_PROXY 有 CIDR 时 Bun
// 直连、否则走代理；node:http 无视这些环境变量）。宝盒探针必须贴着本机网络栈。
const http = await import("node:http");
const https = await import("node:https");

function rawGet(urlStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    const mod = urlStr.startsWith("https:") ? https : http;
    const req = mod.get(urlStr, { timeout: timeoutMs }, (res) => {
      let size = 0;
      const chunks = [];
      res.on("data", (c) => { size += c.length; if (size <= 4096) chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

async function fetchWithTimeout(url, timeoutMs) {
  try {
    const r = await rawGet(url, timeoutMs);
    return { ok: true, status: r.status, text: r.text.slice(0, 300) };
  } catch (e) {
    return { ok: false, status: 0, text: String(e?.cause?.code || e?.message || e) };
  }
}

async function probePortal(timeoutMs = 1500) {
  const r = await fetchWithTimeout(`${PORTAL}/?t=${Date.now()}`, timeoutMs);
  if (!r.ok) return { authed: false, detail: `门户不可达: ${r.text}` };
  if (r.text.includes("network is connected")) return { authed: true, detail: "network is connected" };
  return { authed: false, detail: `未认证/被重定向: ${r.text.slice(0, 120) || "(空响应)"}` };
}

async function probeInternet(timeoutMs = 2500) {
  const r = await fetchWithTimeout("https://223.5.5.5/resolve?name=www.baidu.com&type=A", timeoutMs);
  if (r.ok && r.status === 200 && r.text.includes('"Status"')) return { ok: true, detail: "DoH 解析正常 (223.5.5.5)" };
  return { ok: false, detail: r.ok ? `HTTP ${r.status}` : r.text };
}

async function appStatus() {
  const pg = await run("/usr/bin/pgrep", ["-f", "宝盒lite.app/Contents/MacOS/宝盒lite"]);
  const pid = pg.out.split("\n").map((s) => s.trim()).filter(Boolean)[0] || null;
  if (!pid) return { running: false, pid: null, detail: "未运行" };
  const ps = await run("/bin/ps", ["-p", pid, "-o", "lstart="]);
  let version = "";
  try {
    const pkg = JSON.parse(await readFile(APP_PATH + "/Contents/Resources/app/package.json", "utf8"));
    version = pkg.version || "";
  } catch { /* 版本读不到就算了 */ }
  return { running: true, pid, started: ps.out.trim(), version, detail: `PID ${pid}${version ? " · " + version : ""}` };
}

async function patchStatus() {
  // 补丁状态以 CLI 的版本化备份为准（备份按客户端版本隔离，见 baohe_auth/patcher.py）
  try {
    if (existsSync(CLI)) {
      const r = await run(CLI, ["patch", "status", "--json"], 10000);
      if (r.code === 0) {
        const j = JSON.parse(r.out);
        return {
          patched: !!j.patched,
          backup: !!j.backup_exists,
          version: j.client_version || "?",
          detail: j.patched
            ? "已注入（夜间断网已解除 + 无头重连可用）"
            : "未注入（夜间 00:00~06:00 会强制断网）",

        };
      }
    }
  } catch { /* 落到下面的直接读文件 */ }
  try {
    const c = await readFile(MAIN_JS, "utf8");
    const patched = c.includes(PATCH_MARKER) && c.includes("ztoimbox://reauth");
    return { patched, backup: existsSync(BACKUP_JS), version: "?", detail: patched ? "已注入" : "未注入" };
  } catch (e) {
    return { patched: false, backup: false, version: "?", detail: `main.js 读取失败: ${e.message}` };
  }
}

async function daemonStatus() {
  // launchd 守护 com.zto.baohe-auth 已被本插件内置守望取代；这里只报告旧守护残余状态
  const pg = await run("/usr/bin/pgrep", ["-f", "baohe-auth watch"]);
  const pid = pg.out.split("\n").map((s) => s.trim()).filter(Boolean)[0] || null;
  const plist = path.join(os.homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
  let launchd = "未安装（已由插件守望接管）";
  if (existsSync(plist)) {
    const lc = await run("/bin/launchctl", ["list", LABEL]);
    const out = lc.out;
    const pid2 = out.match(/"PID" = (\d+)/)?.[1];
    const last = out.match(/"LastExitStatus" = (\d+)/)?.[1];
    launchd = lc.code === 0
      ? (pid2 ? `旧守护仍在运行（PID ${pid2}）—— 建议移除` : `旧守护已加载未运行（退出码 ${last ?? "?"}）—— 建议卸载`)
      : "旧守护 plist 存在但未加载 —— 建议卸载";
  }
  return {
    watching: !!pid,
    legacyPid: pid,
    launchd,
    cli: existsSync(CLI),
    detail: pid ? `旧 launchd 守护仍在跑（PID ${pid}）` : "旧 launchd 守护已停（守望由本插件承担）",
  };
}

async function patchRestore() {
  // 还原当前版本的原始 main.js（撤销补丁）。备份按客户端版本隔离，
  // 宝盒升级后不会拿旧版备份把客户端降回去。
  if (!existsSync(CLI)) return { ok: false, out: "", err: "找不到 ~/.local/bin/baohe-auth" };
  const r = await run(CLI, ["patch", "restore"], 30000);
  if (r.code === 0) await patchAutoControl(false); // 用户手动还原 = 别再偷偷注回来
  return { ok: r.code === 0, out: r.out, err: r.err };
}

async function tailFile(file, bytes = 12000) {
  try {
    const st = await stat(file);
    const fh = await open(file, "r");
    try {
      const start = Math.max(0, st.size - bytes);
      const buf = Buffer.alloc(st.size - start);
      await fh.read(buf, 0, buf.length, start);
      return buf.toString("utf8").split("\n").filter(Boolean).slice(-40).join("\n");
    } finally {
      await fh.close();
    }
  } catch {
    return "";
  }
}

async function logs() {
  const [out, err] = await Promise.all([tailFile(LOG), tailFile(ERR_LOG)]);
  return { out, err };
}

async function reauth() {
  const before = await probePortal(1200);
  const r = await run("/usr/bin/open", [REAUTH_URL], 5000);
  await sleep(2500);
  const after = await probePortal(1500);
  return { triggered: r.code === 0, before, after };
}

async function patchApply() {
  if (!existsSync(CLI)) return { ok: false, out: "", err: "找不到 ~/.local/bin/baohe-auth" };
  const r = await run(CLI, ["patch", "apply"], 30000);
  if (r.code === 0) await patchAutoControl(true); // 手动注入 = 明确要补丁开着
  return { ok: r.code === 0, out: r.out, err: r.err };
}

async function patchAutoControl(on) {
  const w = await import("./watcher.mjs");
  const v = w.setPatchAuto(!!on);
  return { ok: true, patchAuto: v, watcher: w.status() };
}

async function watcherControl(action) {
  // 守望已内置进插件宿主（lib/watcher.mjs），启停直达，不再经 launchd
  const w = await import("./watcher.mjs");
  if (action === "start") w.start();
  else if (action === "stop") w.stop();
  await sleep(300);
  return { ok: true, watcher: w.status() };
}

async function appRestart() {
  await run("/usr/bin/killall", ["宝盒lite"], 5000);
  await sleep(2000);
  const r = await run("/usr/bin/open", ["-a", "宝盒lite"], 8000);
  await sleep(4000);
  const st = await appStatus();
  return { ok: r.code === 0, app: st };
}

export async function status() {
  const w = await import("./watcher.mjs");
  const [app, portal, internet, patch, legacy, log] = await Promise.all([
    appStatus().catch((e) => ({ detail: "探测失败: " + e.message })),
    probePortal().catch((e) => ({ authed: false, detail: e.message })),
    probeInternet().catch((e) => ({ ok: false, detail: e.message })),
    patchStatus().catch((e) => ({ detail: e.message })),
    daemonStatus().catch((e) => ({ detail: e.message })),
    logs().catch(() => ({ out: "", err: "" })),
  ]);
  return { app, portal, internet, patch, daemon: legacy, watcher: w.status(), log, at: new Date().toISOString() };
}

export const actions = { reauth, patchApply, patchRestore, patchAutoControl, watcherControl, appRestart, status, logs };
