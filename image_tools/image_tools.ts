import { z } from "npm:zod@4.3.6";

/**
 * Upper bound on any one ImageMagick or potrace run. Generous enough for
 * large renders; it only guards against a pathological input hanging a
 * method (and its model lock) indefinitely.
 */
const COMMAND_TIMEOUT_MS = 600_000;

/** Run a command and return its trimmed output and exit code, never throwing on a non-zero exit. */
async function runRaw(
  cmd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  // Every argument comes from a zod-validated method input and is passed as
  // an argv element (no shell), so nothing is interpolated.
  // swamp-quality-ignore deno-command: spawns ImageMagick/potrace, the binaries this extension exists to wrap
  const proc = new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
  });
  let result: Deno.CommandOutput;
  try {
    result = await proc.output();
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error(
        `${cmd} timed out after ${COMMAND_TIMEOUT_MS / 1000}s and was stopped.`,
      );
    }
    throw err;
  }
  return {
    stdout: new TextDecoder().decode(result.stdout).trim(),
    stderr: new TextDecoder().decode(result.stderr).trim(),
    code: result.code,
  };
}

/** Run a command, throwing with its stderr (or stdout) on a non-zero exit. */
async function run(
  cmd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  const r = await runRaw(cmd, args);
  if (r.code !== 0) {
    throw new Error(`${cmd} failed: ${r.stderr || r.stdout}`);
  }
  return { stdout: r.stdout, stderr: r.stderr };
}

/** The ImageMagick tools this extension calls. */
export type ImTool = "convert" | "identify" | "composite" | "compare";

/**
 * The command line for an ImageMagick tool. Under ImageMagick 7 everything
 * goes through the `magick` entrypoint (`magick <args>` for conversion,
 * `magick identify|composite|compare` for the rest), which avoids the
 * deprecated `convert` shim and its warning and works on builds installed
 * without the legacy commands. Under ImageMagick 6 the standalone
 * `convert`, `identify`, `composite` and `compare` commands are used.
 */
export function imInvocation(
  tool: ImTool,
  args: string[],
  im7: boolean,
): { cmd: string; args: string[] } {
  if (!im7) return { cmd: tool, args };
  return tool === "convert"
    ? { cmd: "magick", args }
    : { cmd: "magick", args: [tool, ...args] };
}

/** `true` when `magick -version` output identifies ImageMagick 7 or later. */
export function isIm7VersionOutput(stdout: string): boolean {
  const m = stdout.match(/ImageMagick (\d+)\./);
  return m !== null && Number(m[1]) >= 7;
}

let im7Probe: Promise<boolean> | undefined;

/**
 * Probe once per process for the ImageMagick 7 `magick` entrypoint and cache
 * the answer. Any failure (no `magick` on PATH, a non-zero exit, an older
 * version) selects the legacy commands.
 */
function detectIm7(): Promise<boolean> {
  im7Probe ??= runRaw("magick", ["-version"])
    .then((r) => r.code === 0 && isIm7VersionOutput(r.stdout))
    .catch(() => false);
  return im7Probe;
}

/** Run an ImageMagick tool through the resolved entrypoint. */
async function im(
  tool: ImTool,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  const inv = imInvocation(tool, args, await detectIm7());
  return await run(inv.cmd, inv.args);
}

/** Run an ImageMagick tool through the resolved entrypoint without throwing on exit code. */
async function imRaw(
  tool: ImTool,
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  const inv = imInvocation(tool, args, await detectIm7());
  return await runRaw(inv.cmd, inv.args);
}

/**
 * Width, height and format of an image's first frame (so multi-frame GIFs
 * and TIFFs report one value) and its size in bytes from the filesystem,
 * since ImageMagick's `%b` is human-formatted (e.g. `20.1MB`).
 */
async function describeImage(
  path: string,
): Promise<
  { width: number; height: number; format: string; fileSize: number }
> {
  const { stdout } = await im("identify", [
    "-format",
    "%w|%h|%m",
    `${path}[0]`,
  ]);
  const [w, h, format] = stdout.split("|");
  const stat = await Deno.stat(path);
  return {
    width: parseInt(w),
    height: parseInt(h),
    format,
    fileSize: stat.size,
  };
}

