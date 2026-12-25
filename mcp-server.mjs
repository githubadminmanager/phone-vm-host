#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) server for phonevm.
 * Connects any MCP-compatible AI coding harness in Termux (Claude Code, Gemini CLI, OpenCode)
 * directly to QEMU VMs hosted on the Android phone.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHONEVM_BIN = process.env.PHONEVM_BIN || path.join(__dirname, "phonevm");

const TOOLS = [
  {
    name: "vm_list",
    description: "List all VMs configured on the phone and their current status (RUNNING/STOPPED, ports).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "vm_create",
    description: "Create a new Windows or Linux QEMU VM disk and configuration on the phone.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Alphanumeric VM name (e.g. win11, ubuntu)" },
        os: { type: "string", enum: ["windows", "linux"], description: "Guest OS preset" },
        arch: { type: "string", enum: ["x86_64", "aarch64"], description: "CPU architecture (default: x86_64)" },
        ram: { type: "integer", description: "RAM in MB (default: 4096)" },
        cpus: { type: "integer", description: "Number of vCPUs (default: 4)" },
        disk: { type: "string", description: "Disk size like 20G or 32G (default: 20G)" },
        iso: { type: "string", description: "Optional path to installer ISO file" },
        ssh_user: { type: "string", description: "Guest SSH username (default: user)" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "vm_start",
    description: "Start a VM in the background with VNC (for user), RDP, SSH (for AI), and QMP enabled.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "VM name" },
        iso: { type: "string", description: "Optional ISO to attach on boot" },
        cdrom_boot: { type: "boolean", description: "Boot from CD-ROM/ISO first" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "vm_stop",
    description: "Shut down a running VM gracefully (or force-stop it).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "VM name" },
        force: { type: "boolean", description: "Force kill QEMU immediately" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "vm_status",
    description: "Get status and connection ports (VNC/RDP/SSH) for a specific VM.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "VM name" } },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "vm_exec",
    description: "Execute a shell or PowerShell command inside a running VM over SSH.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "VM name" },
        command: { type: "string", description: "Command to execute inside the guest VM" },
      },
      required: ["name", "command"],
      additionalProperties: false,
    },
  },
  {
    name: "vm_screenshot",
    description: "Capture a screenshot of the VM display via QMP.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "VM name" },
        output: { type: "string", description: "Optional output .ppm file path" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "vm_send_key",
    description: "Send a keyboard key or combo to the VM display via QMP (e.g. 'ret', 'ctrl-alt-delete').",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "VM name" },
        key: { type: "string", description: "QMP key name or dash-separated combo" },
      },
      required: ["name", "key"],
      additionalProperties: false,
    },
  },
];

async function runPhoneVM(args) {
  try {
    const { stdout, stderr } = await execFileAsync(PHONEVM_BIN, args, {
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return {
      isError: false,
      text: [stdout, stderr].filter(Boolean).join("\n").trim() || "(no output)",
    };
  } catch (err) {
    const out = [err.stdout, err.stderr, err.message].filter(Boolean).join("\n").trim();
    return { isError: true, text: out || "Command failed" };
  }
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "vm_list":
      return runPhoneVM(["list"]);
    case "vm_create": {
      const cli = ["create", args.name];
      if (args.os) cli.push("--os", args.os);
      if (args.arch) cli.push("--arch", args.arch);
      if (args.ram) cli.push("--ram", String(args.ram));
      if (args.cpus) cli.push("--cpus", String(args.cpus));
      if (args.disk) cli.push("--disk", args.disk);
      if (args.iso) cli.push("--iso", args.iso);
      if (args.ssh_user) cli.push("--ssh-user", args.ssh_user);
      return runPhoneVM(cli);
    }
    case "vm_start": {
      const cli = ["start", args.name];
      if (args.iso) cli.push("--iso", args.iso);
      if (args.cdrom_boot) cli.push("--cdrom-boot");
      return runPhoneVM(cli);
    }
    case "vm_stop": {
      const cli = ["stop", args.name];
      if (args.force) cli.push("--force");
      return runPhoneVM(cli);
    }
    case "vm_status":
      return runPhoneVM(["status", args.name]);
    case "vm_exec":
      return runPhoneVM(["exec", args.name, args.command]);
    case "vm_screenshot": {
      const cli = ["screenshot", args.name];
      if (args.output) cli.push(args.output);
      return runPhoneVM(cli);
    }
    case "vm_send_key":
      return runPhoneVM(["send-key", args.name, args.key]);
    default:
      return { isError: true, text: `Unknown tool: ${name}` };
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;

  // Notifications have no id
  if (method === "notifications/initialized") return;

  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "phonevm-mcp", version: "1.0.0" },
        },
      });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments);
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: result.text }],
          isError: result.isError,
        },
      });
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err?.message || "Internal error" },
      });
    }
  }
});
