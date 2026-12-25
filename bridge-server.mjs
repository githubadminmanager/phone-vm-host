#!/usr/bin/env node
/**
 * bridge-server.mjs - Local HTTP + WebSocket VNC Proxy for the PhoneVM Android App.
 * Zero external npm dependencies (uses only Node.js built-ins).
 *
 * Listens on 127.0.0.1:7681 (loopback only, never exposed to external network).
 * - GET  /api/status          -> Detects installed components (QEMU, phonevm, agy, MCP, VMs, downloads)
 * - GET  /api/vms             -> List VMs as structured JSON
 * - POST /api/vms/create      -> Create a VM (with RAM, CPU, disk, OS, arch, ISO)
 * - POST /api/vms/start       -> Start a VM
 * - POST /api/vms/stop        -> Stop a VM
 * - POST /api/vms/delete      -> Delete a VM
 * - POST /api/vms/exec        -> Execute a command inside a VM via SSH
 * - POST /api/vms/send-key    -> Send a key/combo via QMP
 * - POST /api/iso/download    -> Download preset ISO (e.g. Alpine Linux) with progress tracking
 * - GET  /api/iso/list        -> List ISO files in ~/ and ~/storage/downloads
 * - POST /api/setup/run       -> Trigger setup steps (install agy, wire MCP, start agy --hub)
 * - WS   /ws/vnc?port=5901    -> Raw WebSocket <-> TCP bridge for built-in VNC viewer (RFB 3.8)
 */

import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = "127.0.0.1";
const PORT = Number(process.env.PHONEVM_BRIDGE_PORT || 7681);
const HOME = os.homedir();
const PHONEVM_BIN = process.env.PHONEVM_BIN || path.join(__dirname, "phonevm");
const VMS_DIR = path.join(process.env.PHONEVM_HOME || path.join(HOME, ".phonevm"), "vms");

const downloadJobs = new Map();
let agyHubProcess = null;
let agyHubUrl = null;

function commandExists(cmd) {
  const dirs = (process.env.PATH || "").split(":").concat([
    path.join(HOME, ".local/bin"),
    "/data/data/com.termux/files/usr/bin",
  ]);
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, cmd);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return null;
}

function listVmsStructured() {
  const result = [];
  if (!fs.existsSync(VMS_DIR)) return result;
  for (const entry of fs.readdirSync(VMS_DIR)) {
    const dir = path.join(VMS_DIR, entry);
    const confPath = path.join(dir, "vm.conf");
    if (!fs.existsSync(confPath)) continue;
    const cfg = {};
    for (const line of fs.readFileSync(confPath, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)="?(.*?)"?$/);
      if (m) cfg[m[1]] = m[2];
    }
    let running = false;
    let pid = null;
    const pidFile = path.join(dir, "qemu.pid");
    if (fs.existsSync(pidFile)) {
      const raw = fs.readFileSync(pidFile, "utf8").trim();
      if (raw) {
        pid = Number(raw);
        try {
          process.kill(pid, 0);
          running = true;
        } catch {}
      }
    }
    result.push({
      name: cfg.VM_NAME || entry,
      os: cfg.VM_OS || "linux",
      arch: cfg.VM_ARCH || "x86_64",
      ram: Number(cfg.VM_RAM || 4096),
      cpus: Number(cfg.VM_CPUS || 4),
      disk: cfg.VM_DISK_SIZE || "20G",
      iso: cfg.VM_ISO || "",
      vncPort: Number(cfg.VM_VNC_PORT || 5901),
      sshPort: Number(cfg.VM_SSH_PORT || 2222),
      rdpPort: Number(cfg.VM_RDP_PORT || 3389),
      sshUser: cfg.VM_SSH_USER || "user",
      running,
      pid: running ? pid : null,
    });
  }
  return result;
}

function listIsoFiles() {
  const dirs = [
    HOME,
    path.join(HOME, "storage/downloads"),
    path.join(HOME, "downloads"),
    path.join(HOME, "Downloads"),
  ];
  const seen = new Set();
  const isos = [];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    try {
      for (const f of fs.readdirSync(d)) {
        if (!f.toLowerCase().endsWith(".iso")) continue;
        const full = path.join(d, f);
        if (seen.has(full)) continue;
        seen.add(full);
        const st = fs.statSync(full);
        isos.push({ name: f, path: full, sizeMB: Math.round(st.size / (1024 * 1024)) });
      }
    } catch {}
  }
  return isos;
}

function checkMcpConfigured() {
  const candidates = [
    path.join(HOME, ".gemini/antigravity/mcp_config.json"),
    path.join(HOME, ".gemini/settings.json"),
    path.join(HOME, ".config/antigravity/mcp_config.json"),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.readFileSync(p, "utf8").includes("phonevm")) {
        return true;
      }
    } catch {}
  }
  return false;
}

