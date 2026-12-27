#!/usr/bin/env python3
"""Build classes.json for the tkwind VS Code extension out of tkwind itself.

Nothing about the class list is written by hand here. The candidates come from
the library's own data (tkwind.THEME, its _PADDING / _MARGIN / _SPACE / _STATES /
BREAKPOINTS / _CURSORS / _EXACT tables) and from the string literals inside its
parser, which
this script reads out of the source with ast. Every candidate is then put
through tkwind.parse(): whatever parses becomes a known class, whatever raises
UnknownUtility is dropped. So the extension can never offer a class the library
rejects, and a class that a new version adds from the theme or from a literal
in the parser shows up the next time this runs.

The plain-English text for hover comes from the style dict tkwind returns, so it
describes what the class actually does rather than what someone once wrote down.

Usage
    python3 tools/generate_classes.py --out classes.json
    python3 tools/generate_classes.py --tkwind /path/to/tkwind.py --out /tmp/c.json

It needs tkinter importable. Where Tk is missing it stubs the module, which is
safe because only the parser is used and the parser never touches Tk.
"""

from __future__ import annotations

import argparse
import ast
import datetime
import hashlib
import importlib.util
import json
import os
import sys
import types


# --------------------------------------------------------------------------
# Loading tkwind
# --------------------------------------------------------------------------

def _stub_tkinter():
    """Give tkwind the tkinter it imports, for machines without Tk."""
    tkinter = types.ModuleType("tkinter")

    class _Widget:  # only ever used as a base class at import time
        pass

    class _Var:
        def __init__(self, *args, **kwargs):
            pass

    tkinter.Tk = _Widget
    tkinter.Toplevel = _Widget
    tkinter.Frame = _Widget
    tkinter.Label = _Widget
    tkinter.Button = _Widget
    tkinter.Canvas = _Widget
    tkinter.Text = _Widget
    tkinter.Entry = _Widget
    tkinter.StringVar = _Var
    tkinter.IntVar = _Var

    ttk = types.ModuleType("tkinter.ttk")
    ttk.Button = _Widget
    ttk.Label = _Widget
    ttk.Frame = _Widget
    ttk.Style = _Widget
    ttk.Entry = _Widget
    tkinter.ttk = ttk

    font = types.ModuleType("tkinter.font")
    font.Font = _Widget
    font.nametofont = lambda *a, **k: _Widget()
    tkinter.font = font

    sys.modules["tkinter"] = tkinter
    sys.modules["tkinter.ttk"] = ttk
    sys.modules["tkinter.font"] = font


def load_tkwind(path=None):
    """Import tkwind, from a path if given, and return (module, source text)."""
    try:
        import tkinter  # noqa: F401
    except Exception:
        _stub_tkinter()

    if path:
        target = os.path.abspath(path)
        if os.path.isdir(target):
            target = os.path.join(target, "tkwind.py")
        spec = importlib.util.spec_from_file_location("tkwind_for_generator", target)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with open(target, "r", encoding="utf-8") as handle:
            source = handle.read()
        return module, source, target

    import tkwind as module  # noqa: WPS433
    import inspect

    source = inspect.getsource(module)
    return module, source, os.path.abspath(module.__file__)


# --------------------------------------------------------------------------
# Reading the parser's own literals out of the source
# --------------------------------------------------------------------------

PARSER_FUNCTIONS = ("_utility", "_font_rule", "_arbitrary")


def _strings_in(node):
    out = []
    for child in ast.walk(node):
        if isinstance(child, ast.Constant) and isinstance(child.value, str):
            out.append(child.value)
    return out


