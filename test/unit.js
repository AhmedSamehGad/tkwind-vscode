'use strict';

// Runs the extension outside VS Code, against a stub of the vscode API, so the
// logic can be checked without a display. The real proof that the providers are
// registered lives in test/suite/index.js, which runs inside a real extension
// host. Run this with: node test/unit.js

const assert = require('assert');
const path = require('path');
const Module = require('module');

// ------------------------------------------------------------------ vscode stub

const captured = { completion: null, hover: null, diagnostics: null, commands: new Map() };

class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

class Range {
  constructor(start, end) {
    this.start = start;
    this.end = end;
  }
}

class MarkdownString {
  constructor(value) {
    this.value = value || '';
  }
  appendMarkdown(text) {
    this.value += text;
    return this;
  }
}

class CompletionItem {
  constructor(label, kind) {
    this.label = label;
    this.kind = kind;
  }
}

class CompletionList {
  constructor(items, isIncomplete) {
    this.items = items;
    this.isIncomplete = isIncomplete;
  }
}

class Hover {
  constructor(contents, range) {
    this.contents = contents;
    this.range = range;
  }
}

class Diagnostic {
  constructor(range, message, severity) {
    this.range = range;
    this.message = message;
    this.severity = severity;
  }
}

const stub = {
  Position,
  Range,
  MarkdownString,
  CompletionItem,
  CompletionList,
  Hover,
  Diagnostic,
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  CompletionItemKind: { Value: 12 },
  languages: {
    createDiagnosticCollection() {
      captured.diagnostics = { entries: new Map(), set(uri, list) { this.entries.set(uri.toString(), list); }, delete() {}, dispose() {} };
      return captured.diagnostics;
    },
    registerCompletionItemProvider(selector, provider) {
      captured.completion = { selector, provider };
      return { dispose() {} };
    },
    registerHoverProvider(selector, provider) {
      captured.hover = { selector, provider };
      return { dispose() {} };
    }
  },
  workspace: {
    textDocuments: [],
    getConfiguration() {
      return { get: (key) => (key === 'pythonPath' ? 'python3' : true) };
    },
    onDidOpenTextDocument() {
      return { dispose() {} };
    },
    onDidChangeTextDocument() {
      return { dispose() {} };
    },
    onDidCloseTextDocument() {
      return { dispose() {} };
    }
  },
  commands: {
    registerCommand(name, handler) {
      captured.commands.set(name, handler);
      return { dispose() {} };
    }
  },
  window: {
    showInformationMessage: () => {},
    showErrorMessage: () => {}
  }
};

const originalLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === 'vscode') return stub;
  return originalLoad.call(this, request, parent, isMain);
};

// ------------------------------------------------------------- fake document

function makeDocument(text, languageId = 'python') {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') lineStarts.push(i + 1);

  return {
    languageId,
    uri: { toString: () => 'file:///demo.py', scheme: 'file', path: '/demo.py' },
    getText: () => text,
    positionAt(offset) {
      let line = 0;
      while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) line += 1;
      return new Position(line, offset - lineStarts[line]);
    },
    offsetAt(position) {
      return lineStarts[Math.min(position.line, lineStarts.length - 1)] + position.character;
    }
  };
}

// ---------------------------------------------------------------------- tests

