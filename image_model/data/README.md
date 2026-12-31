# FroggyImage training data

Put training images in this folder. Supported formats: PNG, JPG, JPEG and WebP.
For each image, optionally add a text file with the same filename and a .txt
extension containing its caption.

Example:

    data/
      green_frog.png
      green_frog.txt
      mountain_sunset.jpg
      mountain_sunset.txt

Use images you created, licensed images, or images whose terms explicitly allow
this use. Keep source and license records. Do not include private photographs
or personal information without permission.

The starter trainer resizes images to 64x64. A tiny dataset is only useful for
testing that the training loop runs; it will not produce a capable general
image generator.


## Record dataset provenance

Before a real training run, keep a source and license record for every image.
Copy the following structure to `dataset-manifest.json` in this directory and
replace every example value with the actual details for each image:

```json
{
  "images": [
    {
      "path": "green_frog.png",
      "source": "Name of the creator or source dataset",
      "license": "Exact license identifier or terms",
      "license_url": "https://example.org/the-actual-license"
    }
  ]
}
```

Do not copy the example license or URL as a substitute for checking the real
terms. A source URL alone does not prove that an image is licensed for model
training. Keep any required attribution and usage restrictions alongside your
dataset records. The validator checks that every image has one matching record
and that source, license, and license URL fields are present.

Validate with provenance enforcement:

```bash
python image_model/validate_data.py --data image_model/data --require-provenance
```

The manifest is metadata, not a license grant. You are responsible for checking
the actual terms and maintaining any required attribution.

## Fetch a real CC0-1.0 dataset (Met Open Access API v1.1)

To build a real, license-verified public-domain dataset with zero API key:

```bash
python image_model/fetch_cc0_dataset.py \
  --output-dir image_model/data/raw/met_cc0 \
  --queries frog bird flower fruit house landscape \
  --per-query 20

python image_model/prepare_dataset.py \
  --manifest image_model/data/raw/met_cc0/manifest.jsonl \
  --output-dir image_model/prepared/met_cc0 \
  --output-size 64 \
  --validation-split 0.15 \
  --require-license

python image_model/validate_data.py \
  --data image_model/prepared/met_cc0 \
  --require-provenance
```

`fetch_cc0_dataset.py` checks `isPublicDomain is True` on every object record,
requires the search query term to appear in `title` or `objectName` by default
(disable with `--no-title-filter`) to skip off-topic search hits, uses polite
rate-limit backoff (`--delay 0.35`), builds concise UTF-8 captions (`<= 128`
bytes), decodes full image payloads, deduplicates by SHA-256, and writes
`manifest.jsonl` with `CC0-1.0` provenance. Downloaded raw and prepared
directories (`image_model/data/raw/` and `image_model/prepared/`) are gitignored
so large image sets are not committed to Git. Note that Met Open Access contains
artworks, objects, and plates rather than modern consumer photography; combine
with additional verified CC0 sources and scale up `--per-query` before serious
full-model training.

