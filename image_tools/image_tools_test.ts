import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import {
  DELEGATE_FORMATS,
  imInvocation,
  isIm7VersionOutput,
  model,
  parseCompareOutput,
  parseWritableFormats,
} from "./image_tools.ts";

// deno-lint-ignore no-explicit-any
const methods = model.methods as Record<string, any>;

Deno.test("model version and upgrade chain", () => {
  assertEquals(model.version, "2026.12.14.2");
  assertEquals(model.upgrades.at(-1)?.toVersion, model.version);
  assertEquals(model.upgrades[0].upgradeAttributes({}), {});
});

Deno.test("imInvocation routes through magick under IM7 and the legacy tools otherwise", () => {
  assertEquals(imInvocation("convert", ["a.png", "b.webp"], true), {
    cmd: "magick",
    args: ["a.png", "b.webp"],
  });
  for (const tool of ["identify", "composite", "compare"] as const) {
    assertEquals(imInvocation(tool, ["x"], true), {
      cmd: "magick",
      args: [tool, "x"],
    });
    assertEquals(imInvocation(tool, ["x"], false), { cmd: tool, args: ["x"] });
  }
  assertEquals(imInvocation("convert", ["x"], false), {
    cmd: "convert",
    args: ["x"],
  });
});

Deno.test("isIm7VersionOutput reads the major version", () => {
  assert(
    isIm7VersionOutput(
      "Version: ImageMagick 7.1.2-25 Q16-HDRI aarch64 https://imagemagick.org",
    ),
  );
  assert(!isIm7VersionOutput("Version: ImageMagick 6.9.11-60 Q16 x86_64"));
  assert(!isIm7VersionOutput(""));
});

Deno.test("parseWritableFormats keeps only writable formats", () => {
  const listing = [
    "   Format  Module    Mode  Description",
    "-------------------------------------------------------------------------------",
    "      3FR  DNG       r--   Hasselblad CFV/H3D39II Raw Format",
    "     AVIF  HEIC      rw+   AV1 Image File Format (1.19.8)",
    "     HEIC  HEIC      rw+   High Efficiency Image Format (1.19.8)",
    "      JXL  JXL       rw-   JPEG XL (ISO/IEC 18181) (libjxl 0.11.1)",
    "     WEBP* WEBP      rw+   WebP Image Format (libwebp 1.6.0 [0210])",
    "             Compression options: None, Fax/Group3, WEBP",
  ].join("\n");
  const w = parseWritableFormats(listing);
  assert(w.has("AVIF") && w.has("HEIC") && w.has("JXL") && w.has("WEBP"));
  assert(!w.has("3FR"));
  assert(!w.has("FORMAT"));
  assertEquals(DELEGATE_FORMATS.heif.format, "HEIC");
});

Deno.test("parseCompareOutput handles normalized, bare and inf values", () => {
  assertEquals(parseCompareOutput("53509.1 (0.816497)"), {
    value: 53509.1,
    normalized: 0.816497,
    raw: "53509.1 (0.816497)",
  });
  assertEquals(parseCompareOutput("1200").value, 1200);
  assertEquals(parseCompareOutput("1200").normalized, null);
  assertEquals(
    parseCompareOutput("SSIM 6.5e-05 (1.6e-06)\n4.2 (6.5e-05)").value,
    4.2,
  );
  assertEquals(parseCompareOutput("inf").value, null);
  assertThrows(() => parseCompareOutput(""), Error, "parse");
  assertThrows(
    () => parseCompareOutput("compare: unable to open image"),
    Error,
    "parse",
  );
});

Deno.test("compare and convert argument schemas are bounded", () => {
  assertThrows(() =>
    methods.compare.arguments.parse({
      referencePath: "/a",
      candidatePath: "/b",
      metric: "NCC",
    })
  );
  assertThrows(() =>
    methods.compare.arguments.parse({
      referencePath: "/a",
      candidatePath: "/b",
      fuzz: 101,
    })
  );
  assertEquals(
    methods.compare.arguments.parse({
      referencePath: "/a",
      candidatePath: "/b",
    })
      .metric,
    "RMSE",
  );
  assertThrows(() =>
    methods.convert.arguments.parse({
      inputPath: "/a",
      outputPath: "/b.jpg",
      quality: 0,
    })
  );
});

