# Image Tools Extension for Swamp

A swamp extension for deterministic image manipulation using ImageMagick and
potrace. It handles color replacement, resizing, format conversion,
bitmap-to-vector tracing, SVG rasterization, image compositing, and
visual-difference checks, all through swamp model methods that produce tracked
data artifacts.

This extension is designed for operations where the output needs to be
predictable and pixel-accurate. AI-based image generation (which is inherently
non-deterministic) is handled by the separate `@dougschaefer/openai-image`
extension. The two compose well together: generate with OpenAI, then recolor,
resize, trace, or composite with this extension.

## Prerequisites

ImageMagick must be installed locally, and potrace too if you want the `trace`
method. I call both as local commands.

**Debian/Ubuntu:**

```bash
sudo apt-get install -y imagemagick potrace
```

**macOS:**

```bash
brew install imagemagick potrace
```

ImageMagick 6.x and 7.x are both supported. On first use I probe for the
ImageMagick 7 `magick` entrypoint and, when it is there, run everything through
it (`magick`, `magick identify`, `magick composite`, `magick compare`). That
avoids the deprecation warning the legacy `convert` command prints under IM7 and
works on IM7 builds installed without the legacy commands. When `magick` is
missing I fall back to the standalone `convert`, `identify`, `composite`, and
`compare` commands that ImageMagick 6 provides. On Windows that fallback is
fragile: `convert.exe` is also a built-in Windows system utility (it converts
FAT volumes to NTFS), so if IM6 is not ahead of `C:\Windows\System32` on `PATH`
the legacy path can reach the wrong program. Install ImageMagick 7 on Windows so
the `magick` entrypoint is used. Potrace is only required for the `trace`
method, and its own preflight check only runs for that method, so it can be
omitted if you do not need bitmap-to-vector conversion.

AVIF, HEIC, and JPEG XL output depends on optional ImageMagick delegates:
libheif (with an AV1 or HEVC encoder) for AVIF and HEIC, and libjxl for JXL.
Check what your build can write with `magick -list format` (or
`convert -list format` on IM6); a format with `w` in its mode column is
writable.

## Installation

The extension installs from the swamp registry, and a single model instance is all
it needs, since every method works against paths you pass in at run time.

```bash
swamp extension pull @dougschaefer/image-tools
```

Create a model instance:

```bash
swamp model create @dougschaefer/image-tools img
```

No vault or credentials are needed. Everything runs locally against files on
disk. Every path argument must be absolute (`/...`, or a drive letter on
Windows); I refuse relative paths, which also keeps ImageMagick from treating an
argument as a pipe or a coder prefix. Colors must be hex (`#RRGGBB`), a color
name, or an `rgb()`/`hsl()` form (`trace` accepts hex or a name only, since it
writes the color into the SVG), geometry must use ImageMagick geometry
characters, and offsets look like `+10+20`. Each ImageMagick or potrace run is
stopped after ten minutes.

## Usage

Each method below takes its arguments through `--input` as JSON and writes its
result as a tracked data artifact, so a workflow can chain them (generate, then
recolor, then resize, then compare against a baseline) and reference each step's
output with CEL.

### Get Image Info

The `info` method reads an image without changing it, which makes it the natural
first step when a later step needs to know the source dimensions or format.

```bash
swamp model method run img info --input '{"path": "/path/to/image.png"}'
```

