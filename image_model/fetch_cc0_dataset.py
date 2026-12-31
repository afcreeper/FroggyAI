"""Fetch a license-verified CC0-1.0 dataset from The Met Open Access API v1.1.

Every downloaded item is checked explicitly for `isPublicDomain is True`,
matched against the query term in `title` or `objectName` using word boundaries
(to avoid unrelated full-text hits), validated by full pixel decode,
deduplicated by SHA-256, paired with a concise UTF-8 caption (<= 128 bytes),
and recorded in a resumable, atomically replaced `manifest.jsonl` with exact
`source`, `license`, and `license_url` fields compatible with
`prepare_dataset.py` and `validate_data.py --require-provenance`.

When `manifest.jsonl` already exists, prior records are strictly validated and
retained automatically across repeated or interrupted runs (never silently
overwritten).
"""
import argparse
import hashlib
import io
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from PIL import Image, UnidentifiedImageError

MET_SEARCH_URL = "https://collectionapi.metmuseum.org/public/collection/v1.1/search"
MET_OBJECT_URL = "https://collectionapi.metmuseum.org/public/collection/v1/objects/{object_id}"
CC0_LICENSE = "CC0-1.0"
CC0_LICENSE_URL = "https://creativecommons.org/publicdomain/zero/1.0/"
DEFAULT_QUERIES = [
    "frog", "bird", "flower", "fruit", "house", "landscape",
    "tree", "boat", "horse", "dog", "cat", "vase",
]
USER_AGENT = "FroggyImageDatasetBuilder/1.1 (https://github.com/afcreeper/FroggyAI)"
MAX_ASPECT_RATIO = 3.0


def clean_text(value):
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text.strip(" ,;:-")


def truncate_utf8_bytes(text, max_bytes=128):
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    return encoded[:max_bytes].decode("utf-8", errors="ignore").rstrip(" ,;:-")


def is_allowed_met_object(obj):
    """Strictly allow only explicit public-domain Met Open Access records with HTTPS URLs."""
    if not isinstance(obj, dict):
        return False
    if obj.get("isPublicDomain") is not True:
        return False
    image_url = clean_text(obj.get("primaryImageSmall"))
    if not image_url.startswith("https://"):
        return False
    if not clean_text(obj.get("objectURL")).startswith("https://"):
        return False
    return True


def matches_query_metadata(obj, query):
    """Require the query word (whole-word match) to appear in title or objectName."""
    q = clean_text(query).lower()
    if not q:
        return True
    haystack = f"{clean_text(obj.get('title'))} {clean_text(obj.get('objectName'))}".lower()
    pattern = r"\b" + re.escape(q) + r"(?:s|es)?\b"
    return re.search(pattern, haystack) is not None


def build_met_caption(obj, fallback_query="", max_bytes=128):
    """Build a concise, informative caption (<= 128 UTF-8 bytes) from Met metadata."""
    title = clean_text(obj.get("title"))
    object_name = clean_text(obj.get("objectName"))
    medium = clean_text(obj.get("medium"))
    parts = []
    if title:
        parts.append(title)
    if object_name and object_name.lower() not in title.lower():
        parts.append(object_name.lower())
    if medium and len(" ".join(parts).encode("utf-8")) < max_bytes - 20:
        parts.append(medium.lower())
    caption = ", ".join(parts) if parts else clean_text(fallback_query)
    return truncate_utf8_bytes(caption, max_bytes=max_bytes)


def write_manifest_atomic(manifest_path, records):
    """Atomically replace manifest.jsonl so partial runs never corrupt it."""
    manifest_tmp = manifest_path.with_name(manifest_path.name + ".tmp")
    content = "\n".join(json.dumps(item) for item in records) + ("\n" if records else "")
    manifest_tmp.write_text(content, encoding="utf-8")
    manifest_tmp.replace(manifest_path)