def scan_parser(source):
    """Return (literals, prefixes, dict_keys) found inside the parser functions."""
    tree = ast.parse(source)
    literals, prefixes, dict_keys = set(), set(), set()

    for node in ast.walk(tree):
        if not isinstance(node, ast.FunctionDef) or node.name not in PARSER_FUNCTIONS:
            continue

        # Every string constant the parser compares against, uses as a dict key,
        # or holds in a tuple of prefixes. Taking all of them is deliberate:
        # the parser writes its prefixes as `name.startswith(prefix)` over a
        # tuple, so reading only comparison operands would miss bg- and fg-.
        literals.update(_strings_in(node))

        for child in ast.walk(node):
            if isinstance(child, ast.Dict):
                for key in child.keys:
                    if isinstance(key, ast.Constant) and isinstance(key.value, str):
                        dict_keys.add(key.value)

    literals.update(dict_keys)
    for literal in list(literals):
        if literal.endswith("-"):
            prefixes.add(literal)

    return literals, prefixes, dict_keys


# --------------------------------------------------------------------------
# Candidates
# --------------------------------------------------------------------------

def colour_names(theme):
    names = []
    for family, value in theme["colors"].items():
        if isinstance(value, str):
            names.append(family)
        else:
            names.extend(f"{family}-{shade}" for shade in value)
    return names


def candidate_tokens(module, source):
    theme = module.THEME
    literals, prefixes, _dict_keys = scan_parser(source)

    colours = colour_names(theme)
    spacing = list(theme["spacing"])
    sizes = list(theme["font_sizes"])
    weights = list(theme["font_weights"])
    borders = list(theme["border_widths"])
    radii = list(theme["radius"])
    digits = [str(n) for n in range(0, 97)]

    # Tables the module keeps at module level rather than inside a function.
    for name, key in (("_PADDING", 0), ("_MARGIN", 0), ("_SPACE", 0),
                      ("_STATES", None), ("BREAKPOINTS", None), ("_CURSORS", None)):
        table = getattr(module, name, ())
        if name in ("_PADDING", "_MARGIN", "_SPACE"):
            prefixes.update(entry[key] for entry in table)
        elif name == "_CURSORS":
            literals.update(table.keys())
        elif name == "_STATES":
            literals.update(table)
    exact = getattr(module, "_EXACT", {})
    literals.update(exact.keys())

    values = set()
    values.update(colours)
    values.update(spacing)
    values.update(sizes)
    values.update(weights)
    values.update(borders)
    values.update(radii)
    values.update(digits)
    # Margins take one keyword value that is not a spacing step
    if getattr(module, "_MARGIN", ()):
        values.add("auto")
    # Bare literals the parser compares against, so order-first and the cursor
    # names resolve; anything that does not parse is dropped below.
    values.update(lit for lit in literals if lit and " " not in lit)
    values.update(getattr(module, "_CURSORS", {}).keys())

    tokens = set()
    for literal in literals:
        if not literal or " " in literal:
            continue
        tokens.add(literal)

    for prefix in prefixes:
        for value in values:
            tokens.add(prefix + value)

    return tokens


def arbitrary_prefixes(module, source, parse):
    """Which prefixes accept a bracket value, e.g. bg-[#1da1f2]."""
    literals, prefixes, _ = scan_parser(source)
    candidates = {item.rstrip("-") for item in prefixes}
    candidates.update(item for item in literals if item and "-" not in item)

    out = set()
    for prefix in candidates:
        for probe in (f"{prefix}-[7]", f"{prefix}-[#123456]"):
            try:
                parse(probe)
            except Exception:
                continue
            out.add(prefix)
            break
    return out


# --------------------------------------------------------------------------
# Plain English from the style dict the library returns
# --------------------------------------------------------------------------

ALIGN = {"w": "left", "center": "centre", "e": "right"}
ITEMS = {
    "start": "start (top or left)",
    "center": "centre",
    "end": "end (bottom or right)",
    "stretch": "stretch to fill",
}
JUSTIFY = {
    "start": "packed at the start",
    "center": "packed in the centre",
    "end": "packed at the end",
    "between": "spread out with space between them",
}


def source_features(source):
    """What this version of the library actually does, read from its own source.

    rounded-* is parsed by every version, but only the rounded-corners line
    paints real corners, and only it raises padding to the radius on its own.
    Asking the source means the hover text can never describe behaviour the
    version being read does not have.
    """
    return {
        "rounded_paints": "rounded_backend" in source or "from PIL import" in source,
        "auto_padding": "TKWIND_ROUND_PADDING" in source,
    }