Deno.test("recolor, trace and render numeric arguments enforce their documented bounds", () => {
  const recolor = {
    inputPath: "/a.png",
    outputPath: "/b.png",
    fromColor: "#FFFFFF",
    toColor: "#000000",
  };
  for (const fuzz of [-1, 101]) {
    assertThrows(() => methods.recolor.arguments.parse({ ...recolor, fuzz }));
  }
  assertEquals(
    methods.recolor.arguments.parse({ ...recolor, fuzz: 100 }).fuzz,
    100,
  );

  const trace = { inputPath: "/a.png", outputPath: "/b.svg" };
  for (
    const bad of [
      { threshold: -1 },
      { threshold: 100.5 },
      { turdsize: -1 },
      { turdsize: 1.5 },
      { alphamax: -0.1 },
      { alphamax: 1.35 },
    ]
  ) {
    assertThrows(() => methods.trace.arguments.parse({ ...trace, ...bad }));
  }
  const t = methods.trace.arguments.parse({
    ...trace,
    threshold: 0,
    turdsize: 0,
    alphamax: 1.34,
  });
  assertEquals([t.threshold, t.turdsize, t.alphamax], [0, 0, 1.34]);

  const render = { inputPath: "/a.svg", outputPath: "/b.png" };
  for (
    const bad of [
      { density: 0 },
      { density: -72 },
      { width: -5 },
      { width: 0 },
      { width: 10.5 },
    ]
  ) {
    assertThrows(() => methods.render.arguments.parse({ ...render, ...bad }));
  }
  assertEquals(
    methods.render.arguments.parse({ ...render, width: 4000 }).width,
    4000,
  );
});

Deno.test("path arguments must be absolute, which also blocks pipe and coder prefixes", () => {
  for (const bad of ["relative.png", "|touch /tmp/x", "msl:/tmp/x.msl"]) {
    assertThrows(() =>
      methods.compare.arguments.parse({
        referencePath: bad,
        candidatePath: "/b",
      })
    );
    assertThrows(() =>
      methods.convert.arguments.parse({ inputPath: bad, outputPath: "/b.png" })
    );
  }
  methods.info.arguments.parse({ path: "/a.png" });
  methods.info.arguments.parse({ path: "C:\\images\\a.png" });
});

Deno.test("color, geometry and offset arguments are validated", () => {
  const ok = { inputPath: "/a.png", outputPath: "/b.png" };
  methods.recolor.arguments.parse({
    ...ok,
    fromColor: "#FF8800",
    toColor: "navy",
  });
  methods.recolor.arguments.parse({
    ...ok,
    fromColor: "rgb(1,2,3)",
    toColor: "srgba(1,2,3,0.5)",
  });
  assertThrows(() =>
    methods.recolor.arguments.parse({
      ...ok,
      fromColor: "red;x",
      toColor: "blue",
    })
  );
  assertThrows(() =>
    methods.trace.arguments.parse({ ...ok, color: '#000" onload="x' })
  );
  assertThrows(() =>
    methods.trace.arguments.parse({ ...ok, color: "rgb(1,2,3)" })
  );
  methods.trace.arguments.parse({ ...ok, color: "#0055AA" });
  methods.resize.arguments.parse({ ...ok, geometry: "1920x1080!" });
  assertThrows(() =>
    methods.resize.arguments.parse({
      ...ok,
      geometry: "@/etc/passwd" + "x" + " y",
    })
  );
  methods.composite.arguments.parse({
    basePath: "/a",
    overlayPath: "/b",
    outputPath: "/c",
    offset: "-10+20",
  });
  assertThrows(() =>
    methods.composite.arguments.parse({
      basePath: "/a",
      overlayPath: "/b",
      outputPath: "/c",
      offset: "10,20",
    })
  );
  assertEquals(
    methods.render.arguments.parse({
      inputPath: "/a.svg",
      outputPath: "/a.png",
    }).background,
    "none",
  );
});
// ============================================================================
// Method tests against a fake ImageMagick/potrace: `Deno.Command` is replaced
// so no real binary runs. The fake reports ImageMagick 7, so every call goes
// through the `magick` entrypoint (the IM7 probe is cached per process).
// ============================================================================

