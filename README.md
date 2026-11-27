A VSCode static web build for self hosting with a custom extension where filesystem and terminal is backed by a web onlhy v86 emulated alpine linux environment.

The vscode-web directory we get from the following command:

```
# 1. Download the pre-built vscode-web static files into .vscode-test-web/ (no browser launched)
npx @vscode/test-web --browserType=none --quality=stable

# 2. Press Ctrl+C once the download completes and the server starts, then copy the extracted build to ./vscode-web
cp -r .vscode-test-web/vscode-web-* ./vscode-web
```

The index.html file is speicially modified to support the v86-embed.html which is a custom web based linux.