/**
 * Parse `magick -list format` (or `convert -list format`) into the set of
 * format names this ImageMagick build can write. A line looks like
 * `     WEBP* WEBP      rw+   WebP Image Format`; the second mode
 * character is `w` when writing is supported.
 */
export function parseWritableFormats(listing: string): Set<string> {
  const out = new Set<string>();
  for (const line of listing.split("\n")) {
    const m = line.match(/^\s*([A-Za-z0-9-]+)\*?\s+\S+\s+([r-])([w-])([+-])\s/);
    if (m && m[3] === "w") out.add(m[1].toUpperCase());
  }
  return out;
}

/**
 * Output formats that depend on an optional ImageMagick delegate library,
 * keyed by file extension: the ImageMagick format name and the library.
 */
export const DELEGATE_FORMATS: Record<
  string,
  { format: string; delegate: string }
> = {
  avif: { format: "AVIF", delegate: "libheif (with an AV1 encoder)" },
  heic: { format: "HEIC", delegate: "libheif (with an HEVC encoder)" },
  heif: { format: "HEIC", delegate: "libheif (with an HEVC encoder)" },
  jxl: { format: "JXL", delegate: "libjxl" },
};

/**
 * Refuse a conversion to a delegate-backed format (AVIF, HEIC, JXL) when
 * this ImageMagick build cannot write it, naming the missing delegate.
 * Other extensions are left to ImageMagick, as before.
 */
async function requireWritableFormat(outputPath: string): Promise<void> {
  const ext = outputPath.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  const needed = DELEGATE_FORMATS[ext];
  if (!needed) return;
  const { stdout } = await im("convert", ["-list", "format"]);
  if (!parseWritableFormats(stdout).has(needed.format)) {
    throw new Error(
      `This ImageMagick build cannot write ${needed.format} (.${ext}): the ${needed.delegate} delegate is missing. Install ImageMagick with ${needed.delegate} support, or choose another format.`,
    );
  }
}

/** Metrics accepted by the compare method. */
export const COMPARE_METRICS = [
  "AE",
  "RMSE",
  "PSNR",
  "SSIM",
  "DSSIM",
  "MAE",
] as const;

/**
 * Parse the metric ImageMagick `compare` writes to stderr: `value` or
 * `value (normalized)`. `inf` (PSNR of identical images on some versions)
 * becomes `null` with the raw text kept.
 */
export function parseCompareOutput(
  stderr: string,
): { value: number | null; normalized: number | null; raw: string } {
  const raw = stderr.trim().split("\n").at(-1)?.trim() ?? "";
  const m = raw.match(/^(\S+)(?:\s+\((\S+)\))?/);
  const num = (t?: string) => {
    if (t === undefined) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };
  if (!m || (num(m[1]) === null && !/^inf/i.test(m[1]))) {
    throw new Error(`Could not parse compare output: ${raw || "(empty)"}`);
  }
  return { value: num(m[1]), normalized: num(m[2]), raw };
}

/**
 * Run `compare` for one metric. Exit 0 (similar) and 1 (dissimilar) are both
 * results; 2 or more is an error.
 */
async function compareMetric(
  metric: string,
  referencePath: string,
  candidatePath: string,
  fuzz: number | undefined,
  diffPath: string,
): Promise<{ value: number | null; normalized: number | null; raw: string }> {
  const args = ["-metric", metric];
  if (fuzz !== undefined) args.push("-fuzz", `${fuzz}%`);
  args.push(referencePath, candidatePath, diffPath);
  const r = await imRaw("compare", args);
  if (r.code >= 2) {
    throw new Error(`compare failed: ${r.stderr || r.stdout}`);
  }
  return parseCompareOutput(r.stderr);
}

/** What a method's execute receives from swamp (the parts used here). */
interface MethodContext {
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
}

/**
 * Absolute POSIX or Windows path. Requiring one also keeps ImageMagick from
 * reading a path argument as a pipe (`|cmd`) or a coder prefix (`msl:`),
 * since such a value can never start with `/` or a drive letter.
 */
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/])/;
const ABSOLUTE_PATH_MESSAGE = "must be an absolute file path";

