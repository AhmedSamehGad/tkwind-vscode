# tkwind for VS Code

Autocomplete, hover text and typo warnings for [tkwind](https://pypi.org/project/tkwind/) class strings in Python.

```python
import tkwind as uc

uc.apply(button, "bg-blue-600 fg-white px-4 py-2 hover-bg-blue-700")
```

Inside those quotes you get:

- **Completion** for every class name tkwind accepts. Typing `bg-sla` lists the slate shades; typing `hover-` lists the hover variants; `md:`, `lg:`, `xl:` and `2xl:` work the same way.
- **Hover** saying what the class does in plain English, built from the style dict tkwind itself returns: `p-4` reads "16px padding on all four sides".
- **A warning squiggle** under a class tkwind does not recognise, so a typo does not become a silently unstyled widget.

It only acts inside a string that is an argument of `tkwind.apply(...)` or `tkwind.parse(...)`, and only in files that import tkwind. `parser.parse("2026-12-24")` from another library is left alone.

## Where the class list comes from

Nothing is typed out by hand. `classes.json` is generated from the library itself:

```
python3 tools/generate_classes.py --out classes.json
```

The script imports tkwind, collects candidate tokens from its own data (`THEME` colours, spacing, font sizes, weights, border widths, radii, its `_PADDING`, `_MARGIN` and `_SPACE` tables, plus the literals inside its parser, read out of the source with `ast`), and then puts every candidate through `tkwind.parse()`. Whatever parses is a known class; whatever raises `UnknownUtility` is dropped. The plain-English hover text is derived from the style dict that same call returns, so the descriptions cannot drift from the code.

**After a new tkwind release**, regenerate and repackage:

```
pip install --upgrade tkwind
python3 tools/generate_classes.py --out classes.json
npx @vscode/vsce package
```

Or, without repackaging, run **tkwind: Rebuild class list from the installed tkwind** from the command palette. It runs the same script with the interpreter in `tkwind.pythonPath` and keeps the result in the extension's global storage, which takes priority over the bundled list. `tkwind: Show class list info` says which version and how many class names are loaded.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `tkwind.diagnostics.enabled` | `true` | Show the squiggle for unknown class names. |
| `tkwind.pythonPath` | `python3` | Interpreter used by the rebuild command. It must be the one with tkwind installed. |

## Remote SSH

The extension is declared `"extensionKind": ["workspace"]`, so it runs in the remote extension host. Install it on the machine where the files are, not on the laptop:

```
code --install-extension tkwind-0.1.1.vsix
```

Run on the remote, over the same SSH connection VS Code uses.

## Limits

- Only class strings that are literals are read. A class string held in a variable or built with f-strings gets no completion.
- A class that a future tkwind adds in a way the generator cannot see (a new family whose values are neither theme data nor a literal in the parser) will be squiggled until `classes.json` is regenerated. The warning message names the version the list came from.
- Bracket values such as `bg-[#1da1f2]` are accepted by pattern, not by checking the value inside.
