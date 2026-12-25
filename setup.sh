#!/usr/bin/env bash
# setup.sh - One-command installer for phone-vm-host inside Android Termux (Galaxy S26)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$HOME/.local/phone-vm-host"
BIN_DIR="$HOME/.local/bin"

echo "==> Installing phone-vm-host..."

if command -v pkg >/dev/null 2>&1; then
  echo "==> Detected Termux! Installing QEMU, Node.js, Python, SSH, Git..."
  pkg update -y
  pkg install -y \
    qemu-utils \
    qemu-system-x86_64-headless \
    qemu-system-aarch64-headless \
    openssh \
    nodejs \
    python \
    git
  echo "==> Requesting Android shared storage access (~/storage/downloads)..."
  termux-setup-storage || true
else
  echo "==> Non-Termux Linux detected. Skipping 'pkg install' (ensure qemu-system-x86_64, qemu-img, node, python3, ssh are installed)."
fi

mkdir -p "$INSTALL_DIR" "$BIN_DIR"
cp "$SCRIPT_DIR/phonevm" "$INSTALL_DIR/phonevm"
cp "$SCRIPT_DIR/mcp-server.mjs" "$INSTALL_DIR/mcp-server.mjs"
cp "$SCRIPT_DIR/bridge-server.mjs" "$INSTALL_DIR/bridge-server.mjs"
chmod +x "$INSTALL_DIR/phonevm" "$INSTALL_DIR/mcp-server.mjs" "$INSTALL_DIR/bridge-server.mjs"

ln -sf "$INSTALL_DIR/phonevm" "$BIN_DIR/phonevm"
ln -sf "$INSTALL_DIR/mcp-server.mjs" "$BIN_DIR/phonevm-mcp"
ln -sf "$INSTALL_DIR/bridge-server.mjs" "$BIN_DIR/phonevm-bridge"

# Enable Termux external app commands so the PhoneVM Android app can control Termux automatically
if [[ -d "$HOME/.termux" ]] || command -v termux-reload-settings >/dev/null 2>&1; then
  mkdir -p "$HOME/.termux"
  touch "$HOME/.termux/termux.properties"
  if grep -q '^#* *allow-external-apps' "$HOME/.termux/termux.properties"; then
    sed -i 's/^#* *allow-external-apps.*/allow-external-apps = true/' "$HOME/.termux/termux.properties"
  else
    echo 'allow-external-apps = true' >> "$HOME/.termux/termux.properties"
  fi
  termux-reload-settings 2>/dev/null || true
fi

# Ensure ~/.local/bin is in PATH
for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  if [[ -f "$rc" ]] && ! grep -q '\.local/bin' "$rc"; then
    echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$rc"
  fi
done
if [[ ! -f "$HOME/.bashrc" ]]; then
  echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"
fi

echo ""
echo "==> Installed successfully!"
echo "    CLI:        $BIN_DIR/phonevm"
echo "    MCP Server: $BIN_DIR/phonevm-mcp"
echo "    App Bridge: $BIN_DIR/phonevm-bridge"
echo ""
echo "Run this to reload PATH:"
echo '  export PATH="$HOME/.local/bin:$PATH"'
echo ""
echo "Next steps:"
echo "  1. Create a VM:  phonevm create win11 --os windows --ram 4096 --disk 32G --iso ~/storage/downloads/tiny11.iso"
echo "  2. Start it:     phonevm start win11 --cdrom-boot"
echo "  3. View desktop: Open AVNC app -> connect to 127.0.0.1:5901"
echo "  4. Install an AI harness in Termux:"
echo "       npm install -g @google/gemini-cli"
echo "       # or: npm install -g @anthropic-ai/claude-code"
echo "     and register MCP server: $BIN_DIR/phonevm-mcp"