/**
 * Colors ImageMagick accepts that are safe to pass on and to write into SVG:
 * hex (#RGB to #RRGGBBAA), a color name, or an rgb/hsl/srgb functional form.
 */
const COLOR =
  /^(#[0-9A-Fa-f]{3,8}|[A-Za-z][A-Za-z0-9]*|(rgba?|hsla?|srgba?)\([0-9.,%\s]+\))$/;
const COLOR_MESSAGE =
  "must be a hex color (#RRGGBB), a color name, or rgb()/hsl() form";
/** Hex or color name only, for values written into SVG attributes. */
const SVG_COLOR = /^(#[0-9A-Fa-f]{3,8}|[A-Za-z]+)$/;
/** ImageMagick geometry characters only (digits, x, %, !, <, >, ^, @, +, -, .). */
const GEOMETRY = /^[0-9xX%!<>^@+.\-]+$/;
/** A gravity offset such as +10+20 or -5+0. */
const OFFSET = /^[+-]\d+(\.\d+)?[+-]\d+(\.\d+)?$/;

const InfoArgs = z.object({
  path: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path to the image file",
  ),
});

const RecolorArgs = z.object({
  inputPath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path to the source image",
  ),
  outputPath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path for the output image",
  ),
  fromColor: z
    .string()
    .regex(COLOR, COLOR_MESSAGE)
    .describe("Color to replace (hex like #FF8800, or color name)"),
  toColor: z
    .string()
    .regex(COLOR, COLOR_MESSAGE)
    .describe("Replacement color (hex like #0055AA, or color name)"),
  fuzz: z
    .number()
    .min(0)
    .max(100)
    .default(25)
    .describe("Color match tolerance as percentage (0-100)"),
});

const ResizeArgs = z.object({
  inputPath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path to the source image",
  ),
  outputPath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path for the output image",
  ),
  geometry: z
    .string()
    .regex(GEOMETRY, "must be an ImageMagick geometry such as 4000x or 50%")
    .describe(
      "ImageMagick geometry: '4000x' (width), 'x2000' (height), '50%' (scale), '1920x1080!' (exact)",
    ),
});

const ConvertArgs = z.object({
  inputPath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path to the source image",
  ),
  outputPath: z
    .string()
    .regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE)
    .describe(
      "Absolute path for the output image (format inferred from extension; .avif, .heic/.heif and .jxl are checked for a delegate first)",
    ),
  quality: z
    .number()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "Quality for lossy formats including AVIF, HEIC and JXL (1-100; ImageMagick's per-format default when unset)",
    ),
});

const TraceArgs = z.object({
  inputPath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path to the source image",
  ),
  outputPath: z
    .string()
    .regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE)
    .describe("Absolute path for the SVG output"),
  color: z
    .string()
    .regex(SVG_COLOR, "must be a hex color (#RRGGBB) or a color name")
    .optional()
    .describe(
      "Fill color for the traced paths (hex like #0055AA). Default is black.",
    ),
  threshold: z
    .number()
    .min(0)
    .max(100)
    .default(50)
    .describe(
      "Black/white threshold percentage (0-100). Lower captures more detail.",
    ),
  turdsize: z
    .number()
    .int()
    .min(0)
    .default(2)
    .describe(
      "Suppress speckles up to this size (pixels). Higher removes more noise.",
    ),
  alphamax: z
    .number()
    .min(0)
    .max(1.34)
    .default(1.0)
    .describe(
      "Corner smoothness (0-1.34). Lower = sharper corners.",
    ),
});

const RenderArgs = z.object({
  inputPath: z
    .string()
    .regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE)
    .describe("Absolute path to the SVG or EPS file"),
  outputPath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path for the PNG output",
  ),
  density: z
    .number()
    .positive()
    .default(300)
    .describe("Render DPI (higher = larger output)"),
  width: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Target width in pixels (overrides density-based sizing)"),
  background: z
    .string()
    .regex(COLOR, COLOR_MESSAGE)
    .default("none")
    .describe(
      "Background color (hex, color name, or 'none' for transparent)",
    ),
});

