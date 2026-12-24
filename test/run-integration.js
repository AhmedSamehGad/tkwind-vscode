'use strict';

// Downloads a VS Code build (latest stable by default), installs the extension
// into it and runs test/suite/index.js inside the real extension host.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTests } = require('@vscode/test-electron');

async function main() {
  const extensionDevelopmentPath = path.resolve(__dirname, '..');
  const extensionTestsPath = path.join(extensionDevelopmentPath, 'test', 'suite', 'index.js');
  const workspace = path.join(os.tmpdir(), 'tkwind-vscode-test-workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const options = {
    extensionDevelopmentPath,
    extensionTestsPath,
    launchArgs: [
      workspace,
      '--disable-gpu',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-workspace-trust',
      '--no-sandbox',
      '--user-data-dir',
      path.join(os.tmpdir(), 'tkwind-vscode-test-userdata')
    ]
  };

  // VSCODE_EXECUTABLE lets the same test run against an already installed
  // VS Code instead of downloading one.
  if (process.env.VSCODE_EXECUTABLE) options.vscodeExecutablePath = process.env.VSCODE_EXECUTABLE;

  await runTests(options);
}

main().catch((error) => {
  console.error(error && error.message ? error.message : error);
  process.exit(1);
});
