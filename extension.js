'use strict';

// tkwind for VS Code.
//
// Three things, all scoped to the string argument of tkwind.apply(...) and
// tkwind.parse(...) in Python files:
//   * autocomplete of class names
//   * hover text saying what the class does
//   * a warning squiggle under a class name tkwind does not recognise
//
// The class list is never written by hand here. It comes from classes.json,
// which tools/generate_classes.py produces by asking tkwind itself.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const vscode = require('vscode');

const DEBOUNCE_MS = 250;
const FALLBACK_STATES = ['hover', 'disabled'];
const FALLBACK_BREAKPOINTS = [['md', 768], ['lg', 1024], ['xl', 1280], ['2xl', 1536]];

let model = null;
let collection = null;
const timers = new Map();

function activate(context) {
  collection = vscode.languages.createDiagnosticCollection('tkwind');
  context.subscriptions.push(collection);

  loadModel(context);

  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider({ language: 'python' }, completionProvider, '-', ':'),
    vscode.languages.registerHoverProvider({ language: 'python' }, hoverProvider),
    vscode.workspace.onDidOpenTextDocument((doc) => scheduleValidate(doc)),
    vscode.workspace.onDidChangeTextDocument((event) => scheduleValidate(event.document)),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      timers.delete(uriKey(doc.uri));
      if (collection) collection.delete(doc.uri);
    }),
    vscode.commands.registerCommand('tkwind.showInfo', () => showInfo()),
    vscode.commands.registerCommand('tkwind.rebuildClasses', () => rebuildClasses(context))
  );

  for (const doc of vscode.workspace.textDocuments || []) validate(doc);
}

function deactivate() {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  if (collection) collection.dispose();
  collection = null;
  model = null;
}

// ---------------------------------------------------------------- the model

function loadModel(context) {
  const bundled = path.join(context.extensionPath, 'classes.json');
  let file = bundled;
  try {
    const rebuilt = path.join(context.globalStorageUri.fsPath, 'classes.json');
    if (fs.existsSync(rebuilt)) file = rebuilt;
  } catch (err) {
    // No global storage yet: the bundled list is the one to use.
  }

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const classes = new Map();
  for (const [name, entry] of Object.entries(raw.classes || {})) {
    classes.set(name, {
      props: entry.props || {},
      text: Array.isArray(entry.text) ? entry.text : [String(entry.text || '')]
    });
  }

  model = {
    version: raw.tkwind_version || 'unknown',
    generatedAt: raw.generated_at || '',
    classes,
    arbitrary: new Set(raw.arbitrary_prefixes || []),
    states: (raw.variants && raw.variants.states) || FALLBACK_STATES,
    breakpoints: (raw.variants && raw.variants.breakpoints) || FALLBACK_BREAKPOINTS,
    file
  };
}

function uriKey(uri) {
  return uri && uri.toString ? uri.toString() : String(uri);
}

// -------------------------------------------------- finding the class strings

// The module names this file uses for tkwind, so `parser.parse("2026-01-01")`
// from some other library is left alone.
function moduleNames(text) {
  const names = new Set(['tkwind']);
  const bare = new Set();
  let match;

  const importRe = /^[ \t]*import[ \t]+tkwind[ \t]*(?:as[ \t]+([A-Za-z_]\w*))?/gm;
  while ((match = importRe.exec(text))) names.add(match[1] || 'tkwind');

  const fromRe = /^[ \t]*from[ \t]+tkwind[ \t]+import[ \t]+([^\n#]+)/gm;
  while ((match = fromRe.exec(text))) {
    const what = match[1];
    if (what.includes('*') || /\bapply\b/.test(what)) bare.add('apply');
    if (what.includes('*') || /\bparse\b/.test(what)) bare.add('parse');
  }

  return { names, bare };
}

// Index just past the bracket that closes the one at openIndex, or -1.
function matchingClose(text, openIndex) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [];
  let i = openIndex;

  while (i < text.length) {
    const ch = text[i];

    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const triple = text.startsWith(ch.repeat(3), i);
      const quote = triple ? ch.repeat(3) : ch;
      i += quote.length;
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text.startsWith(quote, i)) {
          i += quote.length;
          break;
        }
        if (!triple && text[i] === '\n') break;
        i += 1;
      }
      continue;
    }

    if (pairs[ch]) {
      stack.push(pairs[ch]);
      i += 1;
      continue;
    }

    if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.length === 0) return -1;
      stack.pop();
      if (stack.length === 0) return i;
      i += 1;
      continue;
    }

    i += 1;
  }

  return -1;
}