const CompositeArgs = z.object({
  basePath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path to the base image",
  ),
  overlayPath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path to the overlay image",
  ),
  outputPath: z.string().regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE).describe(
    "Absolute path for the output image",
  ),
  gravity: z
    .enum([
      "NorthWest",
      "North",
      "NorthEast",
      "West",
      "Center",
      "East",
      "SouthWest",
      "South",
      "SouthEast",
    ])
    .default("Center")
    .describe("Placement anchor point"),
  offset: z
    .string()
    .regex(OFFSET, "must be an offset such as +10+20")
    .default("+0+0")
    .describe("Offset from gravity point (e.g., +10+20)"),
});

const CompareArgs = z.object({
  referencePath: z
    .string()
    .regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE)
    .describe("Absolute path to the reference (baseline) image"),
  candidatePath: z
    .string()
    .regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE)
    .describe("Absolute path to the candidate image to check"),
  metric: z
    .enum(COMPARE_METRICS)
    .default("RMSE")
    .describe(
      "Reported metric: AE (differing pixel count), RMSE, PSNR, SSIM, DSSIM or MAE. SSIM semantics vary by ImageMagick version, so gate on `identical` or `differingPixels` rather than on its raw value.",
    ),
  fuzz: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe(
      "Color distance (percent) under which pixels count as equal, for both the metric and the identical check",
    ),
  diffOutputPath: z
    .string()
    .regex(ABSOLUTE_PATH, ABSOLUTE_PATH_MESSAGE)
    .optional()
    .describe(
      "Absolute path to write a highlighted difference image (omit for no file)",
    ),
  outputName: z
    .string()
    .default("comparison")
    .describe("Name for the output data artifact"),
});

/**
 * `@dougschaefer/image-tools` model — local image manipulation via
 * ImageMagick and potrace. ImageMagick is called through the IM7 `magick`
 * entrypoint when present and through the legacy `convert`, `identify`,
 * `composite` and `compare` commands otherwise (probed once and cached).
 * Info inspects an image's format, dimensions, color space and size.
 * Recolor, resize and convert wrap the most common ImageMagick operations;
 * convert also writes AVIF, HEIC and JXL when the build has the delegate.
 * Trace runs potrace over a thresholded bitmap to produce a vector SVG;
 * Render rasterizes SVG or EPS through ImageMagick. Composite overlays one
 * image on another at an anchor and offset. Compare measures the visual
 * difference between two images for regression gates. Every method needs
 * ImageMagick on PATH; only trace needs potrace.
 */