def describe(props, theme, features=None):
    """One plain-English sentence per property the class sets."""
    features = features or {}
    out = []
    default_border = theme.get("border_default")

    bg = props.get("bg")
    if bg == "transparent":
        out.append("Background transparent (Tk always paints a background, so this is accepted and nothing is painted)")
    elif bg:
        out.append(f"Background colour {bg}")

    fg = props.get("fg")
    if fg == "transparent":
        out.append("Text colour transparent (accepted, and the text keeps its own colour)")
    elif fg:
        out.append(f"Text colour {fg}")

    padx, pady = props.get("padx"), props.get("pady")
    if padx is not None and pady is not None:
        if padx == pady:
            out.append(f"{padx}px padding on all four sides")
        else:
            out.append(f"{padx}px padding on the left and right, {pady}px on the top and bottom")
    elif padx is not None:
        out.append(f"{padx}px padding on the left and right")
    elif pady is not None:
        out.append(f"{pady}px padding on the top and bottom")

    if "font_size" in props:
        out.append(f"Font size {props['font_size']}px")

    if "font_weight" in props:
        if props["font_weight"] == "bold":
            out.append("Bold text")
        else:
            out.append("Normal weight text (Tk draws only normal and bold, so every weight below semibold looks the same)")

    if "font_slant" in props:
        out.append("Italic text" if props["font_slant"] == "italic" else "Upright text")

    relief = props.get("relief")
    if relief:
        width = props.get("border_width", 0)
        out.append(f"A {width}px raised bevel standing in for a shadow (Tk cannot draw real shadows)")

    if "border_width" in props and not relief:
        width = props["border_width"]
        colour = props.get("border_color")
        if width == 0:
            out.append("No border")
        elif colour and colour == default_border:
            out.append(f"A {width}px border in the default colour {colour}")
        elif colour:
            out.append(f"A {width}px border in {colour}")
        else:
            out.append(f"A {width}px border")

    if "border_color" in props and "border_width" not in props:
        out.append(f"Border colour {props['border_color']}")

    if "rounded" in props:
        radius = props["rounded"]
        if radius == 0:
            out.append("Square corners: no rounding")
        elif features.get("rounded_paints"):
            if radius >= 9999:
                out.append("Fully rounded corners, a pill shape, painted by tkwind")
            else:
                out.append(f"{radius}px corner radius, painted by tkwind")
            if features.get("auto_padding"):
                out.append("On a widget that draws its own text, padding is raised to the radius when it is smaller, so text is never cut by the corner")
        elif radius >= 9999:
            out.append("Fully rounded corners (stored, but Tk paints square corners so nothing changes on screen)")
        else:
            out.append(f"{radius}px corner radius (stored, but Tk paints square corners so nothing changes on screen)")

    if "gap" in props:
        out.append(f"{props['gap']}px gap between the children")

    sides = {"mt": "top", "mr": "right", "mb": "bottom", "ml": "left"}
    margins = [(sides[key], props[key]) for key in ("mt", "mr", "mb", "ml") if key in props]
    if margins:
        if len(margins) == 4 and len({value for _, value in margins}) == 1:
            value = margins[0][1]
            if value == "auto":
                out.append("Centred in the space around it, on all four sides")
            else:
                out.append(f"{value}px margin on all four sides")
        else:
            names = {side for side, _ in margins}
            if {value for _, value in margins} == {"auto"} and names == {"left", "right"}:
                out.append("Centred horizontally, by an automatic left and right margin")
            elif {value for _, value in margins} == {"auto"} and names == {"top", "bottom"}:
                out.append("Centred vertically, by an automatic top and bottom margin")
            else:
                parts = []
                for side, value in margins:
                    parts.append(f"{side} {'centred' if value == 'auto' else str(value) + 'px'}")
                out.append("Margin: " + ", ".join(parts))

    for key, where in (("space_x", "side by side"), ("space_y", "stacked")):
        if key in props:
            out.append(f"{props[key]}px between children {where}")

    if props.get("flex"):
        out.append("Makes this widget a flex container, so its children are laid out by tkwind")

    if "flex_dir" in props:
        out.append("Children stacked in a row" if props["flex_dir"] == "row" else "Children stacked in a column")

    if props.get("wrap"):
        out.append("Children wrap onto more than one line when they run out of room")

    if "align_x" in props:
        out.append(f"Content aligned to the {ALIGN.get(props['align_x'], props['align_x'])}")

    if "width" in props:
        out.append(f"{props['width']}px wide")
    if "height" in props:
        out.append(f"{props['height']}px tall")
    if props.get("w_full"):
        out.append("Stretches to the full width of its parent")
    if props.get("h_full"):
        out.append("Stretches to the full height of its parent")

    if props.get("underline"):
        out.append("Underlined text")
    if props.get("overstrike"):
        out.append("Struck-through text")
    if props.get("truncate"):
        out.append("Long text is cut off instead of wrapping")

    if "leading" in props:
        out.append(f"{props['leading']}px line spacing (tk.Text only)")

    if "cursor" in props:
        out.append(f"The mouse cursor becomes {props['cursor']} over this widget")

    if "ring_width" in props:
        width = props["ring_width"]
        out.append("No focus ring" if width == 0 else f"A {width}px focus ring")
    if "ring_color" in props:
        out.append(f"Focus ring colour {props['ring_color']}")

    if "order" in props:
        order = props["order"]
        if order == -9999:
            out.append("Sorted to the front inside a flex container")
        elif order == 9999:
            out.append("Sorted to the back inside a flex container")
        else:
            out.append(f"Sorted into position {order} inside a flex container")

    if "items" in props:
        out.append(f"Children aligned to the {ITEMS.get(props['items'], props['items'])}")

    if "justify" in props:
        out.append(f"Children {JUSTIFY.get(props['justify'], props['justify'])}")

    if not out:
        out.append("Accepted by tkwind and kept on the style dict, with nothing to paint")
    return out


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------