interface ToolCall {
  cmd: string;
  args: string[];
}

type ToolReply = { code?: number; stdout?: string; stderr?: string };

/**
 * Replace `Deno.Command` with a fake whose `output()` answers through
 * `handler`. `magick -version` always reports ImageMagick 7. A handler that
 * throws stands in for a binary missing from PATH.
 */
function fakeTools(handler: (call: ToolCall) => ToolReply) {
  const calls: ToolCall[] = [];
  const original = Object.getOwnPropertyDescriptor(Deno, "Command")!;
  class FakeCommand {
    #call: ToolCall;
    constructor(cmd: string, opts: { args?: string[] }) {
      this.#call = { cmd, args: opts.args ?? [] };
    }
    output() {
      const call = this.#call;
      if (call.cmd === "magick" && call.args[0] === "-version") {
        return Promise.resolve(result({
          stdout:
            "Version: ImageMagick 7.1.2-0 Q16-HDRI https://imagemagick.org",
        }));
      }
      calls.push(call);
      try {
        return Promise.resolve(result(handler(call)));
      } catch (err) {
        return Promise.reject(err);
      }
    }
  }
  const result = (r: ToolReply) => ({
    code: r.code ?? 0,
    success: (r.code ?? 0) === 0,
    stdout: new TextEncoder().encode(r.stdout ?? ""),
    stderr: new TextEncoder().encode(r.stderr ?? ""),
  });
  // Deno.Command is getter-only on some Deno releases, so redefine it and
  // restore the saved descriptor afterwards.
  Object.defineProperty(Deno, "Command", {
    value: FakeCommand,
    configurable: true,
    writable: true,
  });
  return {
    calls,
    restore: () => Object.defineProperty(Deno, "Command", original),
  };
}

function fakeContext() {
  const writes: Array<
    { spec: string; name: string; data: Record<string, unknown> }
  > = [];
  return {
    writes,
    ctx: {
      logger: { info: () => {} },
      writeResource: (
        spec: string,
        name: string,
        data: Record<string, unknown>,
      ) => {
        writes.push({ spec, name, data });
        return Promise.resolve({ spec, name });
      },
    },
  };
}

/**
 * A fake ImageMagick: a conversion writes `bytes` to its output path (the last
 * argument), and `identify` answers with `dims` for every file.
 */
function imageMagick(
  dims: Record<string, string>,
  bytes = 321,
  extra?: (call: ToolCall) => ToolReply | undefined,
) {
  return fakeTools((call) => {
    const special = extra?.(call);
    if (special) return special;
    if (call.args[0] === "identify") {
      const target = call.args.at(-1)!.replace(/\[0\]$/, "");
      if (!(target in dims)) {
        return {
          code: 1,
          stderr: `identify: unable to open image '${target}'`,
        };
      }
      return { stdout: dims[target] };
    }
    Deno.writeFileSync(call.args.at(-1)!, new Uint8Array(bytes));
    return {};
  });
}

async function withDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "image-tools-test-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("info runs identify on the first frame and records the file size", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/a.png`;
    await Deno.writeFile(path, new Uint8Array(1234));
    const tools = fakeTools(() => ({
      stdout: "40|30|PNG|DirectClass sRGB |1.2KB|8",
    }));
    const { ctx, writes } = fakeContext();
    try {
      await methods.info.execute({ path }, ctx);
    } finally {
      tools.restore();
    }
    assertEquals(tools.calls, [{
      cmd: "magick",
      args: ["identify", "-format", "%w|%h|%m|%r|%b|%z", `${path}[0]`],
    }]);
    assertEquals(writes, [{
      spec: "imageInfo",
      name: "info",
      data: {
        path,
        width: 40,
        height: 30,
        format: "PNG",
        colorspace: "DirectClass sRGB",
        fileSize: 1234,
        fileSizeLabel: "1.2KB",
        bitDepth: 8,
      },
    }]);
  });
});

Deno.test("a failing ImageMagick call surfaces its stderr and writes nothing", async () => {
  const tools = imageMagick({});
  const { ctx, writes } = fakeContext();
  try {
    await assertRejects(
      () => methods.info.execute({ path: "/nonexistent/a.png" }, ctx),
      Error,
      "magick failed: identify: unable to open image '/nonexistent/a.png'",
    );
  } finally {
    tools.restore();
  }
  assertEquals(writes.length, 0);
});