Records dimensions, format, color space, and bit depth of the first frame, plus
the file size in bytes (and ImageMagick's human-readable size label), as an
`imageInfo` data artifact named `info`.

### Recolor

Replace one color with another across an entire image. The fuzz tolerance
controls how aggressively nearby shades are matched, which is useful for
anti-aliased edges and slight color variations.

```bash
swamp model method run img recolor --input '{
  "inputPath": "/path/to/logo-orange.png",
  "outputPath": "/path/to/logo-blue.png",
  "fromColor": "#FF8800",
  "toColor": "#0055AA",
  "fuzz": 25
}'
```

### Resize

Scale by target width, target height, percentage, or exact dimensions. Aspect
ratio is preserved unless you append `!` to the geometry string.

```bash
swamp model method run img resize --input '{
  "inputPath": "/path/to/source.png",
  "outputPath": "/path/to/output.png",
  "geometry": "4000x"
}'
```

Geometry follows ImageMagick conventions: `4000x` for width-constrained, `x2000`
for height-constrained, `50%` for half size, `1920x1080!` for exact dimensions
ignoring aspect ratio.

### Convert Format

Convert between PNG, JPEG, WebP, TIFF, BMP, and GIF, and to AVIF, HEIC, or JPEG
XL (`.avif`, `.heic` or `.heif`, `.jxl`) when your ImageMagick build has the
delegate. The output format is inferred from the file extension. Before writing
one of those three I read the build's format list, and if it cannot write the
format I stop with an error naming the missing delegate instead of producing a
confusing ImageMagick failure. Quality (1-100) applies to the lossy formats,
including the three newer ones.

```bash
swamp model method run img convert --input '{
  "inputPath": "/path/to/image.png",
  "outputPath": "/path/to/image.webp",
  "quality": 85
}'
```

### Trace to SVG

Convert a bitmap image to a vector SVG using potrace. This works best on logos,
icons, and flat-color artwork where the shapes have clean edges. The output
scales to any resolution without artifacts.

```bash
swamp model method run img trace --input '{
  "inputPath": "/path/to/logo.png",
  "outputPath": "/path/to/logo.svg",
  "color": "#0055AA",
  "threshold": 50
}'
```

The `threshold` parameter controls the black/white cutoff during bitmap
conversion (lower values capture more detail). The `turdsize` parameter
suppresses speckles below a given pixel count, and `alphamax` controls corner
smoothness where lower values produce sharper corners.

### Render SVG to PNG

Rasterize an SVG or EPS file to a high-resolution PNG. Control the output size
through DPI (`density`, positive), target width (`width`, a positive integer in
pixels), or both.

```bash
swamp model method run img render --input '{
  "inputPath": "/path/to/logo.svg",
  "outputPath": "/path/to/logo-4k.png",
  "density": 600,
  "width": 4000,
  "background": "#FFFFFF"
}'
```

`render` is not safe on untrusted input. ImageMagick hands EPS (and PS/PDF) to
Ghostscript and may hand SVG to an external delegate such as librsvg or
Inkscape, and those interpreters have a long history of exploitable bugs; a
crafted EPS is a well-known code-execution vector. Only render files you or a
trusted source produced. If you must process files from elsewhere, restrict the
coders and delegates in ImageMagick's `policy.xml` (for example deny the `PS`,
`EPS`, `PDF` and `XPS` coders, as many distributions now do by default; see
[ImageMagick's security policy guide](https://imagemagick.org/script/security-policy.php))
and run swamp under an unprivileged account.

### Composite

Overlay one image on top of another at a specified anchor point. Useful for
placing logos on backgrounds, adding watermarks, or building multi-layer
compositions.

```bash
swamp model method run img composite --input '{
  "basePath": "/path/to/background.png",
  "overlayPath": "/path/to/logo.png",
  "outputPath": "/path/to/final.png",
  "gravity": "SouthEast",
  "offset": "+20+20"
}'
```

### Compare

Measure how different a candidate image is from a reference, for example a
freshly rendered slide against an approved baseline. The result records the
chosen metric's value (and ImageMagick's normalized value), the number of
differing pixels, and an `identical` flag that a workflow can gate on.

```bash
swamp model method run img compare --input '{
  "referencePath": "/path/to/baseline.png",
  "candidatePath": "/path/to/render.png",
  "metric": "RMSE",
  "fuzz": 2,
  "diffOutputPath": "/path/to/diff.png"
}'
```

The `metric` is one of `AE` (differing pixel count), `RMSE` (the default),
`PSNR`, `SSIM`, `DSSIM`, or `MAE`. `fuzz` is a color-distance percentage under
which pixels count as equal, which absorbs anti-aliasing and encoder noise.
`diffOutputPath` is optional and writes an image with the differences
highlighted.

I always decide `identical` from an AE pixel count, whatever metric you ask for,
because ImageMagick's exit codes and the direction of its PSNR and SSIM values
differ between versions. Gate on `identical` or `differingPixels` rather than on
a raw SSIM or PSNR number. Images with different dimensions are reported as not
identical without running `compare`, since ImageMagick would otherwise search
for one inside the other and can report a crop as a match.

## Methods

The table below is the quick reference for all eight methods, and the Usage
section above covers the arguments each one takes.

| Method      | Description                                                                            |
| ----------- | -------------------------------------------------------------------------------------- |
| `info`      | Image metadata: dimensions, format, color space, file size                             |
| `recolor`   | Replace one color with another (fuzz-tolerant)                                         |
| `resize`    | Scale by dimensions or percentage                                                      |
| `convert`   | Format conversion (PNG, JPEG, WebP, TIFF, BMP, GIF; AVIF, HEIC, JXL with the delegate) |
| `trace`     | Bitmap to SVG vector trace via potrace                                                 |
| `render`    | SVG/EPS to high-resolution PNG rasterization                                           |
| `composite` | Overlay one image on another with positioning                                          |
| `compare`   | Visual difference between two images, with an `identical` flag for gates               |

Methods that write an image record its width, height, and format from the first
frame, and its size in bytes from the file on disk.

## Quality and Testing

This extension has been tested against ImageMagick 6.9 and potrace 1.16 on
Ubuntu (WSL2) in a production integration lab, and against ImageMagick 7.1.2 on
macOS through both the `magick` entrypoint and the legacy commands. Unit tests
cover the entrypoint resolver, the format-list and compare-output parsers, the
argument validation, and every method and check against a faked ImageMagick and
potrace, so they need no binaries installed.

## License

MIT. See [LICENSE](LICENSE.txt) for details.