def build(module, source, source_path):
    theme = module.THEME
    parse = module.parse

    features = source_features(source)
    classes = {}
    rejected = 0

    for token in sorted(candidate_tokens(module, source)):
        try:
            props = parse(token)
        except Exception:
            rejected += 1
            continue
        classes[token] = {"props": props, "text": describe(props, theme, features)}

    states = list(getattr(module, "_STATES", ("hover", "disabled")))
    breakpoints = [[name, width] for name, width in getattr(module, "BREAKPOINTS", ())]
    arbitrary = sorted(arbitrary_prefixes(module, source, parse))

    digest = hashlib.sha256(source.encode("utf-8")).hexdigest()

    return {
        "tkwind_version": getattr(module, "__version__", "unknown"),
        "generated_at": datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat(),
        "generated_from": {"file": os.path.basename(source_path), "sha256": digest},
        "generator": "tools/generate_classes.py",
        "variants": {"states": states, "breakpoints": breakpoints},
        "arbitrary_prefixes": arbitrary,
        "source_features": features,
        "counts": {"classes": len(classes), "candidates_rejected": rejected},
        "classes": classes,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--out", default="classes.json", help="where to write the JSON")
    parser.add_argument("--tkwind", default=None, help="path to tkwind.py or the folder holding it")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)

    module, source, source_path = load_tkwind(args.tkwind)
    data = build(module, source, source_path)

    out_path = os.path.abspath(args.out)
    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1, sort_keys=True)
        handle.write("\n")

    if not args.quiet:
        counts = data["counts"]
        print(f"tkwind {data['tkwind_version']} from {source_path}")
        print(f"{counts['classes']} class names kept, {counts['candidates_rejected']} candidates rejected by parse()")
        print(f"states {data['variants']['states']}, breakpoints {data['variants']['breakpoints']}")
        print(f"arbitrary prefixes {len(data['arbitrary_prefixes'])}")
        print(f"wrote {out_path} ({os.path.getsize(out_path)} bytes)")
        for sample in ("bg-slate-900", "p-4", "text-sm", "hover-bg-blue-700", "rounded-full"):
            entry = data["classes"].get(sample)
            if entry:
                print(f"  {sample}: {entry['text'][0]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