Deno.test("recolor, resize, render and composite build their command lines and describe the output", async () => {
  await withDir(async (dir) => {
    const out = `${dir}/out.png`;
    const tools = imageMagick({ [out]: "200|100|PNG" });
    const { ctx, writes } = fakeContext();
    try {
      await methods.recolor.execute(
        methods.recolor.arguments.parse({
          inputPath: "/in.png",
          outputPath: out,
          fromColor: "#FF8800",
          toColor: "navy",
          fuzz: 10,
        }),
        ctx,
      );
      await methods.resize.execute(
        methods.resize.arguments.parse({
          inputPath: "/in.png",
          outputPath: out,
          geometry: "200x100!",
        }),
        ctx,
      );
      await methods.render.execute(
        methods.render.arguments.parse({
          inputPath: "/in.svg",
          outputPath: out,
          density: 300,
          width: 200,
        }),
        ctx,
      );
      await methods.composite.execute(
        methods.composite.arguments.parse({
          basePath: "/base.png",
          overlayPath: "/overlay.png",
          outputPath: out,
          gravity: "SouthEast",
          offset: "+10+20",
        }),
        ctx,
      );
    } finally {
      tools.restore();
    }
    const describe = {
      cmd: "magick",
      args: ["identify", "-format", "%w|%h|%m", `${out}[0]`],
    };
    assertEquals(tools.calls, [
      {
        cmd: "magick",
        args: [
          "/in.png",
          "-fuzz",
          "10%",
          "-fill",
          "navy",
          "-opaque",
          "#FF8800",
          out,
        ],
      },
      describe,
      { cmd: "magick", args: ["/in.png", "-resize", "200x100!", out] },
      describe,
      {
        cmd: "magick",
        args: [
          "-density",
          "300",
          "/in.svg",
          "-background",
          "none",
          "-flatten",
          "-resize",
          "200x",
          out,
        ],
      },
      describe,
      {
        cmd: "magick",
        args: [
          "composite",
          "-gravity",
          "SouthEast",
          "-geometry",
          "+10+20",
          "/overlay.png",
          "/base.png",
          out,
        ],
      },
      describe,
    ]);
    assertEquals(
      writes.map((w) => [w.spec, w.name, w.data.operation]),
      [
        ["image", "recolored", "recolor"],
        ["image", "resized", "resize"],
        ["image", "rendered", "render"],
        ["image", "composited", "composite"],
      ],
    );
    for (const w of writes) {
      assertEquals(
        [w.data.width, w.data.height, w.data.format, w.data.fileSize],
        [200, 100, "PNG", 321],
      );
    }
    assertEquals(writes[3].data.inputPath, "/base.png");
  });
});

Deno.test("convert passes quality and skips the delegate check for ordinary formats", async () => {
  await withDir(async (dir) => {
    const out = `${dir}/a.webp`;
    const tools = imageMagick({ [out]: "200|100|WEBP" }, 4096);
    const { ctx, writes } = fakeContext();
    try {
      await methods.convert.execute(
        methods.convert.arguments.parse({
          inputPath: "/a.png",
          outputPath: out,
          quality: 80,
        }),
        ctx,
      );
    } finally {
      tools.restore();
    }
    assertEquals(tools.calls[0], {
      cmd: "magick",
      args: ["/a.png", "-quality", "80", out],
    });
    assertEquals(tools.calls.length, 2);
    assertEquals(writes[0].data.format, "WEBP");
    assertEquals(writes[0].data.fileSize, 4096);
  });
});

