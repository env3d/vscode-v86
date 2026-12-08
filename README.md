# Development Instruction

The only dependency is esbuild that that is only to bundle the ./src directory into  a single ./extension.js file.  Open the watch script in a terminal and it will watch for changes in the ./src directory and rebuild the extension.js file automatically.

```
npm run watch
```

Once ready just git push to the repo to serve since the ./extension.js file is already included in the repo and will be served by github pages.

#  vscode-v86

**vscode-v86** is a zero-backend, browser-based Computer Science lab environment that pairs an unpatched upstream **VS Code Web** workbench with an in-browser x86 **Alpine Linux** virtual machine (`v86`), served entirely from static hosting (such as GitHub Pages).

## Core Architectural Design

* **Zero-Modification Composition:** Uses stock upstream builds of `vscode-web` and `v86` without maintaining fragile source forks. All custom integration lives in a lightweight `index.html` bootstrap wrapper and a single custom VS Code Web extension.
* **Dual-UART Bridge over `BroadcastChannel`:** Connects the browser workbench to the emulated x86 guest via two isolated virtual serial ports:
* **`ttyS0` (Interactive Terminal):** Streams standard shell I/O between VS Code's `Pseudoterminal` API and Alpine's `ash` shell.
* **`ttyS1` (Structured RPC Channel):** Handles deterministic file-system operations (`FileSystemProvider`: read, write, stat, mkdir, readdir) and background command execution (`vmRpc("exec", ...)`) so file operations never collide with terminal output.


* **Fast Boot & State Persistence:** Boots from pre-configured, compressed VM snapshots (`.bin.zst`) for near-instant startup, while persisting student RAM and disk states locally via the browser's **Origin Private File System (OPFS)** (with optional cross-device portability via Google Drive).

# Building the vscode-web Static Files

The vscode-web directory we get from the following command:

```
# 1. Download the pre-built vscode-web static files into .vscode-test-web/ (no browser launched)
npx @vscode/test-web --browserType=none --quality=stable

# 2. Press Ctrl+C once the download completes and the server starts, then copy the extracted build to ./vscode-web
cp -r .vscode-test-web/vscode-web-* ./vscode-web
```

The directory structure of the entire system is meant to be deployed on github pages and is as follows:

```
 % tree -L 1 .
.
├── browser-linux
└── vscode-v86
```

The env3d/browser-linux directory contains v86-embed.html which is a custom web based linux. The vscode-v86 directory contains the index.html file which is modified to support the v86-embed.html.

