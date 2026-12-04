"""Removes attestation manifests (signatures, SBOMs attached to an image) from a `docker save` archive, in place.

Some registry images (Keycloak 26.5.2 from quay.io, seen 2026-12-04) carry an attached manifest whose layers are
not in the archive; containerd inside the kind node then refuses the import with "mismatched image rootfs and
manifest layers". The image itself is unchanged.
    python3 strip-attestations.py image.tar
"""
import io, json, sys, tarfile

path = sys.argv[1]
with tarfile.open(path) as src:
    members = [(m, src.extractfile(m).read() if m.isfile() else None) for m in src.getmembers()]
out = io.BytesIO()
removed = 0
with tarfile.open(fileobj=out, mode="w") as dst:
    for m, data in members:
        if m.name == "index.json":
            index = json.loads(data)
            keep = [x for x in index["manifests"] if "io.containerd.manifest.subject" not in x.get("annotations", {})]
            removed = len(index["manifests"]) - len(keep)
            index["manifests"] = keep
            data = json.dumps(index).encode()
            m.size = len(data)
        dst.addfile(m, io.BytesIO(data) if data is not None else None)
with open(path, "wb") as f:
    f.write(out.getvalue())
print(f"{path}: removed {removed} attached manifest(s)")