Deno.test("convert refuses a delegate format the build cannot write, and converts one it can", async () => {
  await withDir(async (dir) => {
    const listing = (formats: string[]) => ({
      stdout: [
        "   Format  Module    Mode  Description",
        ...formats.map((f) => `     ${f}  HEIC      rw+   ${f} format`),
        "      JXL  JXL       r--   JPEG XL",
      ].join("\n"),
    });
    const run = async (formats: string[], ext: string) => {
      const out = `${dir}/a.${ext}`;
      const tools = imageMagick(
        { [out]: `10|10|${ext.toUpperCase()}` },
        100,
        (c) => c.args[0] === "-list" ? listing(formats) : undefined,
      );
      const { ctx, writes } = fakeContext();
      try {
        await methods.convert.execute(
          methods.convert.arguments.parse({
            inputPath: "/a.png",
            outputPath: out,
          }),
          ctx,
        );
      } finally {
        tools.restore();
      }
      return { calls: tools.calls, writes };
    };

    const ok = await run(["AVIF"], "avif");
    assertEquals(ok.calls[0], { cmd: "magick", args: ["-list", "format"] });
    assertEquals(ok.calls[1].args, ["/a.png", `${dir}/a.avif`]);
    assertEquals(ok.writes[0].data.format, "AVIF");

    for (const [ext, delegate] of [["avif", "libheif"], ["jxl", "libjxl"]]) {
      let calls: ToolCall[] = [];
      await assertRejects(
        async () => {
          const r = await run(["HEIC"], ext);
          calls = r.calls;
        },
        Error,
        `${delegate}`,
      );
      assertEquals(calls.length, 0);
    }
  });
});

Deno.test("trace thresholds to a temp bitmap, runs potrace and recolors the SVG", async () => {
  await withDir(async (dir) => {
    const out = `${dir}/logo.svg`;
    let pbm = "";
    const tools = fakeTools((call) => {
      if (call.cmd === "potrace") {
        Deno.writeTextFileSync(
          out,
          '<svg><g transform="translate(0,30)" fill="#000000" stroke="none"><path fill="#000000" stroke="none" d="M0 0"/></g></svg>',
        );
        return {};
      }
      pbm = call.args.at(-1)!;
      Deno.writeFileSync(pbm, new Uint8Array(8));
      return {};
    });
    const { ctx, writes } = fakeContext();
    try {
      await methods.trace.execute(
        methods.trace.arguments.parse({
          inputPath: "/logo.png",
          outputPath: out,
          threshold: 40,
          turdsize: 3,
          alphamax: 0.5,
          color: "#0055AA",
        }),
        ctx,
      );
    } finally {
      tools.restore();
    }
    assertEquals(tools.calls, [
      { cmd: "magick", args: ["/logo.png", "-threshold", "40%", pbm] },
      {
        cmd: "potrace",
        args: [pbm, "-s", "-o", out, "--turdsize", "3", "--alphamax", "0.5"],
      },
    ]);
    assert(pbm.endsWith(".pbm"));
    await assertRejects(() => Deno.stat(pbm), Deno.errors.NotFound);
    const svg = await Deno.readTextFile(out);
    assertEquals(svg.includes("#000000"), false);
    assertEquals(svg.match(/fill="#0055AA"/g)?.length, 2);
    assertEquals(writes[0].data.format, "SVG");
    assertEquals(writes[0].data.fileSize, (await Deno.stat(out)).size);
  });
});

Deno.test("trace removes the temp bitmap when potrace fails", async () => {
  let pbm = "";
  const tools = fakeTools((call) => {
    if (call.cmd === "potrace") {
      return { code: 2, stderr: "potrace: bad input" };
    }
    pbm = call.args.at(-1)!;
    return {};
  });
  const { ctx, writes } = fakeContext();
  try {
    await assertRejects(
      () =>
        methods.trace.execute(
          methods.trace.arguments.parse({
            inputPath: "/a.png",
            outputPath: "/a.svg",
          }),
          ctx,
        ),
      Error,
      "potrace failed: potrace: bad input",
    );
  } finally {
    tools.restore();
  }
  await assertRejects(() => Deno.stat(pbm), Deno.errors.NotFound);
  assertEquals(writes.length, 0);
});