const ext = require('../extension.js');
const context = {
  extensionPath: path.resolve(__dirname, '..'),
  globalStorageUri: { fsPath: path.join(require('os').tmpdir(), 'tkwind-vscode-unit-storage') },
  subscriptions: []
};

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(`PASS  ${name}`);
  } catch (err) {
    results.push(`FAIL  ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

ext.activate(context);

check('activate registers a completion provider for python', () => {
  assert.ok(captured.completion, 'no completion provider registered');
  assert.strictEqual(captured.completion.selector.language, 'python');
});

check('activate registers a hover provider for python', () => {
  assert.ok(captured.hover, 'no hover provider registered');
  assert.strictEqual(captured.hover.selector.language, 'python');
});

check('activate registers the two commands', () => {
  assert.ok(captured.commands.has('tkwind.showInfo'));
  assert.ok(captured.commands.has('tkwind.rebuildClasses'));
});

const doc = makeDocument([
  'import tkinter as tk',
  'import tkwind as uc',
  '',
  'root = tk.Tk()',
  'uc.apply(root, "bg-slate-900 p-4 bg-slate-901")',
  'uc.parse("bg-sla p-4")',
  'other.parse("not-a-tkwind-class")',
  ''
].join('\n'));

const docText = doc.getText();
const offsetOf = (needle, plus = 0) => docText.indexOf(needle) + needle.length + plus;

check('completion inside tkwind.parse offers matching classes', () => {
  const position = doc.positionAt(offsetOf('uc.parse("bg-sla'));
  const list = captured.completion.provider.provideCompletionItems(doc, position);
  assert.ok(list, 'no completion list returned');
  const labels = list.items.map((item) => item.label);
  assert.ok(labels.includes('bg-slate-900'), `bg-slate-900 missing from ${labels.length} items`);
  assert.ok(labels.every((label) => label.startsWith('bg-sla')), 'a suggestion does not match what was typed');
  assert.strictEqual(list.items.length, 11, `expected 11 slate shades, got ${list.items.length}`);
});

check('completion carries the plain-English description', () => {
  const position = doc.positionAt(offsetOf('uc.parse("bg-sla'));
  const list = captured.completion.provider.provideCompletionItems(doc, position);
  const item = list.items.find((entry) => entry.label === 'bg-slate-900');
  assert.strictEqual(item.detail, 'Background colour #0f172a');
  assert.ok(item.documentation.value.includes('#0f172a'));
});

check('completion inside tkwind.apply works too', () => {
  const position = doc.positionAt(offsetOf('uc.apply(root, "bg-slate-900 p-4') - 14);
  const list = captured.completion.provider.provideCompletionItems(doc, position);
  assert.ok(list && list.items.some((item) => item.label === 'bg-slate-900'));
});

check('completion offers state and breakpoint variants', () => {
  const variantDoc = makeDocument('import tkwind as uc\nuc.apply(w, "hover-bg-bl")\n');
  const position = variantDoc.positionAt(variantDoc.getText().indexOf('hover-bg-bl') + 'hover-bg-bl'.length);
  const list = captured.completion.provider.provideCompletionItems(variantDoc, position);
  assert.ok(list, 'no list for a hover- variant');
  assert.ok(list.items.some((item) => item.label === 'hover-bg-blue-600'));
});

check('completion stays out of strings that are not tkwind calls', () => {
  const otherDoc = makeDocument('import json\njson.loads("bg-sla")\n');
  const position = otherDoc.positionAt(otherDoc.getText().indexOf('bg-sla') + 6);
  const list = captured.completion.provider.provideCompletionItems(otherDoc, position);
  assert.ok(!list || list.items.length === 0, 'offered classes inside json.loads');
});

check('completion stays out of a non-python document', () => {
  const jsDoc = makeDocument('const a = "bg-sla";', 'javascript');
  const position = jsDoc.positionAt(jsDoc.getText().indexOf('bg-sla') + 6);
  const list = captured.completion.provider.provideCompletionItems(jsDoc, position);
  assert.ok(!list || list.items.length === 0);
});

check('hover explains a class in plain English', () => {
  const position = doc.positionAt(docText.indexOf('p-4') + 1);
  const hover = captured.hover.provider.provideHover(doc, position);
  assert.ok(hover, 'no hover returned');
  assert.ok(hover.contents.value.includes('16px padding'), hover.contents.value);
});

check('hover explains a variant with its condition', () => {
  const variantDoc = makeDocument('import tkwind as uc\nuc.apply(w, "xl:text-4xl")\n');
  const position = variantDoc.positionAt(variantDoc.getText().indexOf('text-4xl') + 3);
  const hover = captured.hover.provider.provideHover(variantDoc, position);
  assert.ok(hover && hover.contents.value.includes('1280px'), hover && hover.contents.value);
});

// The import alias is whatever the file says, not a fixed "uc" or "tkwind".
function completionLabels(source, needle) {
  const doc = makeDocument(source);
  const position = doc.positionAt(doc.getText().indexOf(needle) + needle.length);
  const list = captured.completion.provider.provideCompletionItems(doc, position);
  return list ? list.items.map((item) => item.label) : [];
}

check('any import alias works: import tkwind as tw', () => {
  const labels = completionLabels('import tkwind as tw\ntw.apply(root, "bg-sla")\n', 'bg-sla');
  assert.ok(labels.includes('bg-slate-900'), `alias tw gave ${labels.length} items`);
});

check('any import alias works: import tkwind as styles', () => {
  const labels = completionLabels('import tkwind as styles\nstyles.parse("bg-sla")\n', 'bg-sla');
  assert.ok(labels.includes('bg-slate-900'), `alias styles gave ${labels.length} items`);
});

check('plain import tkwind still works', () => {
  const labels = completionLabels('import tkwind\ntkwind.apply(root, "bg-sla")\n', 'bg-sla');
  assert.ok(labels.includes('bg-slate-900'));
});

check('from tkwind import apply works unqualified', () => {
  const labels = completionLabels('from tkwind import apply\napply(root, "bg-sla")\n', 'bg-sla');
  assert.ok(labels.includes('bg-slate-900'), `bare apply gave ${labels.length} items`);
});

check('from tkwind import apply, parse covers both', () => {
  const labels = completionLabels('from tkwind import apply, parse\nparse("bg-sla")\n', 'bg-sla');
  assert.ok(labels.includes('bg-slate-900'), `comma import gave ${labels.length} items`);
});

check('from tkwind import * covers both', () => {
  const labels = completionLabels('from tkwind import *\napply(root, "bg-sla")\n', 'bg-sla');
  assert.ok(labels.includes('bg-slate-900'), `star import gave ${labels.length} items`);
});

check('an import indented inside a function still counts', () => {
  const labels = completionLabels('def build():\n    import tkwind as tw\n    tw.apply(root, "bg-sla")\n', 'bg-sla');
  assert.ok(labels.includes('bg-slate-900'), `indented import gave ${labels.length} items`);
});

check('hover fires through an alias too', () => {
  const doc = makeDocument('import tkwind as tw\ntw.apply(root, "bg-slate-900 p-4")\n');
  const position = doc.positionAt(doc.getText().indexOf('p-4') + 1);
  const hover = captured.hover.provider.provideHover(doc, position);
  assert.ok(hover && hover.contents.value.includes('16px padding'), hover && hover.contents.value);
});

check('a name that is not imported is left alone', () => {
  const labels = completionLabels('import tkwind as tw\nuc.apply(root, "bg-sla")\n', 'bg-sla');
  assert.strictEqual(labels.length, 0, 'offered classes for a name the file never imported');
});

// The extension validates every open document as it activates, so a second
// activate() with this document open is the same path VS Code takes on open.
const diagnosticDoc = makeDocument([
  'import tkwind as uc',
  'uc.apply(w, "bg-slate-900 p-4 bg-slate-901 hover-bg-blue-700 rounded-[9px]")',
  ''
].join('\n'));
stub.workspace.textDocuments = [diagnosticDoc];
ext.activate(context);

check('one squiggle, on the class tkwind does not know', () => {
  const list = captured.diagnostics.entries.get('file:///demo.py') || [];
  assert.strictEqual(list.length, 1, `expected 1 diagnostic, got ${list.length}: ${list.map((d) => d.message).join(' | ')}`);
  assert.ok(list[0].message.includes('bg-slate-901'), list[0].message);
});

check('the squiggle points at the exact word', () => {
  const list = captured.diagnostics.entries.get('file:///demo.py') || [];
  const text = diagnosticDoc.getText();
  const start = diagnosticDoc.offsetAt(list[0].range.start);
  const end = diagnosticDoc.offsetAt(list[0].range.end);
  assert.strictEqual(text.slice(start, end), 'bg-slate-901');
});

check('the squiggle message says how to fix a stale class list', () => {
  const list = captured.diagnostics.entries.get('file:///demo.py') || [];
  assert.ok(list[0].message.includes('Rebuild class list'), list[0].message);
  const stamped = require('../classes.json').tkwind_version;
  assert.ok(list[0].message.includes(stamped), `message does not name the tkwind version it was built from (${stamped})`);
});

check('variants and bracket values are not flagged', () => {
  const list = captured.diagnostics.entries.get('file:///demo.py') || [];
  const flagged = list.map((d) => d.message).join(' ');
  assert.ok(!flagged.includes('hover-bg-blue-700'), 'flagged a valid hover variant');
  assert.ok(!flagged.includes('rounded-[9px]'), 'flagged a valid bracket value');
});

check('a string in another library is left alone', () => {
  const otherDoc = makeDocument('import json\njson.loads("not-a-tkwind-class")\n');
  stub.workspace.textDocuments = [otherDoc];
  ext.activate(context);
  const list = captured.diagnostics.entries.get('file:///demo.py') || [];
  assert.strictEqual(list.length, 0, `flagged ${list.length} diagnostics outside a tkwind call`);
});

console.log(results.join('\n'));
const failed = results.filter((line) => line.startsWith('FAIL'));
console.log(failed.length === 0 ? `\nall ${results.length} checks passed` : `\n${failed.length} of ${results.length} checks failed`);
if (failed.length) process.exitCode = 1;
