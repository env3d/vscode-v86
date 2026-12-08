const vscode = require("vscode");
const { vmRpc, shQuote } = require("./bridgeClient");

class AlpineFileSystemProvider {
  constructor() {
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeFile = this._emitter.event;
  }

  watch() {
    return new vscode.Disposable(() => {});
  }

  async stat(uri) {
    const p = uri.path || "/";
    const cmd =
      `if [ -d ${shQuote(p)} ]; then printf 'DIR 0 0\\n'; ` +
      `elif [ -f ${shQuote(p)} ]; then printf 'FILE %s %s\\n' "$(wc -c < ${shQuote(p)})" "$(date -r ${shQuote(p)} +%s 2>/dev/null || echo 0)"; ` +
      `else printf 'MISSING\\n'; fi`;

    const { output } = await vmRpc("exec", { cmd });
    const line = (output || "").trim();

    if (line === "MISSING" || !line) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    const [kind, sizeStr, mtimeStr] = line.split(/\s+/);
    const mtime = (Number(mtimeStr) || 0) * 1000;

    return {
      type: kind === "DIR" ? vscode.FileType.Directory : vscode.FileType.File,
      ctime: mtime,
      mtime,
      size: Number(sizeStr) || 0,
    };
  }

  async readDirectory(uri) {
    const p = uri.path || "/";
    const cmd =
      `if [ ! -d ${shQuote(p)} ]; then printf '__NOTDIR__\\n'; ` +
      `else for f in ${shQuote(p)}/* ${shQuote(p)}/.*; do ` +
      `name=$(basename "$f"); ` +
      `[ "$name" = "." ] || [ "$name" = ".." ] || [ ! -e "$f" ] && continue; ` +
      `[ -d "$f" ] && printf 'D\\t%s\\n' "$name" || printf 'F\\t%s\\n' "$name"; ` +
      `done; fi`;

    const { output } = await vmRpc("exec", { cmd });
    if ((output || "").includes("__NOTDIR__")) {
      throw vscode.FileSystemError.FileNotADirectory(uri);
    }

    const entries = [];
    for (const line of (output || "").split("\n")) {
      if (!line.trim()) continue;
      const [tag, ...rest] = line.split("\t");
      const name = rest.join("\t");
      if (!name) continue;
      entries.push([
        name,
        tag === "D" ? vscode.FileType.Directory : vscode.FileType.File,
      ]);
    }
    return entries;
  }

  async createDirectory(uri) {
    await vmRpc("exec", { cmd: `mkdir -p ${shQuote(uri.path)}` });
    this._fireSoon({ type: vscode.FileChangeType.Created, uri });
  }

  async readFile(uri) {
    const cmd = `[ -f ${shQuote(uri.path)} ] && base64 ${shQuote(uri.path)} || printf '__MISSING__'`;
    const { output } = await vmRpc("exec", { cmd });
    const trimmed = (output || "").trim();

    if (trimmed === "__MISSING__") {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    const bin = atob(trimmed.replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async writeFile(uri, content, options) {
    const p = uri.path;
    const { output } = await vmRpc("exec", {
      cmd: `[ -e ${shQuote(p)} ] && printf 'EXISTS' || printf 'NEW'`,
    });
    const exists = (output || "").trim() === "EXISTS";

    if (!exists && !options.create) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (exists && options.create && !options.overwrite) {
      throw vscode.FileSystemError.FileExists(uri);
    }

    let bin = "";
    for (let i = 0; i < content.length; i++) bin += String.fromCharCode(content[i]);
    const b64 = btoa(bin);

    await vmRpc("exec", {
      cmd: `mkdir -p "$(dirname ${shQuote(p)})" && printf '%s' '${b64}' | base64 -d > ${shQuote(p)}`,
    });

    this._fireSoon({
      type: exists ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created,
      uri,
    });
  }

  async delete(uri, options) {
    const flag = options.recursive ? "-rf" : "-f";
    await vmRpc("exec", { cmd: `rm ${flag} ${shQuote(uri.path)}` });
    this._fireSoon({ type: vscode.FileChangeType.Deleted, uri });
  }

  async rename(oldUri, newUri, options) {
    if (!options.overwrite) {
      const { output } = await vmRpc("exec", {
        cmd: `[ -e ${shQuote(newUri.path)} ] && printf 'EXISTS' || printf 'OK'`,
      });
      if ((output || "").trim() === "EXISTS") {
        throw vscode.FileSystemError.FileExists(newUri);
      }
    }
    await vmRpc("exec", {
      cmd: `mkdir -p "$(dirname ${shQuote(newUri.path)})" && mv -f ${shQuote(oldUri.path)} ${shQuote(newUri.path)}`,
    });
    this._fireSoon(
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri }
    );
  }

  _fireSoon(...events) {
    this._emitter.fire(events);
  }
}

module.exports = {
  AlpineFileSystemProvider,
};