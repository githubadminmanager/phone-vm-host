# phone-vm-host (Galaxy S26 On-Phone VM Host + AI Harness Bridge)

Host **Windows or Linux VMs directly on your Android phone** (no root required) and let **both you** (via VNC/RDP) and **an AI coding harness** running in Termux (Claude Code, Gemini CLI, OpenCode) use the terminal and control the VMs.

---

## 1. Apps to Install on Your Galaxy S26
1. **Termux** — install from **F-Droid** or GitHub *(do NOT use the Google Play Store version)*.
2. **AVNC** (from F-Droid / Play Store) — to see and touch/click your VM's desktop (`127.0.0.1:5901`).
3. *(Optional, for Windows)* **Windows App (Microsoft RDP)** — smoother Windows desktop experience once Windows is installed (`127.0.0.1:3389`).

---

## 2. Install `phone-vm-host` in Termux
Copy this folder to your phone (or clone/unzip it), then run inside Termux:

```bash
cd phone-vm-host
bash setup.sh
export PATH="$HOME/.local/bin:$PATH"
```

This installs:
- `qemu-system-x86_64` & `qemu-system-aarch64` (multi-threaded TCG software virtualization, or KVM if available)
- `phonevm` CLI (`~/.local/bin/phonevm`)
- `phonevm-mcp` MCP server (`~/.local/bin/phonevm-mcp`)
- `nodejs`, `python`, `openssh`, `git`

---

## 3. Create & Boot a VM on Your Phone

### Option A: Windows VM (Tiny10 / Tiny11 recommended)
Put your Windows ISO (e.g. `tiny11.iso`) in your phone's `Downloads` folder, then run:

```bash
phonevm create win11 --os windows --ram 4096 --cpus 4 --disk 32G --iso ~/storage/downloads/tiny11.iso
phonevm start win11 --cdrom-boot
```

1. Open **AVNC** on your S26 and connect to **`127.0.0.1:5901`** to complete the Windows install.
2. Inside Windows, enable **OpenSSH Server** (Settings → System → Optional Features → OpenSSH Server, then `Start-Service sshd; Set-Service -Name sshd -StartupType Automatic` in PowerShell) and **Remote Desktop** if you want RDP (`127.0.0.1:3389`).
3. Next time, boot without `--cdrom-boot`:
   ```bash
   phonevm start win11
   ```

### Option B: Fast Linux VM (Ubuntu / Alpine / Debian)
```bash
phonevm create linuxbox --os linux --arch aarch64 --ram 4096 --cpus 4 --disk 20G --iso ~/storage/downloads/alpine-virt-aarch64.iso
phonevm start linuxbox --cdrom-boot
```
*(Bonus: If you have the **Exynos Galaxy S26 / S26+**, check **Settings → Developer options → Linux development environment** for Samsung's built-in hardware-accelerated Debian VM.)*

---

## 4. Connect Your AI Coding Harness in Termux
Install your preferred CLI AI harness inside Termux:

```bash
npm install -g @google/gemini-cli
# or:
npm install -g @anthropic-ai/claude-code
```

Register `phonevm-mcp` as an MCP server so the AI gets native VM tools (`vm_list`, `vm_create`, `vm_start`, `vm_stop`, `vm_exec`, `vm_screenshot`, `vm_send_key`):

**For Claude Code:**
```bash
claude mcp add phonevm -- node "$HOME/.local/phone-vm-host/mcp-server.mjs"
```

**For Gemini CLI (`~/.gemini/settings.json`):**
```json
{
  "mcpServers": {
    "phonevm": {
      "command": "node",
      "args": ["/data/data/com.termux/files/home/.local/phone-vm-host/mcp-server.mjs"]
    }
  }
}
```

Now you can ask the AI inside Termux things like:
- *"Start `win11`, install Python and VS Code via winget, and take a screenshot."*
- *"Run `dir C:\Users` inside `win11`."*

And you can watch/interact with the exact same live desktop in **AVNC** (`127.0.0.1:5901`) or **Windows App** (`127.0.0.1:3389`).

---

## 5. Prevent Samsung One UI from Killing Your VM in the Background
1. **Settings → Apps → Termux → Battery → Unrestricted**.
2. In Termux, run `termux-wake-lock` while your VM is running.
3. **Settings → Developer options → Disable child process restrictions** (turns off Android's Phantom Process Killer so QEMU stays alive).