async function runPhoneVM(args) {
  const env = {
    ...process.env,
    PATH: `${path.join(HOME, ".local/bin")}:${process.env.PATH || ""}`,
  };
  try {
    const { stdout, stderr } = await execFileAsync(PHONEVM_BIN, args, {
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    return { ok: true, output: [stdout, stderr].filter(Boolean).join("\n").trim() };
  } catch (err) {
    return {
      ok: false,
      output: [err.stdout, err.stderr, err.message].filter(Boolean).join("\n").trim(),
    };
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) reject(new Error("Body too large"));
    });
    req.on("end", () => {
      if (!data.trim()) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }

  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    if (req.method === "GET" && pathname === "/api/status") {
      const qemuX86 = Boolean(commandExists("qemu-system-x86_64"));
      const qemuArm = Boolean(commandExists("qemu-system-aarch64"));
      const phonevm = fs.existsSync(PHONEVM_BIN);
      const agyPath = commandExists("agy");
      const mcpLinked = checkMcpConfigured();
      const vms = listVmsStructured();
      const isos = listIsoFiles();
      const totalMemMB = Math.round(os.totalmem() / (1024 * 1024));
      return sendJson(res, 200, {
        ok: true,
        bridgeVersion: "1.0.0",
        totalMemMB,
        cpuCount: os.cpus().length,
        steps: {
          bridge: true,
          qemu: qemuX86 || qemuArm,
          phonevm,
          agy: Boolean(agyPath),
          mcpLinked,
        },
        agyHubUrl,
        vms,
        isos,
        downloads: Object.fromEntries(downloadJobs),
      });
    }

    if (req.method === "GET" && pathname === "/api/vms") {
      return sendJson(res, 200, { ok: true, vms: listVmsStructured() });
    }

    if (req.method === "GET" && pathname === "/api/iso/list") {
      return sendJson(res, 200, { ok: true, isos: listIsoFiles() });
    }

    if (req.method === "POST" && pathname === "/api/vms/create") {
      const b = await readJsonBody(req);
      if (!b.name) return sendJson(res, 400, { ok: false, error: "Missing name" });
      const cli = ["create", b.name];
      if (b.os) cli.push("--os", b.os);
      if (b.arch) cli.push("--arch", b.arch);
      if (b.ram) cli.push("--ram", String(b.ram));
      if (b.cpus) cli.push("--cpus", String(b.cpus));
      if (b.disk) cli.push("--disk", String(b.disk));
      if (b.iso) cli.push("--iso", b.iso);
      if (b.vncPort) cli.push("--vnc-port", String(b.vncPort));
      if (b.sshPort) cli.push("--ssh-port", String(b.sshPort));
      if (b.rdpPort) cli.push("--rdp-port", String(b.rdpPort));
      if (b.sshUser) cli.push("--ssh-user", b.sshUser);
      const r = await runPhoneVM(cli);
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    if (req.method === "POST" && pathname === "/api/vms/start") {
      const b = await readJsonBody(req);
      if (!b.name) return sendJson(res, 400, { ok: false, error: "Missing name" });
      const cli = ["start", b.name];
      if (b.iso) cli.push("--iso", b.iso);
      if (b.cdromBoot) cli.push("--cdrom-boot");
      const r = await runPhoneVM(cli);
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    if (req.method === "POST" && pathname === "/api/vms/stop") {
      const b = await readJsonBody(req);
      if (!b.name) return sendJson(res, 400, { ok: false, error: "Missing name" });
      const cli = ["stop", b.name];
      if (b.force) cli.push("--force");
      const r = await runPhoneVM(cli);
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    if (req.method === "POST" && pathname === "/api/vms/delete") {
      const b = await readJsonBody(req);
      if (!b.name) return sendJson(res, 400, { ok: false, error: "Missing name" });
      const r = await runPhoneVM(["delete", b.name]);
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    if (req.method === "POST" && pathname === "/api/vms/exec") {
      const b = await readJsonBody(req);
      if (!b.name || !b.command) return sendJson(res, 400, { ok: false, error: "Missing name or command" });
      const r = await runPhoneVM(["exec", b.name, b.command]);
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    if (req.method === "POST" && pathname === "/api/vms/send-key") {
      const b = await readJsonBody(req);
      if (!b.name || !b.key) return sendJson(res, 400, { ok: false, error: "Missing name or key" });
      const r = await runPhoneVM(["send-key", b.name, b.key]);
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    if (req.method === "POST" && pathname === "/api/vms/type") {
      const b = await readJsonBody(req);
      if (!b.name || !b.text) return sendJson(res, 400, { ok: false, error: "Missing name or text" });
      const r = await runPhoneVM(["type", b.name, b.text]);
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    if (req.method === "POST" && pathname === "/api/vms/auto-setup") {
      const b = await readJsonBody(req);
      if (!b.name) return sendJson(res, 400, { ok: false, error: "Missing name" });
      // Run asynchronously so the UI stays responsive while watching the live screen
      const child = spawn(PHONEVM_BIN, ["auto-setup", b.name], {
        env: { ...process.env, PATH: `${path.join(HOME, ".local/bin")}:${process.env.PATH || ""}` },
        stdio: "ignore",
        detached: true,
      });
      child.unref();
      return sendJson(res, 200, {
        ok: true,
        output: `Auto-setup started for '${b.name}'! Watch the live screen for ~20s, then tap Auto-SSH.`,
      });
    }

    if (req.method === "POST" && pathname === "/api/iso/download") {
      const b = await readJsonBody(req);
      const preset = b.preset || "alpine";
      const presets = {
        alpine: {
          filename: "alpine-virt-3.21.2-x86_64.iso",
          url: "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/x86_64/alpine-virt-3.21.2-x86_64.iso",
        },
        ubuntu: {
          filename: "ubuntu-24.04.1-live-server-amd64.iso",
          url: "https://releases.ubuntu.com/24.04/ubuntu-24.04.1-live-server-amd64.iso",
        },
      };
      const target = presets[preset];
      if (!target) return sendJson(res, 400, { ok: false, error: "Unknown preset" });

      const dest = path.join(HOME, target.filename);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 10 * 1024 * 1024) {
        downloadJobs.set(preset, { status: "done", path: dest });
        return sendJson(res, 200, { ok: true, status: "done", path: dest });
      }

      downloadJobs.set(preset, { status: "downloading", path: dest });
      const child = spawn("curl", ["-fsSL", "-o", dest, target.url], { stdio: "ignore" });
      child.on("close", (code) => {
        downloadJobs.set(preset, {
          status: code === 0 ? "done" : "error",
          path: dest,
          code,
        });
      });
      return sendJson(res, 200, { ok: true, status: "downloading", path: dest });
    }

    if (req.method === "POST" && pathname === "/api/agy/start-hub") {
      const agyPath = commandExists("agy");
      if (!agyPath) return sendJson(res, 400, { ok: false, error: "Antigravity CLI (agy) is not installed yet." });
      if (agyHubProcess && !agyHubProcess.killed && agyHubUrl) {
        return sendJson(res, 200, { ok: true, url: agyHubUrl });
      }
      agyHubProcess = spawn(agyPath, ["--hub", "--hub-port", "4400"], {
        cwd: HOME,
        env: { ...process.env, PATH: `${path.join(HOME, ".local/bin")}:${process.env.PATH || ""}` },
      });
      const urlPromise = new Promise((resolve) => {
        const timer = setTimeout(() => resolve("http://127.0.0.1:4400"), 6000);
        const onData = (chunk) => {
          const text = chunk.toString();
          const m = text.match(/http:\/\/(?:localhost|127\.0\.0\.1):4400[^\s]*/);
          if (m) {
            clearTimeout(timer);
            agyHubUrl = m[0].replace("localhost", "127.0.0.1");
            resolve(agyHubUrl);
          }
        };
        agyHubProcess.stdout?.on("data", onData);
        agyHubProcess.stderr?.on("data", onData);
      });
      const hubUrl = await urlPromise;
      return sendJson(res, 200, { ok: true, url: hubUrl });
    }

    return sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err?.message || "Server error" });
  }
});

// Minimal RFC 6455 WebSocket-to-TCP binary proxy for built-in VNC viewer
function createWsFrame(payload, opcode = 0x2) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (url.pathname !== "/ws/vnc") {
    socket.destroy();
    return;
  }

  const vncPort = Number(url.searchParams.get("port") || 5901);
  if (vncPort < 5900 || vncPort > 5999) {
    socket.destroy();
    return;
  }

  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");

  const protocols = req.headers["sec-websocket-protocol"];
  const protoHeader = protocols ? `Sec-WebSocket-Protocol: ${protocols.split(",")[0].trim()}\r\n` : "";

  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      protoHeader +
      "\r\n"
  );

  const tcp = net.createConnection({ host: "127.0.0.1", port: vncPort });
  tcp.setNoDelay(true);

  tcp.on("data", (chunk) => {
    if (!socket.destroyed) socket.write(createWsFrame(chunk, 0x2));
  });
  tcp.on("error", () => socket.destroy());
  tcp.on("close", () => socket.destroy());

  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let payloadLen = buf[1] & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;

      let payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + payloadLen));
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        tcp.destroy();
        socket.destroy();
        return;
      } else if (opcode === 0x9) {
        socket.write(createWsFrame(payload, 0xa)); // Pong
      } else if (opcode === 0x2 || opcode === 0x1 || opcode === 0x0) {
        if (!tcp.destroyed) tcp.write(payload);
      }
    }
  });

  socket.on("error", () => tcp.destroy());
  socket.on("close", () => tcp.destroy());
});

server.listen(PORT, HOST, () => {
  console.log(`PhoneVM Bridge listening on http://${HOST}:${PORT}`);
});