// Every string literal sitting at the top level of the call's arguments.
function stringsInside(text, from, to) {
  const out = [];
  let depth = 0;
  let i = from;

  while (i < to) {
    const ch = text[i];

    if (ch === '#') {
      while (i < to && text[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const triple = text.startsWith(ch.repeat(3), i);
      const quote = triple ? ch.repeat(3) : ch;
      const contentStart = i + quote.length;
      let j = contentStart;
      let closed = false;
      while (j < to) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text.startsWith(quote, j)) {
          closed = true;
          break;
        }
        if (!triple && text[j] === '\n') break;
        j += 1;
      }
      if (closed && depth === 0) out.push({ start: contentStart, end: j });
      i = closed ? j + quote.length : j;
      continue;
    }

    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);

    i += 1;
  }

  return out;
}

// All class strings in the document, as [start, end) offsets into the text.
function classStrings(text) {
  const { names, bare } = moduleNames(text);
  const out = [];
  const callRe = /(?:([A-Za-z_]\w*)\s*\.\s*)?(apply|parse)\s*\(/g;
  let match;

  while ((match = callRe.exec(text))) {
    const qualifier = match[1];
    const fn = match[2];

    if (qualifier) {
      if (!names.has(qualifier)) continue;
    } else if (!bare.has(fn)) {
      continue;
    }

    const openIndex = match.index + match[0].length - 1;
    const closeIndex = matchingClose(text, openIndex);
    if (closeIndex < 0) continue;

    for (const str of stringsInside(text, openIndex + 1, closeIndex)) out.push(str);
  }

  return out;
}

function stringAt(strings, offset) {
  for (const str of strings) {
    if (offset >= str.start && offset <= str.end) return str;
  }
  return null;
}

function isTokenChar(ch) {
  return ch !== undefined && !/\s/.test(ch);
}

// The whole class token around the cursor, and the part of it before the cursor.
function tokenAt(text, str, offset) {
  let start = offset;
  while (start > str.start && isTokenChar(text[start - 1])) start -= 1;
  let end = offset;
  while (end < str.end && isTokenChar(text[end])) end += 1;
  return { start, end, text: text.slice(start, end) };
}

// "hover-bg-blue-700" -> { prefix: 'hover-', rest: 'bg-blue-700' }
// "md:text-sm" -> { prefix: 'md:', rest: 'text-sm' }
function splitPrefix(token) {
  let prefix = '';
  let rest = token;

  for (const bp of model.breakpoints) {
    const name = Array.isArray(bp) ? bp[0] : bp;
    if (rest.startsWith(name + ':')) {
      prefix += rest.slice(0, name.length + 1);
      rest = rest.slice(name.length + 1);
      break;
    }
  }

  for (const state of model.states) {
    for (const sep of ['-', ':']) {
      if (rest.startsWith(state + sep)) {
        prefix += rest.slice(0, state.length + 1);
        rest = rest.slice(state.length + 1);
        return { prefix, rest };
      }
    }
  }

  return { prefix, rest };
}

function isArbitrary(rest) {
  const open = rest.indexOf('[');
  if (open <= 0 || !rest.endsWith(']')) return false;
  const prefix = rest.slice(0, open).replace(/-$/, '');
  return model.arbitrary.has(prefix);
}

function isKnownToken(token) {
  const { rest } = splitPrefix(token);
  return model.classes.has(rest) || isArbitrary(rest);
}

// --------------------------------------------------------------- completion

const completionProvider = {
  provideCompletionItems(document, position) {
    if (!model) return undefined;

    const text = document.getText();
    const offset = document.offsetAt(position);
    const str = stringAt(classStrings(text), offset);
    if (!str) return undefined;

    const token = tokenAt(text, str, offset);
    const typed = text.slice(token.start, offset);
    const { prefix, rest } = splitPrefix(typed);

    const replaceRange = new vscode.Range(document.positionAt(token.start), document.positionAt(offset));
    const needle = rest.toLowerCase();
    const items = [];

    for (const [name, entry] of model.classes) {
      if (needle && !name.toLowerCase().startsWith(needle)) continue;
      // "rounded-" and "border-" parse as their bare form. They stay known so
      // nothing is flagged, but nobody means to type them.
      if (name.endsWith('-')) continue;

      const full = prefix + name;
      const item = new vscode.CompletionItem(full, vscode.CompletionItemKind.Value);
      item.insertText = full;
      item.filterText = full;
      item.range = replaceRange;
      item.detail = entry.text[0] || name;
      item.documentation = new vscode.MarkdownString(entry.text.join('\n\n'));
      // Sort numbers by value, so the slate shades read 50, 100, ... 950
      // rather than 100, 200, 300, 400, 50.
      item.sortText = name.replace(/\d+/g, (digits) => digits.padStart(4, '0'));
      items.push(item);
    }

    return new vscode.CompletionList(items, false);
  }
};

// -------------------------------------------------------------------- hover

function prefixSentence(prefix) {
  if (!prefix) return '';

  for (const bp of model.breakpoints) {
    const name = Array.isArray(bp) ? bp[0] : bp;
    const min = Array.isArray(bp) ? bp[1] : null;
    if (prefix.startsWith(name + ':')) {
      return min ? `On windows ${min}px wide and up: ` : `On wider windows: `;
    }
  }

  if (prefix.startsWith('hover')) return 'While the mouse is over the widget: ';
  if (prefix.startsWith('disabled')) return 'While the widget is disabled (ttk widgets only): ';
  return '';
}

const hoverProvider = {
  provideHover(document, position) {
    if (!model) return undefined;

    const text = document.getText();
    const offset = document.offsetAt(position);
    const str = stringAt(classStrings(text), offset);
    if (!str) return undefined;

    const token = tokenAt(text, str, offset);
    if (!token.text || /\s/.test(token.text)) return undefined;

    const { prefix, rest } = splitPrefix(token.text);
    const entry = model.classes.get(rest);

    const contents = new vscode.MarkdownString();
    contents.appendMarkdown(`**${token.text}**\n\n`);

    if (entry) {
      const lead = prefixSentence(prefix);
      const lines = entry.text.map((line) => lead + line.charAt(0).toLowerCase() + line.slice(1));
      contents.appendMarkdown(lines.join('\n\n'));
      contents.appendMarkdown(`\n\nClass \`${rest}\` from tkwind ${model.version}.`);
    } else if (isArbitrary(rest)) {
      contents.appendMarkdown('An arbitrary value: tkwind reads the number or colour inside the brackets.');
    } else {
      contents.appendMarkdown(`tkwind ${model.version} has no class called \`${rest}\`.`);
    }

    return new vscode.Hover(contents, new vscode.Range(document.positionAt(token.start), document.positionAt(token.end)));
  }
};

// -------------------------------------------------------------- diagnostics

function scheduleValidate(document) {
  const key = uriKey(document && document.uri);
  const existing = timers.get(key);
  if (existing) clearTimeout(existing);
  timers.set(key, setTimeout(() => {
    timers.delete(key);
    validate(document);
  }, DEBOUNCE_MS));
}

function diagnosticsEnabled() {
  try {
    const cfg = vscode.workspace.getConfiguration('tkwind');
    return cfg.get('diagnostics.enabled') !== false;
  } catch (err) {
    return true;
  }
}

function validate(document) {
  if (!collection || !model) return;
  if (!document || document.languageId !== 'python') return;

  if (!diagnosticsEnabled()) {
    collection.delete(document.uri);
    return;
  }

  const text = document.getText();
  const diagnostics = [];

  for (const str of classStrings(text)) {
    const body = text.slice(str.start, str.end);
    const tokenRe = /\S+/g;
    let match;

    while ((match = tokenRe.exec(body))) {
      const token = match[0];
      if (isKnownToken(token)) continue;

      const start = str.start + match.index;
      const end = start + token.length;
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(document.positionAt(start), document.positionAt(end)),
        `tkwind does not recognise '${token}'. The class list comes from tkwind ${model.version}; if you updated tkwind, run "tkwind: Rebuild class list from the installed tkwind".`,
        vscode.DiagnosticSeverity.Warning
      );
      diagnostic.source = 'tkwind';
      diagnostic.code = 'unknown-class';
      diagnostics.push(diagnostic);
    }
  }

  collection.set(document.uri, diagnostics);
}