export const model = {
  type: "@dougschaefer/image-tools",
  version: "2026.12.14.2",
  globalArguments: z.object({}),
  resources: {
    image: {
      description: "Processed image artifact",
      schema: z.object({
        operation: z.string(),
        inputPath: z.string(),
        outputPath: z.string(),
        format: z.string(),
        width: z.number().optional(),
        height: z.number().optional(),
        fileSize: z.number(),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    imageInfo: {
      description: "Metadata of an image's first frame",
      schema: z.object({
        path: z.string(),
        width: z.number(),
        height: z.number(),
        format: z.string(),
        colorspace: z.string(),
        fileSize: z.number(),
        fileSizeLabel: z.string(),
        bitDepth: z.number(),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    comparison: {
      description:
        "Visual difference between a reference and a candidate image",
      schema: z.object({
        referencePath: z.string(),
        candidatePath: z.string(),
        metric: z.enum(COMPARE_METRICS),
        value: z.number().nullable(),
        normalized: z.number().nullable(),
        raw: z.string(),
        fuzz: z.number().optional(),
        differingPixels: z.number().nullable(),
        identical: z.boolean(),
        dimensionsMatch: z.boolean(),
        referenceWidth: z.number(),
        referenceHeight: z.number(),
        candidateWidth: z.number(),
        candidateHeight: z.number(),
        diffOutputPath: z.string().optional(),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  // globalArguments are empty in every version, so upgrades are no-ops;
  // the chain keeps instances created on 2026.06.29.1 loadable.
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "magick entrypoint with legacy fallback, compare method, AVIF/HEIC/JXL convert; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  methods: {
    info: {
      description:
        "Get image metadata: dimensions, format, color space, and file size.",
      arguments: InfoArgs,
      execute: async (
        args: z.infer<typeof InfoArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Inspecting {path}", { path: args.path });
        const { stdout } = await im("identify", [
          "-format",
          "%w|%h|%m|%r|%b|%z",
          `${args.path}[0]`,
        ]);
        const [width, height, format, colorspace, size, depth] = stdout.split(
          "|",
        );

        context.logger.info(
          "{path}: {width}x{height} {format} {colorspace} {size}",
          {
            path: args.path,
            width,
            height,
            format,
            colorspace,
            size,
          },
        );

        const stat = await Deno.stat(args.path);
        const handle = await context.writeResource("imageInfo", "info", {
          path: args.path,
          width: parseInt(width),
          height: parseInt(height),
          format,
          colorspace: colorspace.trim(),
          fileSize: stat.size,
          fileSizeLabel: size,
          bitDepth: parseInt(depth),
        });
        return { dataHandles: [handle] };
      },
    },

    recolor: {
      description:
        "Replace one color with another in an image. Uses fuzz tolerance for anti-aliased edges.",
      arguments: RecolorArgs,
      execute: async (
        args: z.infer<typeof RecolorArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Recoloring {path}: {from} to {to}", {
          path: args.inputPath,
          from: args.fromColor,
          to: args.toColor,
        });
        await im("convert", [
          args.inputPath,
          "-fuzz",
          `${args.fuzz}%`,
          "-fill",
          args.toColor,
          "-opaque",
          args.fromColor,
          args.outputPath,
        ]);

        const out = await describeImage(args.outputPath);
        const [w, h, fmt] = [out.width, out.height, out.format];

        context.logger.info(
          "Recolored {from} → {to} (fuzz {fuzz}%): {path}",
          {
            from: args.fromColor,
            to: args.toColor,
            fuzz: args.fuzz,
            path: args.outputPath,
          },
        );

        const handle = await context.writeResource("image", "recolored", {
          operation: "recolor",
          inputPath: args.inputPath,
          outputPath: args.outputPath,
          format: fmt,
          width: w,
          height: h,
          fileSize: out.fileSize,
        });
        return { dataHandles: [handle] };
      },
    },

    resize: {
      description:
        "Resize an image by dimensions or percentage. Preserves aspect ratio by default.",
      arguments: ResizeArgs,
      execute: async (
        args: z.infer<typeof ResizeArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Resizing {path} to {geometry}", {
          path: args.inputPath,
          geometry: args.geometry,
        });
        await im("convert", [
          args.inputPath,
          "-resize",
          args.geometry,
          args.outputPath,
        ]);

        const out = await describeImage(args.outputPath);
        const [w, h, fmt] = [out.width, out.height, out.format];

        context.logger.info("Resized to {w}x{h}: {path}", {
          w,
          h,
          path: args.outputPath,
        });

        const handle = await context.writeResource("image", "resized", {
          operation: "resize",
          inputPath: args.inputPath,
          outputPath: args.outputPath,
          format: fmt,
          width: w,
          height: h,
          fileSize: out.fileSize,
        });
        return { dataHandles: [handle] };
      },
    },

    convert: {
      description:
        "Convert an image between formats (PNG, JPEG, WebP, TIFF, BMP, GIF, and AVIF, HEIC or JXL when ImageMagick has the delegate). Quality is configurable for lossy formats.",
      arguments: ConvertArgs,
      execute: async (
        args: z.infer<typeof ConvertArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Converting {path} to {output}", {
          path: args.inputPath,
          output: args.outputPath,
        });
        await requireWritableFormat(args.outputPath);
        const cmdArgs = [args.inputPath];
        if (args.quality !== undefined) {
          cmdArgs.push("-quality", String(args.quality));
        }
        cmdArgs.push(args.outputPath);
        await im("convert", cmdArgs);

        const out = await describeImage(args.outputPath);
        const [w, h, fmt] = [out.width, out.height, out.format];

        context.logger.info("Converted to {format}: {path}", {
          format: fmt,
          path: args.outputPath,
        });

        const handle = await context.writeResource("image", "converted", {
          operation: "convert",
          inputPath: args.inputPath,
          outputPath: args.outputPath,
          format: fmt,
          width: w,
          height: h,
          fileSize: out.fileSize,
        });
        return { dataHandles: [handle] };
      },
    },

    trace: {
      description:
        "Trace a bitmap image to SVG vector using potrace. Best for logos, icons, and flat-color artwork. Optionally recolor the output.",
      arguments: TraceArgs,
      execute: async (
        args: z.infer<typeof TraceArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Tracing {path} to SVG", { path: args.inputPath });
        // Convert to PBM bitmap for potrace — use a system temp file so this
        // works even when the input directory isn't writable.
        const pbmPath = await Deno.makeTempFile({ suffix: ".pbm" });
        try {
          await im("convert", [
            args.inputPath,
            "-threshold",
            `${args.threshold}%`,
            pbmPath,
          ]);

          await run("potrace", [
            pbmPath,
            "-s",
            "-o",
            args.outputPath,
            "--turdsize",
            String(args.turdsize),
            "--alphamax",
            String(args.alphamax),
          ]);
        } finally {
          // Clean up temp PBM regardless of success or failure
          try {
            await Deno.remove(pbmPath);
          } catch {
            // ignore — file may not exist if convert itself failed
          }
        }

        // Recolor if requested
        if (args.color) {
          let svg = await Deno.readTextFile(args.outputPath);
          svg = svg.replace(
            /fill="#000000" stroke="none"/g,
            `fill="${args.color}" stroke="none"`,
          );
          // Handle potrace's default fill on <g> element
          svg = svg.replace(
            /(<g[^>]*transform="[^"]*")\s*(fill="#000000")?\s*(stroke="none")/g,
            `$1 fill="${args.color}" stroke="none"`,
          );
          await Deno.writeTextFile(args.outputPath, svg);
        }

        const stat = await Deno.stat(args.outputPath);

        context.logger.info("Traced to SVG: {path} ({size} bytes)", {
          path: args.outputPath,
          size: stat.size,
        });

        const handle = await context.writeResource("image", "traced", {
          operation: "trace",
          inputPath: args.inputPath,
          outputPath: args.outputPath,
          format: "SVG",
          fileSize: stat.size,
        });
        return { dataHandles: [handle] };
      },
    },

    render: {
      description:
        "Rasterize an SVG or EPS to a high-resolution PNG. Control output size via DPI or target width.",
      arguments: RenderArgs,
      execute: async (
        args: z.infer<typeof RenderArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Rendering {path} at {density} DPI", {
          path: args.inputPath,
          density: args.density,
        });
        const cmdArgs = [
          "-density",
          String(args.density),
          args.inputPath,
          "-background",
          args.background,
          "-flatten",
        ];
        if (args.width) {
          cmdArgs.push("-resize", `${args.width}x`);
        }
        cmdArgs.push(args.outputPath);
        await im("convert", cmdArgs);

        const out = await describeImage(args.outputPath);
        const [w, h, fmt] = [out.width, out.height, out.format];

        context.logger.info("Rendered {w}x{h}: {path}", {
          w,
          h,
          path: args.outputPath,
        });

        const handle = await context.writeResource("image", "rendered", {
          operation: "render",
          inputPath: args.inputPath,
          outputPath: args.outputPath,
          format: fmt,
          width: w,
          height: h,
          fileSize: out.fileSize,
        });
        return { dataHandles: [handle] };
      },
    },

    composite: {
      description:
        "Overlay one image on top of another at a specified position. Useful for watermarks, logos on backgrounds, etc.",
      arguments: CompositeArgs,
      execute: async (
        args: z.infer<typeof CompositeArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Compositing {overlay} onto {base}", {
          overlay: args.overlayPath,
          base: args.basePath,
        });
        await im("composite", [
          "-gravity",
          args.gravity,
          "-geometry",
          args.offset,
          args.overlayPath,
          args.basePath,
          args.outputPath,
        ]);

        const out = await describeImage(args.outputPath);
        const [w, h, fmt] = [out.width, out.height, out.format];

        context.logger.info("Composited {overlay} onto {base}: {path}", {
          overlay: args.overlayPath,
          base: args.basePath,
          path: args.outputPath,
        });

        const handle = await context.writeResource("image", "composited", {
          operation: "composite",
          inputPath: args.basePath,
          outputPath: args.outputPath,
          format: fmt,
          width: w,
          height: h,
          fileSize: out.fileSize,
        });
        return { dataHandles: [handle] };
      },
    },

    compare: {
      description:
        "Measure the visual difference between a reference and a candidate image (ImageMagick compare). Read-only unless diffOutputPath is set. Writes metric value, differing-pixel count and an identical flag for workflow gates.",
      arguments: CompareArgs,
      execute: async (
        args: z.infer<typeof CompareArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Comparing {candidate} against {reference}", {
          reference: args.referencePath,
          candidate: args.candidatePath,
        });
        const ref = await describeImage(args.referencePath);
        const cand = await describeImage(args.candidatePath);
        const dimensionsMatch = ref.width === cand.width &&
          ref.height === cand.height;

        let result: {
          value: number | null;
          normalized: number | null;
          raw: string;
        } = {
          value: null,
          normalized: null,
          raw: "dimensions differ; not compared",
        };
        let differingPixels: number | null = null;
        if (dimensionsMatch) {
          // ImageMagick runs a sub-image search on unequal sizes, which can
          // report a match for a crop, so only equal-sized images are compared.
          result = await compareMetric(
            args.metric,
            args.referencePath,
            args.candidatePath,
            args.fuzz,
            args.diffOutputPath ?? "null:",
          );
          // The identical flag always comes from an AE count: exit codes and
          // the meaning of PSNR/SSIM values differ across versions.
          const ae = args.metric === "AE" ? result : await compareMetric(
            "AE",
            args.referencePath,
            args.candidatePath,
            args.fuzz,
            "null:",
          );
          differingPixels = ae.value;
        }
        const identical = dimensionsMatch && differingPixels === 0;

        context.logger.info(
          "{metric} {raw}: {verdict} ({ref} vs {cand})",
          {
            metric: args.metric,
            raw: result.raw,
            verdict: identical ? "identical" : "different",
            ref: `${ref.width}x${ref.height}`,
            cand: `${cand.width}x${cand.height}`,
          },
        );

        const handle = await context.writeResource(
          "comparison",
          args.outputName,
          {
            referencePath: args.referencePath,
            candidatePath: args.candidatePath,
            metric: args.metric,
            value: result.value,
            normalized: result.normalized,
            raw: result.raw,
            fuzz: args.fuzz,
            differingPixels,
            identical,
            dimensionsMatch,
            referenceWidth: ref.width,
            referenceHeight: ref.height,
            candidateWidth: cand.width,
            candidateHeight: cand.height,
            diffOutputPath: dimensionsMatch ? args.diffOutputPath : undefined,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },

  checks: {
    "imagemagick-available": {
      description:
        "Verify ImageMagick is on PATH (the IM7 magick entrypoint, or the legacy convert, identify, composite and compare commands) before running image operations.",
      labels: ["live"],
      appliesTo: [
        "info",
        "trace",
        "render",
        "convert",
        "resize",
        "recolor",
        "composite",
        "compare",
      ],
      execute: async (_context: unknown) => {
        if (await detectIm7()) return { pass: true };
        const errors: string[] = [];
        for (const bin of ["convert", "identify", "composite", "compare"]) {
          try {
            const r = await runRaw(bin, ["-version"]);
            if (r.code !== 0) errors.push(`${bin} exited non-zero`);
          } catch {
            errors.push(
              `${bin} not found on PATH (and no ImageMagick 7 magick)`,
            );
          }
        }
        return errors.length > 0 ? { pass: false, errors } : { pass: true };
      },
    },
    "potrace-available": {
      description: "Verify potrace is on PATH before tracing.",
      labels: ["live"],
      appliesTo: ["trace"],
      execute: async (_context: unknown) => {
        try {
          const r = await runRaw("potrace", ["--version"]);
          return r.code === 0
            ? { pass: true }
            : { pass: false, errors: ["potrace exited non-zero"] };
        } catch {
          return { pass: false, errors: ["potrace not found on PATH"] };
        }
      },
    },
  },
};
