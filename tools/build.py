#!/usr/bin/env python3
"""Build the extension's .vsix in one command.

    python3 tools/build.py --tkwind /path/to/tkwind.py --version 0.1.1

It regenerates classes.json from that tkwind source, sets the extension version
in package.json, runs vsce, and prints what came out. That is the whole switch
between "built against the released library" and "built against the rounded
branch": the --tkwind path, and the version.

--library-version stamps the version the class list is meant to ship with, for
the case where the source in hand still carries the previous __version__ while
the release it belongs to has moved on. Both numbers are recorded in
classes.json so the difference is never lost.

The extension does not bundle tkwind. It bundles this class list, and its
"Rebuild class list" command calls the installed library at runtime.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import generate_classes as gen  # noqa: E402


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--tkwind", required=True, help="path to the tkwind.py to generate from")
    parser.add_argument("--version", required=True, help="version for the extension itself")
    parser.add_argument("--library-version", default=None, help="the tkwind version this class list ships with")
    parser.add_argument("--out", default=None, help="where to write the .vsix")
    parser.add_argument("--no-package", action="store_true", help="write classes.json and package.json only")
    args = parser.parse_args(argv)

    module, source, source_path = gen.load_tkwind(args.tkwind)
    data = gen.build(module, source, source_path)

    file_version = data["tkwind_version"]
    if args.library_version and args.library_version != file_version:
        print(
            f"note: the source says __version__ = {file_version!r}. Stamping the class list as "
            f"{args.library_version} because that is the release it ships with, and recording both."
        )
        data["source_version_in_file"] = file_version
        data["tkwind_version"] = args.library_version

    with open(os.path.join(ROOT, "classes.json"), "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1, sort_keys=True)
        handle.write("\n")

    package_path = os.path.join(ROOT, "package.json")
    with open(package_path, "r", encoding="utf-8") as handle:
        package = json.load(handle)
    package["version"] = args.version
    with open(package_path, "w", encoding="utf-8") as handle:
        json.dump(package, handle, indent=2)
        handle.write("\n")

    features = data["source_features"]
    rounded = "painted by tkwind" if features.get("rounded_paints") else "square, as Tk paints them"
    print(f"source:    {source_path} (sha256 {data['generated_from']['sha256'][:12]}...)")
    print(f"classes:   {data['counts']['classes']} names, stamped tkwind {data['tkwind_version']}")
    print(f"corners:   rounded-* described as {rounded}")
    print(f"padding:   automatic rule {'described' if features.get('auto_padding') else 'absent from this source'}")
    print(f"extension: {package['publisher']}.{package['name']} {package['version']}")

    if args.no_package:
        return 0

    vsce = os.path.join(ROOT, "node_modules", ".bin", "vsce")
    if not os.path.exists(vsce):
        print("vsce is not installed here. Run: npm install --no-save @vscode/vsce", file=sys.stderr)
        return 1

    out = args.out or os.path.join(ROOT, f"{package['name']}-{package['version']}.vsix")
    subprocess.run(
        [vsce, "package", "--allow-missing-repository", "--no-dependencies", "--out", out],
        cwd=ROOT,
        check=True,
    )

    with open(out, "rb") as handle:
        digest = hashlib.sha256(handle.read()).hexdigest()
    print(f"vsix:      {out} ({os.path.getsize(out)} bytes, sha256 {digest})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
