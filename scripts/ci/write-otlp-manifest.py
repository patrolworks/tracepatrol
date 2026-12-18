#!/usr/bin/env python3
import hashlib, pathlib, sys
root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
lines = []
for base in ["src/otlp/proto", "src/otlp/generated"]:
    for path in sorted((root / base).rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if rel.endswith("MANIFEST.sha256") or rel.endswith("mod.rs"):
            continue
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        lines.append(f"{digest}  {rel}")
(root / "src/otlp/generated/MANIFEST.sha256").write_text("\n".join(lines) + "\n")