// ---------------------------------------------------------------- commands

function showInfo() {
  if (!model) return;
  vscode.window.showInformationMessage(
    `tkwind ${model.version}: ${model.classes.size} class names, generated ${model.generatedAt || 'unknown'}, loaded from ${model.file}.`
  );
}

async function rebuildClasses(context) {
  const cfg = vscode.workspace.getConfiguration('tkwind');
  const python = cfg.get('pythonPath') || 'python3';
  const script = path.join(context.extensionPath, 'tools', 'generate_classes.py');
  const outDir = context.globalStorageUri.fsPath;
  const out = path.join(outDir, 'classes.json');

  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (err) {
    // Already there.
  }

  const result = await new Promise((resolve) => {
    cp.execFile(python, [script, '--out', out], { cwd: context.extensionPath }, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr });
    });
  });

  if (result.error) {
    const detail = String(result.stderr || result.error.message || '').trim().split('\n').slice(-4).join(' ');
    vscode.window.showErrorMessage(`tkwind: could not rebuild the class list with ${python}. ${detail}`);
    return;
  }

  loadModel(context);
  for (const doc of vscode.workspace.textDocuments || []) validate(doc);
  vscode.window.showInformationMessage(
    `tkwind: class list rebuilt from tkwind ${model.version}, ${model.classes.size} class names.`
  );
}

module.exports = { activate, deactivate };