Deno.test("compare reports identical, different, fuzz and size-mismatched images", async () => {
  await withDir(async (dir) => {
    const files = {
      a: `${dir}/a.png`,
      b: `${dir}/b.png`,
      c: `${dir}/c.png`,
      e: `${dir}/e.png`,
    };
    for (const f of Object.values(files)) {
      await Deno.writeFile(f, new Uint8Array(50));
    }
    const dims = {
      [files.a]: "40|30|PNG",
      [files.b]: "40|30|PNG",
      [files.c]: "40|30|PNG",
      [files.e]: "50|30|PNG",
    };
    // compare writes its metric on stderr and exits 1 when the images differ.
    const metric = (call: ToolCall): ToolReply | undefined => {
      if (call.args[0] !== "compare") return undefined;
      const cand = call.args.at(-2)!;
      const m = call.args[2];
      if (cand === files.b) {
        return { code: 0, stderr: m === "AE" ? "0" : "0 (0)" };
      }
      return { code: 1, stderr: m === "AE" ? "1200" : "53509.1 (0.816497)" };
    };
    const run = async (cand: string, extra: Record<string, unknown> = {}) => {
      const tools = imageMagick(dims, 50, metric);
      const { ctx, writes } = fakeContext();
      try {
        await methods.compare.execute(
          methods.compare.arguments.parse({
            referencePath: files.a,
            candidatePath: cand,
            ...extra,
          }),
          ctx,
        );
      } finally {
        tools.restore();
      }
      assertEquals(writes[0].spec, "comparison");
      return {
        data: writes[0].data,
        compares: tools.calls.filter((c) => c.args[0] === "compare"),
      };
    };

    const same = await run(files.b);
    assertEquals([
      same.data.identical,
      same.data.differingPixels,
      same.data.value,
    ], [true, 0, 0]);
    assertEquals(same.compares.map((c) => c.args), [
      ["compare", "-metric", "RMSE", files.a, files.b, "null:"],
      ["compare", "-metric", "AE", files.a, files.b, "null:"],
    ]);

    const diff = await run(files.c, {
      metric: "AE",
      fuzz: 5,
      diffOutputPath: `${dir}/diff.png`,
    });
    assertEquals([diff.data.identical, diff.data.differingPixels], [
      false,
      1200,
    ]);
    assertEquals(diff.data.diffOutputPath, `${dir}/diff.png`);
    assertEquals(diff.compares.map((c) => c.args), [
      [
        "compare",
        "-metric",
        "AE",
        "-fuzz",
        "5%",
        files.a,
        files.c,
        `${dir}/diff.png`,
      ],
    ]);

    const rmse = await run(files.c);
    assertEquals([rmse.data.value, rmse.data.normalized], [53509.1, 0.816497]);

    const sized = await run(files.e, { diffOutputPath: `${dir}/diff2.png` });
    assertEquals(sized.compares.length, 0);
    assertEquals(
      [
        sized.data.identical,
        sized.data.dimensionsMatch,
        sized.data.value,
        sized.data.candidateWidth,
        sized.data.diffOutputPath,
      ],
      [false, false, null, 50, undefined],
    );
  });
});

Deno.test("compare treats exit code 2 as an error", async () => {
  await withDir(async (dir) => {
    const a = `${dir}/a.png`;
    await Deno.writeFile(a, new Uint8Array(10));
    const tools = imageMagick(
      { [a]: "4|4|PNG" },
      10,
      (c) =>
        c.args[0] === "compare"
          ? { code: 2, stderr: "compare: image widths or heights differ" }
          : undefined,
    );
    const { ctx, writes } = fakeContext();
    try {
      await assertRejects(
        () =>
          methods.compare.execute(
            methods.compare.arguments.parse({
              referencePath: a,
              candidatePath: a,
            }),
            ctx,
          ),
        Error,
        "compare failed: compare: image widths or heights differ",
      );
    } finally {
      tools.restore();
    }
    assertEquals(writes.length, 0);
  });
});

Deno.test("the availability checks report ImageMagick and a missing or broken potrace", async () => {
  const checks = model.checks;
  let tools = fakeTools(() => ({ code: 1 }));
  try {
    assertEquals(await checks["imagemagick-available"].execute(undefined), {
      pass: true,
    });
    assertEquals(await checks["potrace-available"].execute(undefined), {
      pass: false,
      errors: ["potrace exited non-zero"],
    });
  } finally {
    tools.restore();
  }
  tools = fakeTools(() => {
    throw new Deno.errors.NotFound("potrace");
  });
  try {
    assertEquals(await checks["potrace-available"].execute(undefined), {
      pass: false,
      errors: ["potrace not found on PATH"],
    });
  } finally {
    tools.restore();
  }
});
