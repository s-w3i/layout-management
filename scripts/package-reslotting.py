"""Package only the verified initial layouts and history, never active test data."""
import gzip
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
FILES = ("amr.json", "asrs.json", "seen_initial.csv", "eligibility.json", "recipe.json")
EXAMPLES = ("unseen_august.csv", "unseen_september.csv")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def package(source):
    manifest = json.loads((source / "manifest.json").read_bytes())
    hashes = manifest["hashes"]
    if set(hashes) != set(FILES + EXAMPLES):
        raise ValueError("Unexpected baseline contents")
    for name in EXAMPLES:
        if sha((ROOT / "resources/data" / name).read_bytes()) != hashes[name]:
            raise ValueError(f"Baseline and resources/data/{name} disagree")
    output = ROOT / "resources/reslotting"
    output.mkdir(exist_ok=True)
    for name in FILES:
        data = (source / name).read_bytes()
        if sha(data) != hashes[name]:
            raise ValueError(f"Baseline changed: {name}")
        if name in ("amr.json", "asrs.json"):
            layout = json.loads(data)
            project = layout["request"]["project"]
            # The same source label is also embedded in the generated layout and geometry.
            path = project["sku_attribute_source"]
            if Path(path).name != "medicine_sku_attributes.csv":
                raise ValueError(f"Unexpected SKU source in {name}")
            key = b'"sku_attribute_source":'
            data = data.replace(
                key + json.dumps(path).encode(),
                key + b'"resources/data/medicine_sku_attributes.csv"',
            )
            if b"/home/" in data or b"/Users/" in data:
                raise ValueError(f"Local path left in {name}")
            hashes[name] = sha(data)
        if name in ("amr.json", "asrs.json", "seen_initial.csv"):
            name += ".gz"
            data = gzip.compress(data, compresslevel=9, mtime=0)
        (output / name).write_bytes(data)
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    package(Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / ".data/reslotting/baseline")
