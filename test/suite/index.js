'use strict';

// Runs inside a real VS Code extension host. This is the check that matters:
// it asks the editor itself whether a completion provider for python exists and
// what it returns, rather than calling the provider by hand.

const assert = require('assert');
const fs = require('fs');
const vscode = require('vscode');

const LOG = '/tmp/tkwind-integration.log';

function log(line) {
  fs.appendFileSync(LOG, line + '\n');
}

function positionAfter(document, needle, extra) {
  const index = document.getText().indexOf(needle);
  assert.ok(index >= 0, `could not find ${needle} in the test document`);
  return document.positionAt(index + needle.length + (extra || 0));
}

async function run() {
  fs.writeFileSync(LOG, '');

  const extension = vscode.extensions.getExtension('devstorm.tkwind');
  assert.ok(extension, 'the extension is not present in this extension host');
  log(`extension: ${extension.id} ${extension.packageJSON.version}`);
  log(`extensionKind: ${JSON.stringify(extension.packageJSON.extensionKind)}`);
  log(`extensionPath: ${extension.extensionPath}`);

  await extension.activate();
  assert.ok(extension.isActive, 'the extension did not activate');
  log('activated: true');

  const pythonExtensions = vscode.extensions.all
    .filter((entry) => !entry.id.startsWith('vscode.'))
    .map((entry) => entry.id);
  log(`non-builtin extensions in this host: ${pythonExtensions.join(', ') || 'none'}`);

  const content = [
    'import tkinter as tk',
    'import tkwind as uc',
    '',
    'root = tk.Tk()',
    'uc.apply(root, "bg-slate-900 p-4 bg-slate-901")',
    'uc.parse("bg-sla")',
    'uc.apply(root, "bg-white p-6 rounded-xl border border-slate-200")',
    'other.parse("not-a-tkwind-class")',
    ''
  ].join('\n');

  const document = await vscode.workspace.openTextDocument({ language: 'python', content });
  await vscode.window.showTextDocument(document);
  log(`opened untitled python document, languageId=${document.languageId}`);

  // 1. Completion, through the editor's own command.
  const completionPosition = positionAfter(document, 'uc.parse("bg-sla');
  const completion = await vscode.commands.executeCommand(
    'vscode.executeCompletionItemProvider',
    document.uri,
    completionPosition
  );
  const items = completion && completion.items ? completion.items : completion || [];
  const labels = items.map((item) => (typeof item.label === 'string' ? item.label : item.label.label));
  log(`completion: ${labels.length} items at ${completionPosition.line}:${completionPosition.character}`);
  log(`completion sample: ${labels.slice(0, 6).join(', ')}`);
  assert.ok(labels.length > 0, 'the editor returned no completion items: no provider is registered for python');
  assert.ok(labels.includes('bg-slate-900'), `bg-slate-900 not offered; got ${labels.slice(0, 10).join(', ')}`);

  // 1b. The same, through a different import alias: "import tkwind as tw".
  const aliasDoc = await vscode.workspace.openTextDocument({
    language: 'python',
    content: 'import tkwind as tw\n\ntw.apply(root, "bg-sla")\n'
  });
  await vscode.window.showTextDocument(aliasDoc);
  const aliasPosition = positionAfter(aliasDoc, 'bg-sla');
  const aliasCompletion = await vscode.commands.executeCommand(
    'vscode.executeCompletionItemProvider',
    aliasDoc.uri,
    aliasPosition
  );
  const aliasItems = aliasCompletion && aliasCompletion.items ? aliasCompletion.items : aliasCompletion || [];
  const aliasLabels = aliasItems.map((item) => (typeof item.label === 'string' ? item.label : item.label.label));
  log(`completion with alias tw: ${aliasLabels.length} items, first ${aliasLabels[0] || 'none'}`);
  assert.ok(aliasLabels.includes('bg-slate-900'), `alias tw in a real host gave ${aliasLabels.length} items`);
  await vscode.window.showTextDocument(document);

  // 2. Hover, through the editor's own command.
  const hoverPosition = positionAfter(document, 'p-4', -1);
  const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, hoverPosition);
  assert.ok(Array.isArray(hovers) && hovers.length > 0, 'the editor returned no hover: no hover provider is registered');
  const hoverText = hovers
    .map((hover) => hover.contents.map((part) => (typeof part === 'string' ? part : part.value)).join('\n'))
    .join('\n');
  log(`hover: ${hoverText.replace(/\n+/g, ' | ').slice(0, 160)}`);
  assert.ok(/padding/.test(hoverText), 'hover text does not mention padding');

  // 3. Hover on a rounded class, which is where the library's behaviour changed.
  const roundedPosition = positionAfter(document, 'rounded-xl', -2);
  const roundedHovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, roundedPosition);
  const roundedText = (roundedHovers || [])
    .map((hover) => hover.contents.map((part) => (typeof part === 'string' ? part : part.value)).join('\n'))
    .join('\n')
    .replace(/\n+/g, ' | ');
  log(`hover on rounded-xl: ${roundedText.slice(0, 200)}`);
  assert.ok(/corner radius/i.test(roundedText), 'no hover text for rounded-xl');
  const expected = require('../../classes.json').classes['rounded-xl'].text.join(' | ');
  assert.ok(roundedText.includes(expected.split(' | ')[0]), `hover text does not match classes.json (${expected})`);

  // 4. The squiggle, through the editor's own diagnostics.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const diagnostics = vscode.languages.getDiagnostics(document.uri);
  const fromUs = diagnostics.filter((diagnostic) => diagnostic.source === 'tkwind');
  log(`diagnostics from tkwind: ${fromUs.length}`);
  for (const diagnostic of fromUs) {
    const word = document.getText(
      new vscode.Range(diagnostic.range.start, diagnostic.range.end)
    );
    log(`  ${diagnostic.severity} "${word}" -> ${diagnostic.message.slice(0, 90)}`);
  }
  // Two tokens in this document are wrong on purpose: bg-slate-901 (a shade that
  // does not exist) and bg-sla (left half-typed for the completion test above).
  const flagged = fromUs
    .map((diagnostic) => document.getText(new vscode.Range(diagnostic.range.start, diagnostic.range.end)))
    .sort();
  assert.deepStrictEqual(flagged, ['bg-sla', 'bg-slate-901'], `squiggles are on ${flagged.join(', ')}`);
  for (const diagnostic of fromUs) {
    assert.strictEqual(diagnostic.severity, vscode.DiagnosticSeverity.Warning);
  }

  log('ALL INTEGRATION CHECKS PASSED');
}

module.exports = { run };