def load_existing_manifest(out_root, manifest_path):
    """Load and strictly validate an existing manifest.jsonl for safe resume."""
    records = []
    seen_object_ids = set()
    seen_hashes = set()
    if not manifest_path.is_file():
        return records, seen_object_ids, seen_hashes

    for line_number, line in enumerate(manifest_path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            item = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError(
                f"Invalid existing manifest JSON at {manifest_path}:{line_number}"
            ) from error
        if not isinstance(item, dict) or not item.get("image"):
            raise ValueError(
                f"Invalid existing manifest record at {manifest_path}:{line_number}"
            )
        existing_image = out_root / item["image"]
        if not existing_image.is_file():
            raise FileNotFoundError(
                f"Existing manifest image is missing: {existing_image}"
            )
        records.append(item)
        if item.get("object_id") is not None:
            seen_object_ids.add(item["object_id"])
        seen_hashes.add(hashlib.sha256(existing_image.read_bytes()).hexdigest())
    return records, seen_object_ids, seen_hashes


def http_get_bytes(url, timeout=20, retries=2):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    for attempt in range(retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as error:
            if error.code in (429, 403, 502, 503, 504) and attempt < retries:
                time.sleep(2.0 * (2 ** attempt))
                continue
            raise


def fetch_json(url, timeout=20):
    return json.loads(http_get_bytes(url, timeout=timeout).decode("utf-8"))


def fetch_met_dataset(output_dir, queries=None, per_query=20, delay=0.35,
                      min_side=64, max_aspect_ratio=MAX_ASPECT_RATIO,
                      title_filter=True, resume=True):
    queries = list(queries or DEFAULT_QUERIES)
    out_root = Path(output_dir)
    out_root.mkdir(parents=True, exist_ok=True)
    manifest_path = out_root / "manifest.jsonl"

    # Resume safely from an existing manifest instead of silently replacing it.
    records, seen_object_ids, seen_hashes = (
        load_existing_manifest(out_root, manifest_path)
        if resume else ([], set(), set())
    )
    existing_per_query = {}
    for record in records:
        q = record.get("query", "")
        existing_per_query[q] = existing_per_query.get(q, 0) + 1
    skipped = 0

    for query in queries:
        collected = existing_per_query.get(query, 0)
        params = urllib.parse.urlencode({
            "hasImages": "true",
            "isPublicDomain": "true",
            "q": query,
            "limit": max(per_query * 6, 80),
        })
        try:
            search_data = fetch_json(f"{MET_SEARCH_URL}?{params}")
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
            print(f"[warn] search failed for {query!r}: {error}")
            continue
        object_ids = search_data.get("objectIDs") or []
        for object_id in object_ids:
            if collected >= per_query:
                break
            if object_id in seen_object_ids:
                continue
            seen_object_ids.add(object_id)
            if delay > 0:
                time.sleep(delay)
            try:
                obj = fetch_json(MET_OBJECT_URL.format(object_id=object_id))
            except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
                skipped += 1
                continue
            if not is_allowed_met_object(obj):
                skipped += 1
                continue
            if title_filter and not matches_query_metadata(obj, query):
                skipped += 1
                continue
            caption = build_met_caption(obj, fallback_query=query)
            if not caption:
                skipped += 1
                continue
            try:
                raw_bytes = http_get_bytes(obj["primaryImageSmall"])
                with Image.open(io.BytesIO(raw_bytes)) as img:
                    img.verify()
                with Image.open(io.BytesIO(raw_bytes)) as img:
                    img.load()
                    width, height = img.size
                    if min(width, height) < min_side:
                        skipped += 1
                        continue
                    if max(width / height, height / width) > max_aspect_ratio:
                        skipped += 1
                        continue
                    digest = hashlib.sha256(raw_bytes).hexdigest()
                    if digest in seen_hashes:
                        skipped += 1
                        continue
                    seen_hashes.add(digest)
                    ext = ".jpg" if img.format == "JPEG" else ".png"
                    filename = f"met_{object_id}{ext}"
                    image_path = out_root / filename
                    # Write image and caption atomically so an interrupted fetch
                    # cannot leave a partially written file that looks complete.
                    image_tmp = image_path.with_name(image_path.name + ".tmp")
                    caption_path = image_path.with_suffix(".txt")
                    caption_tmp = caption_path.with_name(caption_path.name + ".tmp")
                    image_tmp.write_bytes(raw_bytes)
                    caption_tmp.write_text(caption, encoding="utf-8")
                    image_tmp.replace(image_path)
                    caption_tmp.replace(caption_path)
            except (urllib.error.URLError, TimeoutError, UnidentifiedImageError, OSError, SyntaxError, ValueError):
                skipped += 1
                continue

            records.append({
                "image": filename,
                "caption": caption,
                "license": CC0_LICENSE,
                "license_url": CC0_LICENSE_URL,
                "source": clean_text(obj["objectURL"]),
                "query": query,
                "object_id": object_id,
                "width": width,
                "height": height,
                "sha256": digest,
            })
            collected += 1
        # Checkpoint manifest atomically after each query so rate limits never lose prior progress.
        write_manifest_atomic(manifest_path, records)
        print(f"query={query!r}: collected {collected}/{per_query} CC0 images")

    write_manifest_atomic(manifest_path, records)
    print(f"Total collected: {len(records)} CC0 images (skipped {skipped}). Manifest: {manifest_path}")
    return manifest_path, records, skipped


def main():
    parser = argparse.ArgumentParser(
        description="Fetch CC0-1.0 public-domain images and captions from The Met Open Access API."
    )
    parser.add_argument("--output-dir", default="image_model/data/raw/met_cc0")
    parser.add_argument("--queries", nargs="+", default=DEFAULT_QUERIES)
    parser.add_argument("--per-query", type=int, default=20)
    parser.add_argument("--delay", type=float, default=0.35)
    parser.add_argument("--min-side", type=int, default=64)
    parser.add_argument("--no-title-filter", action="store_true",
                        help="Disable requiring the query word in title/objectName.")
    parser.add_argument("--resume", action="store_true", default=True,
                        help="Resume from existing manifest.jsonl (enabled by default).")
    args = parser.parse_args()

    fetch_met_dataset(
        args.output_dir,
        queries=args.queries,
        per_query=args.per_query,
        delay=args.delay,
        min_side=args.min_side,
        title_filter=not args.no_title_filter,
        resume=args.resume,
    )


if __name__ == "__main__":
    main()
