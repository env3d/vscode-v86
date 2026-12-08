const vscode = require("vscode");
const { vmRpc, shQuote } = require("./bridgeClient");

function registerWorkspaceCommands(context, fsProvider, hostCommands) {
  let isMounting = false;

  const openOrRevealAlpineTerminal = async () => {
    const existing = vscode.window.terminals.find((t) => t.name === "Alpine Linux");
    if (existing) {
      existing.show();
      return existing;
    }
    return await vscode.commands.executeCommand("v86.openTerminal");
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("v86.mountWorkspace", async () => {
      if (isMounting) {
        await openOrRevealAlpineTerminal();
        return;
      }
      isMounting = true;

      try {
        let rawRepo = "";
        let repoOwner = "";
        let repoName = "";
        let template = "";
        let contextCode = "";
        let subDir = "";
        let mountPath = "/root";
        let ghToken = "";
        let ghName = "";
        let ghEmail = "";

        try {
          const res = await vmRpc("getLaunchContext");
          rawRepo = res.rawRepo || "";
          repoOwner = res.repoOwner || "";
          repoName = res.repoName || "";
          template = res.template || "";
          contextCode = res.contextCode ?? res.context_code ?? "";
          subDir = res.subDir || "";
          mountPath = res.mountPath || "/root";
          ghToken = res.ghToken || "";
          ghName = res.ghName || "";
          ghEmail = res.ghEmail || "";
        } catch (error) {
          console.log("[v86] Error occurred while fetching launch context:", error);
        }

        const repoSlug = repoOwner && repoName ? `${repoOwner}/${repoName}` : rawRepo;
        const displayName = repoName
          ? (subDir ? `${repoName}/${subDir}` : repoName)
          : "Alpine (/root)";

        const buildInitCmd = () => {
          const args = [];
          if (repoSlug) args.push(`--repo ${shQuote(repoSlug)}`);
          if (template) args.push(`--template ${shQuote(template)}`);
          if (contextCode) args.push(`--context ${shQuote(contextCode)}`);
          if (subDir) args.push(`--subdir ${shQuote(subDir)}`);
          if (ghToken) args.push(`--token ${shQuote(ghToken)}`);
          if (ghName) args.push(`--git-name ${shQuote(ghName)}`);
          if (ghEmail) args.push(`--git-email ${shQuote(ghEmail)}`);
          // Set HOME=/root so v86-init can write to /root/.gitconfig and /root/.git-credentials
          return `HOME=/root /usr/local/bin/v86-init ${args.join(" ")}`;
        };

        if (repoSlug) {
          const initCmd = buildInitCmd();

          // Check whether ttyS0 is waiting at getty login: (fresh boot) or already logged in (snapshot)
          const { output: ttyState } = await vmRpc("exec", {
            cmd: "ps | grep -q '[t]tyS0' && printf LOGIN || printf READY",
          }).catch(() => ({ output: "" }));

          if ((ttyState || "").trim() === "LOGIN") {
            // Fresh boot: open terminal first so gh-login Device Flow prompt is visible on ttyS0
            await openOrRevealAlpineTerminal();
            await new Promise((r) => setTimeout(r, 200));

            await vmRpc("sendSerial0", { data: "root\r" }).catch(() => {});
            await new Promise((r) => setTimeout(r, 400));

            let disposable = null;
            const initDonePromise = hostCommands
              ? new Promise((resolve) => {
                  disposable = hostCommands.register("INIT_DONE", (_payload, rawPayload) => {
                    resolve((rawPayload || "").trim() || mountPath);
                  });
                })
              : Promise.resolve(mountPath);

            try {
              // Leading space keeps the command (and --token) out of ~/.ash_history
              await vmRpc("sendSerial0", {
                data: ` ${initCmd} && cd ${shQuote(mountPath)}\r`,
              }).catch(() => {});

              const resolvedPath = await Promise.race([
                initDonePromise,
                new Promise((resolve) => setTimeout(() => resolve(mountPath), 30000)),
              ]);
              if (resolvedPath) mountPath = resolvedPath;
            } finally {
              disposable?.dispose();
            }
          } else {
            // Resumed snapshot (or already logged in): run v86-init silently over ttyS1
            await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Initializing snapshot ${displayName}...`,
                cancellable: false,
              },
              async () => {
                try {
                  const { output } = await vmRpc("exec", { cmd: initCmd }, 30000);
                  const match = (output || "").match(/\x1b\]777;INIT_DONE:([^\x07]+)\x07/);
                  if (match?.[1]) {
                    mountPath = match[1].trim();
                    vscode.window.showInformationMessage(`Workspace ${displayName} initialized.`);
                  } else {
                    const errDetail = (output || "").replace(/\x1b\][^\x07]*\x07/g, "").trim();
                    vscode.window.showErrorMessage(
                      `Workspace initialization failed${errDetail ? `: ${errDetail}` : "."}`
                    );
                  }
                } catch (err) {
                  vscode.window.showErrorMessage(`Workspace initialization error: ${err.message}`);
                }
              }
            );
            await openOrRevealAlpineTerminal();
          }
        } else {
          // Bare /root launch: still inject cached GitHub credentials silently if available
          if (ghToken) {
            await vmRpc("exec", { cmd: buildInitCmd() }).catch(() => {});
          }
          vscode.window.showInformationMessage("Mounting default /root workspace in Alpine VM...");
          await openOrRevealAlpineTerminal();
        }

        vscode.workspace.updateWorkspaceFolders(0, 0, {
          uri: vscode.Uri.parse(`alpine:${mountPath}`),
          name: displayName,
        });

        fsProvider?._fireSoon?.({
          type: vscode.FileChangeType.Changed,
          uri: vscode.Uri.parse(`alpine:${mountPath}`),
        });
      } finally {
        isMounting = false;
      }
    })
  );

  // Start mountWorkspace after the VM is ready so repo cloning does not race boot completion
  const waitForVm = async () => {
    for (let i = 0; i < 60; i++) {
      try {
        const status = await vmRpc("getStatus", {}, 2000);
        if (status.ready) {
          vscode.window.showInformationMessage("Alpine VM is ready, mounting workspace...");
          await vscode.commands.executeCommand("v86.mountWorkspace");
          return;
        }
      } catch (error) {
        console.error(`[v86] VM status check ${i + 1}/60 failed:`, error.message);
      }

      await new Promise((r) => setTimeout(r, 500));
    }

    vscode.window.showWarningMessage("Timed out waiting for Alpine VM to become ready.");
  };

  waitForVm();
}

module.exports = {
  registerWorkspaceCommands,
};