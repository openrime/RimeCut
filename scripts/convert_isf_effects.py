#!/usr/bin/env python3
"""Convert ISF (Interactive Shader Format) effects to WGSL for rimecut effects crate.

Three-stage pipeline:
  Stage 1: ISF preprocessing (JSON parse + builtin function/variable replacement)
  Stage 2: GLSL→WGSL core conversion (shared with convert_gl_transitions.py)
  Stage 3: Output generation (WGSL + Rust registration + TS definitions)

Usage:
  python scripts/convert_isf_effects.py
"""

import os
import re
import sys
import json

# ---------- paths ----------

ISF_DIR = r"C:\Users\zisheng\Documents\cao\00_code\github\ISF-Files\ISF"
WGSL_DIR = r"C:\Users\zisheng\Documents\cao\00_code\gitlab\gridflow\tool\rimecut\rust\crates\effects\src\shaders"
RUST_EFFECTS_SRC = r"C:\Users\zisheng\Documents\cao\00_code\gitlab\gridflow\tool\rimecut\rust\crates\effects\src"
TS_DIR = r"C:\Users\zisheng\Documents\cao\00_code\gitlab\gridflow\tool\rimecut\apps\web\src\lib\effects\definitions"

# ---------- effect whitelist ----------
# Only these ISF files will be converted. Maps filename → effect id override (or None for auto).

EFFECT_LIST = {
    # Color
    "Bright.fs": "brightness",
    "Color Controls.fs": "color-controls",
    "Color Invert.fs": "color-invert",
    "Color Monochrome.fs": "color-monochrome",
    "Color Posterize.fs": "color-posterize",
    "Exposure Adjust.fs": "exposure-adjust",
    "False Color.fs": "false-color",
    "Gamma Correction.fs": "gamma-correction",
    "Posterize.fs": "posterize",
    "Sepia Tone.fs": "sepia",
    "Solarize.fs": "solarize",
    "Vibrance.fs": "vibrance",
    # Distort
    "Bump Distortion.fs": "bump-distortion",
    "Frosted Glass.fs": "frosted-glass",
    "Kaleidoscope.fs": "kaleidoscope",
    "Mirror.fs": "mirror",
    "Ripples.fs": "ripples",
    "Shockwave.fs": "shockwave",
    "Twirl.fs": "twirl",
    # Stylize
    "Dither-Bayer.fs": "dither-bayer",
    "Hatch Blur.fs": "hatch-blur",
    "Pixellate.fs": "pixellate",
    "Toon.fs": "toon",
    "v002-CRT-Mask.fs": "crt-mask",
    "v002 Crosshatch.fs": "crosshatch",
    # Glitch
    "Bad TV.fs": "bad-tv",
    "Channel Slide.fs": "channel-slide",
    "Convergence.fs": "convergence",
    "Double Vision.fs": "double-vision",
    "VHS Glitch.fs": "vhs-glitch",
    # Halftone
    "CMYK Halftone.fs": "cmyk-halftone",
    "RGB Halftone.fs": "rgb-halftone",
    # Film
    "v002 Bleach Bypass.fs": "bleach-bypass",
    "v002 Technicolor.fs": "technicolor",
    "v002 Vignette.fs": "vignette",
}

# ISF CATEGORIES → RimeCut EffectCategory
CATEGORY_MAP = {
    "Color Adjustment": "color",
    "Color Effect": "color",
    "Blur": "filter",
    "Sharpen": "filter",
    "Distortion Effect": "distort",
    "Geometry Adjustment": "distort",
    "Stylize": "stylize",
    "Tile Effect": "stylize",
    "Glitch": "glitch",
    "Halftone Effect": "halftone",
    "Film": "film",
    "Generator": "generate",
    "Masking": "filter",
    "Retro": "stylize",
    "Utility": "color",
}

# ---------- WGSL boilerplate ----------

WGSL_BOILERPLATE = """struct EffectUniforms {{
    resolution: vec2f,
    time: f32,
    _pad: f32,
    params: array<f32, 16>,
}}

struct VertexOutput {{
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}}

@group(0) @binding(0) var input_texture: texture_2d<f32>;
@group(0) @binding(1) var input_sampler: sampler;
@group(1) @binding(0) var<uniform> u: EffectUniforms;
"""


# ============================================================
# Stage 1: ISF preprocessing
# ============================================================

def parse_isf_json(content):
    """Extract ISF JSON metadata from /*{ ... }*/ header."""
    m = re.search(r'/\*\s*(\{.*?\})\s*\*/', content, re.DOTALL)
    if not m:
        return None
    try:
        return json.loads(m.group(1))
    except json.JSONDecodeError:
        return None


def extract_isf_body(content):
    """Remove ISF JSON header and get the GLSL body."""
    # Remove /*{ ... }*/ block
    body = re.sub(r'/\*\s*\{.*?\}\s*\*/', '', content, count=1, flags=re.DOTALL)
    return body


def build_isf_params(inputs):
    """Build param list from ISF INPUTS, skipping 'image' type."""
    params = []
    for inp in inputs:
        if inp["TYPE"] == "image":
            continue
        p = {
            "name": inp["NAME"],
            "isf_type": inp["TYPE"],
            "default": inp.get("DEFAULT", 0),
            "min": inp.get("MIN", 0),
            "max": inp.get("MAX", 1),
            "label": inp.get("LABEL", inp["NAME"]),
        }
        if inp["TYPE"] == "long":
            p["values"] = inp.get("VALUES", [])
            p["labels"] = inp.get("LABELS", [])
        params.append(p)
    return params


def map_isf_category(categories):
    """Map ISF CATEGORIES to RimeCut EffectCategory."""
    for cat in categories:
        mapped = CATEGORY_MAP.get(cat)
        if mapped:
            return mapped
    return "stylize"


def preprocess_isf(body, params):
    """Replace ISF built-in variables and functions with WGSL equivalents."""
    c = body

    # Remove preprocessor directives
    c = re.sub(r'#ifdef\s+GL_ES.*?#endif', '', c, flags=re.DOTALL)
    c = re.sub(r'#if\s+__VERSION__\s*<=\s*\d+.*?#else\s*\n(.*?)#endif', r'\1', c, flags=re.DOTALL)
    c = re.sub(r'#if\s+__VERSION__\s*<=\s*\d+.*?#endif', '', c, flags=re.DOTALL)
    c = re.sub(r'#ifndef\s+GL_ES.*?#endif', '', c, flags=re.DOTALL)
    c = re.sub(r'precision\s+\w+\s+float\s*;', '', c)
    c = re.sub(r'precision\s+\w+\s+int\s*;', '', c)

    # Remove varying declarations (ISF vertex shader pre-computes these)
    c = re.sub(r'(?:varying|in)\s+vec2\s+\w+_coord\s*;', '', c)
    c = re.sub(r'(?:varying|in)\s+vec2\s+\w+\s*;', '', c)

    # ISF built-in functions → WGSL
    # IMG_NORM_PIXEL(img, uv) → textureSample(input_texture, input_sampler, uv)
    c = re.sub(r'IMG_NORM_PIXEL\s*\(\s*\w+\s*,\s*', 'textureSample(input_texture, input_sampler, ', c)
    # IMG_THIS_PIXEL(img) → textureSample(input_texture, input_sampler, input.tex_coord)
    c = re.sub(r'IMG_THIS_PIXEL\s*\(\s*\w+\s*\)', 'textureSample(input_texture, input_sampler, input.tex_coord)', c)
    # IMG_PIXEL(img, xy) → textureLoad(input_texture, vec2i(xy), 0)
    c = re.sub(r'IMG_PIXEL\s*\(\s*\w+\s*,\s*([^)]+)\)', r'textureLoad(input_texture, vec2i(\1), 0)', c)
    # IMG_SIZE(img) → vec2f(textureDimensions(input_texture))
    c = re.sub(r'IMG_SIZE\s*\(\s*\w+\s*\)', 'vec2f(textureDimensions(input_texture))', c)

    # ISF built-in variables → WGSL
    c = re.sub(r'\bRENDERSIZE\b', 'u.resolution', c)
    c = re.sub(r'\bTIME\b', 'u.time', c)
    c = re.sub(r'\bisf_FragNormCoord\b', 'input.tex_coord', c)

    # Forward-declare replacement for uniform params
    # (will be done in convert_glsl_to_wgsl via param_map)

    return c


# ============================================================
# Stage 2: GLSL → WGSL core conversion
# (extracted and shared logic from convert_gl_transitions.py)
# ============================================================

def build_param_map(params):
    """Build uniform name → u.params[N] mapping, sorted alphabetically."""
    sorted_params = sorted(params, key=lambda p: p["name"])
    param_map = {}
    idx = 0
    for p in sorted_params:
        name = p["name"]
        isf_type = p["isf_type"]
        if isf_type == "float":
            param_map[name] = (f"u.params[{idx}]", "f32", 1)
            idx += 1
        elif isf_type == "bool":
            param_map[name] = (f"(u.params[{idx}] > 0.5)", "bool", 1)
            idx += 1
        elif isf_type == "long":
            param_map[name] = (f"i32(u.params[{idx}])", "i32", 1)
            idx += 1
        elif isf_type == "point2D":
            param_map[name] = (f"vec2f(u.params[{idx}], u.params[{idx+1}])", "vec2f", 2)
            idx += 2
        elif isf_type == "color":
            param_map[name] = (f"vec4f(u.params[{idx}], u.params[{idx+1}], u.params[{idx+2}], u.params[{idx+3}])", "vec4f", 4)
            idx += 4
    return param_map, idx


def build_params_comment(params):
    """Generate WGSL comment showing param slot mapping."""
    if not params:
        return ""
    lines = ["// Params mapping (sorted alphabetically):"]
    sorted_params = sorted(params, key=lambda p: p["name"])
    idx = 0
    for p in sorted_params:
        name = p["name"]
        isf_type = p["isf_type"]
        slots = {"float": 1, "bool": 1, "long": 1, "point2D": 2, "color": 4}.get(isf_type, 1)
        if slots == 1:
            lines.append(f"// u.params[{idx}] = {name}")
        else:
            lines.append(f"// u.params[{idx}..{idx+slots-1}] = {name}")
        idx += slots
    return "\n".join(lines)


def convert_glsl_to_wgsl(code, param_map):
    """Core GLSL→WGSL conversion. Returns (mod_helper, converted_code)."""
    c = code.strip()

    # --- Preprocessor ---
    def replace_define(m):
        name = m.group(1)
        val = m.group(2).strip()
        if val.startswith("vec") or val.startswith("mat"):
            return f"const {name} = {val};"
        if "." in val or "e" in val.lower():
            return f"const {name}: f32 = {val};"
        else:
            try:
                int(val)
                return f"const {name}: i32 = {val};"
            except ValueError:
                return f"const {name}: f32 = {val};"
    c = re.sub(r"#define\s+(\w+)\s+(.+)", replace_define, c)

    # --- Type conversions ---
    c = re.sub(r"\bmat4\b", "mat4x4f", c)
    c = re.sub(r"\bmat3\b", "mat3x3f", c)
    c = re.sub(r"\bmat2\b", "mat2x2f", c)
    c = re.sub(r"\bivec4\b", "vec4i", c)
    c = re.sub(r"\bivec3\b", "vec3i", c)
    c = re.sub(r"\bivec2\b", "vec2i", c)
    c = re.sub(r"\bbvec4\b", "vec4<bool>", c)
    c = re.sub(r"\bbvec3\b", "vec3<bool>", c)
    c = re.sub(r"\bbvec2\b", "vec2<bool>", c)
    c = re.sub(r"\bvec4\b(?!f|i|<)", "vec4f", c)
    c = re.sub(r"\bvec3\b(?!f|i|<)", "vec3f", c)
    c = re.sub(r"\bvec2\b(?!f|i|<)", "vec2f", c)
    c = re.sub(r"\bfloat\b", "f32", c)
    c = re.sub(r"\bint\b(?!erface|ernal|o\b|put)", "i32", c)

    # --- Built-in function conversions ---
    needs_glsl_mod = "mod(" in c
    c = re.sub(r"\bmod\s*\(", "glsl_mod(", c)
    c = re.sub(r"\batan\s*\(\s*([^,)]+)\s*,\s*([^)]+)\s*\)", r"atan2(\1, \2)", c)
    c = re.sub(r"\ball\s*\(\s*lessThan\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)\s*\)", r"all(\1 < \2)", c)
    c = re.sub(r"\blessThan\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)", r"(\1 < \2)", c)
    c = re.sub(r"\ball\s*\(\s*greaterThan\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)\s*\)", r"all(\1 > \2)", c)
    c = re.sub(r"\bgreaterThan\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)", r"(\1 > \2)", c)
    # texture2D → textureSample (remnants not caught by ISF preprocessing)
    c = re.sub(r"\btexture2D\s*\(", "textureSample(input_texture, input_sampler, ", c)

    # --- Variable declarations ---
    c = re.sub(r"\bconst\s+f32\s+(\w+)\s*=", r"const \1: f32 =", c)
    c = re.sub(r"\bconst\s+i32\s+(\w+)\s*=", r"const \1: i32 =", c)
    c = re.sub(r"\bconst\s+vec2f\s+(\w+)\s*=", r"const \1: vec2f =", c)
    c = re.sub(r"\bconst\s+vec3f\s+(\w+)\s*=", r"const \1: vec3f =", c)
    c = re.sub(r"\bconst\s+vec4f\s+(\w+)\s*=", r"const \1: vec4f =", c)
    c = re.sub(r"\bconst\s+mat2x2f\s+(\w+)\s*=", r"const \1: mat2x2f =", c)
    c = re.sub(r"\bconst\s+mat3x3f\s+(\w+)\s*=", r"const \1: mat3x3f =", c)
    c = re.sub(r"\bconst\s+bool\s+(\w+)\s*=", r"const \1: bool =", c)

    # Non-const variable declarations (line by line)
    lines = c.split("\n")
    new_lines = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("const ") or ("for" in stripped and "(" in stripped):
            new_lines.append(line)
            continue
        # float x = ...;
        line = re.sub(r"^(\s*)f32\s+(\w+)\s*=", r"\1var \2: f32 =", line)
        line = re.sub(r"^(\s*)i32\s+(\w+)\s*=", r"\1var \2: i32 =", line)
        line = re.sub(r"^(\s*)bool\s+(\w+)\s*=", r"\1var \2: bool =", line)
        line = re.sub(r"^(\s*)vec2f\s+(\w+)\s*=", r"\1var \2: vec2f =", line)
        line = re.sub(r"^(\s*)vec3f\s+(\w+)\s*=", r"\1var \2: vec3f =", line)
        line = re.sub(r"^(\s*)vec4f\s+(\w+)\s*=", r"\1var \2: vec4f =", line)
        line = re.sub(r"^(\s*)vec2i\s+(\w+)\s*=", r"\1var \2: vec2i =", line)
        line = re.sub(r"^(\s*)mat2x2f\s+(\w+)\s*=", r"\1var \2: mat2x2f =", line)
        line = re.sub(r"^(\s*)mat3x3f\s+(\w+)\s*=", r"\1var \2: mat3x3f =", line)
        # float x; (no init)
        line = re.sub(r"^(\s*)f32\s+(\w+)\s*;", r"\1var \2: f32;", line)
        line = re.sub(r"^(\s*)i32\s+(\w+)\s*;", r"\1var \2: i32;", line)
        line = re.sub(r"^(\s*)bool\s+(\w+)\s*;", r"\1var \2: bool;", line)
        line = re.sub(r"^(\s*)vec2f\s+(\w+)\s*;", r"\1var \2: vec2f =  vec2f(0.0);", line)
        line = re.sub(r"^(\s*)vec3f\s+(\w+)\s*;", r"\1var \2: vec3f = vec3f(0.0);", line)
        line = re.sub(r"^(\s*)vec4f\s+(\w+)\s*;", r"\1var \2: vec4f = vec4f(0.0);", line)
        new_lines.append(line)
    c = "\n".join(new_lines)

    # --- For loop conversion ---
    c = re.sub(r"for\s*\(\s*i32\s+(\w+)\s*=\s*([^;]+);", r"for (var \1: i32 = \2;", c)
    c = re.sub(r"for\s*\(\s*f32\s+(\w+)\s*=\s*([^;]+);", r"for (var \1: f32 = \2;", c)

    # --- Function declaration conversion ---
    def convert_func_decl(m):
        ret_type = m.group(1)
        fname = m.group(2)
        params_str = m.group(3)
        ret_map = {
            "vec4f": "vec4f", "vec3f": "vec3f", "vec2f": "vec2f",
            "f32": "f32", "i32": "i32", "bool": "bool",
            "void": None, "mat2x2f": "mat2x2f", "mat3x3f": "mat3x3f",
        }
        wgsl_ret = ret_map.get(ret_type, ret_type)
        wgsl_params = []
        if params_str.strip():
            for p in params_str.split(","):
                p = p.strip()
                if not p:
                    continue
                parts = p.split()
                if len(parts) >= 2:
                    ptype = parts[0]
                    pname = parts[1]
                    wgsl_params.append(f"{pname}: {ptype}")
                else:
                    wgsl_params.append(p)
        params_joined = ", ".join(wgsl_params)
        if wgsl_ret:
            return f"fn {fname}({params_joined}) -> {wgsl_ret} {{"
        else:
            return f"fn {fname}({params_joined}) {{"
    c = re.sub(
        r"\b(vec4f|vec3f|vec2f|f32|i32|bool|void|mat2x2f|mat3x3f)\s+(\w+)\s*\(([^)]*)\)\s*\{",
        convert_func_decl, c
    )

    # --- Convert void main() to @fragment fn fragment_main ---
    c = re.sub(
        r"fn main\s*\(\s*(?:void)?\s*\)\s*\{",
        "@fragment\nfn fragment_main(input: VertexOutput) -> @location(0) vec4f {",
        c
    )

    # --- Replace gl_FragColor = ... with return ... ---
    # Handle multi-line: gl_FragColor = expr;  →  return expr;
    c = re.sub(r"\bgl_FragColor\s*=\s*", "return ", c)
    # Also handle gl_FragCoord
    c = re.sub(r"\bgl_FragCoord\b", "input.position", c)

    # --- Replace uniform parameter names with u.params[N] ---
    for uname, (replacement, wtype, slots) in param_map.items():
        c = re.sub(rf"\b{re.escape(uname)}\b", replacement, c)

    # --- Ternary operator conversion ---
    def convert_ternary(text):
        max_iterations = 50
        for _ in range(max_iterations):
            m = re.search(r"""
                (\([^()?:]*\)|[^()?:,;\s]+(?:\([^)]*\))?(?:\.[xyzwrgba]+)?)
                \s*\?\s*
                (\([^()?:]*\)|[^()?:,;]+(?:\([^)]*\))?)
                \s*:\s*
                (\([^()?:]*\)|[^()?:,;]+(?:\([^)]*\))?)
            """, text, re.VERBOSE)
            if not m:
                break
            cond = m.group(1).strip()
            true_br = m.group(2).strip()
            false_br = m.group(3).strip()
            replacement = f"select({false_br}, {true_br}, {cond})"
            text = text[:m.start()] + replacement + text[m.end():]
        return text
    c = convert_ternary(c)

    # --- Fix numeric literals ---
    c = re.sub(r"(\d+)\.\s*(?=[^0-9])", r"\1.0", c)
    c = re.sub(r"(?<![0-9])\.(\d)", r"0.\1", c)

    # --- Remove forward declarations (e.g. "fn foo(params) -> type;") ---
    c = re.sub(r"^fn\s+\w+\([^)]*\)\s*(?:->\s*\w+)?\s*;\s*$", "", c, flags=re.MULTILINE)

    # --- glsl_mod helper ---
    mod_helper = ""
    if needs_glsl_mod:
        mod_helper = """fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn glsl_mod2(x: vec2f, y: vec2f) -> vec2f {
    return x - y * floor(x / y);
}

fn glsl_mod3(x: vec3f, y: vec3f) -> vec3f {
    return x - y * floor(x / y);
}
"""

    return mod_helper, c


# ============================================================
# Stage 3: Output generation
# ============================================================

def generate_wgsl(isf_filename, content, params, effect_id):
    """Generate a complete WGSL file from ISF content."""
    isf_meta = parse_isf_json(content)
    credit = isf_meta.get("CREDIT", "") if isf_meta else ""
    body = extract_isf_body(content)
    body = preprocess_isf(body, params)

    param_map, total_slots = build_param_map(params)
    params_comment = build_params_comment(params)

    header = f"// Ported from ISF: {isf_filename}\n"
    if credit:
        header += f"// Credit: {credit}\n"
    header += "\n"

    boilerplate = WGSL_BOILERPLATE.format()

    mod_helper, converted_code = convert_glsl_to_wgsl(body, param_map)

    full = header + boilerplate
    if params_comment:
        full += "\n" + params_comment + "\n"
    if mod_helper:
        full += "\n" + mod_helper + "\n"
    full += "\n" + converted_code.strip() + "\n"

    # Clean up multiple blank lines
    full = re.sub(r"\n{3,}", "\n\n", full)

    return full


def generate_ts_definition(effect_id, display_name, category, keywords, params):
    """Generate TypeScript EffectDefinition file."""
    # Build params array
    params_ts = []
    sorted_params = sorted(params, key=lambda p: p["name"])

    for p in sorted_params:
        name = p["name"]
        isf_type = p["isf_type"]
        label = p.get("label", name)

        if isf_type == "float":
            default = p.get("default", 0)
            min_val = p.get("min", 0)
            max_val = p.get("max", 1)
            step = round((max_val - min_val) / 100, 4) if max_val != min_val else 0.01
            params_ts.append(f"""\t\t{{
\t\t\tkey: "{name}",
\t\t\tlabel: "{label}",
\t\t\ttype: "number",
\t\t\tdefault: {default},
\t\t\tmin: {min_val},
\t\t\tmax: {max_val},
\t\t\tstep: {step},
\t\t}}""")
        elif isf_type == "bool":
            default = p.get("default", False)
            params_ts.append(f"""\t\t{{
\t\t\tkey: "{name}",
\t\t\tlabel: "{label}",
\t\t\ttype: "number",
\t\t\tdefault: {"1.0" if default else "0.0"},
\t\t\tmin: 0,
\t\t\tmax: 1,
\t\t\tstep: 1,
\t\t}}""")
        elif isf_type == "long":
            default = p.get("default", 0)
            values = p.get("values", [0])
            max_val = max(values) if values else 1
            params_ts.append(f"""\t\t{{
\t\t\tkey: "{name}",
\t\t\tlabel: "{label}",
\t\t\ttype: "number",
\t\t\tdefault: {default},
\t\t\tmin: 0,
\t\t\tmax: {max_val},
\t\t\tstep: 1,
\t\t}}""")
        elif isf_type == "point2D":
            default = p.get("default", [0.5, 0.5])
            min_val = p.get("min", [0, 0])
            max_val = p.get("max", [1, 1])
            for i, comp in enumerate(["X", "Y"]):
                d = default[i] if i < len(default) else 0.5
                mn = min_val[i] if isinstance(min_val, list) and i < len(min_val) else 0
                mx = max_val[i] if isinstance(max_val, list) and i < len(max_val) else 1
                step = round((mx - mn) / 100, 4) if mx != mn else 0.01
                params_ts.append(f"""\t\t{{
\t\t\tkey: "{name}{comp}",
\t\t\tlabel: "{label} {comp}",
\t\t\ttype: "number",
\t\t\tdefault: {d},
\t\t\tmin: {mn},
\t\t\tmax: {mx},
\t\t\tstep: {step},
\t\t}}""")
        elif isf_type == "color":
            params_ts.append(f"""\t\t{{
\t\t\tkey: "{name}",
\t\t\tlabel: "{label}",
\t\t\ttype: "color",
\t\t\tdefault: "#ffffff",
\t\t}}""")

    # Build uniform mapping
    build_uniform_entries = []
    idx = 0
    for p in sorted_params:
        name = p["name"]
        isf_type = p["isf_type"]
        if isf_type == "float":
            build_uniform_entries.append(f"\t\t\t\t{name}: effectParams.{name} as number")
            idx += 1
        elif isf_type == "bool":
            build_uniform_entries.append(f"\t\t\t\t{name}: effectParams.{name} as number")
            idx += 1
        elif isf_type == "long":
            build_uniform_entries.append(f"\t\t\t\t{name}: effectParams.{name} as number")
            idx += 1
        elif isf_type == "point2D":
            build_uniform_entries.append(f"\t\t\t\t{name}X: effectParams.{name}X as number")
            build_uniform_entries.append(f"\t\t\t\t{name}Y: effectParams.{name}Y as number")
            idx += 2

    shader_id = f"effect-{effect_id}"
    params_str = ",\n".join(params_ts)
    uniforms_str = ",\n".join(build_uniform_entries)

    # camelCase export name
    camel = "".join(w.capitalize() for w in effect_id.split("-"))
    camel = camel[0].lower() + camel[1:]
    export_name = f"{camel}EffectDefinition"

    ts = f"""import type {{ EffectDefinition }} from "../types";

export const {export_name}: EffectDefinition = {{
\ttype: "{shader_id}",
\tname: "{display_name}",
\tcategory: "{category}",
\tkeywords: {json.dumps(keywords)},
\tparams: [
{params_str}
\t],
\trenderer: {{
\t\tpasses: [
\t\t\t{{
\t\t\t\tshader: "{shader_id}",
\t\t\t\tuniforms: ({{ effectParams }}) => ({{
{uniforms_str},
\t\t\t\t}}),
\t\t\t}},
\t\t],
\t}},
}};
"""
    return ts, export_name


def make_display_name(effect_id):
    """Convert kebab-case to Display Name."""
    words = effect_id.split("-")
    return " ".join(w.capitalize() for w in words)


def id_to_snake(effect_id):
    """Convert kebab-case to snake_case."""
    return effect_id.replace("-", "_")


# ============================================================
# Main
# ============================================================

def main():
    if not os.path.exists(ISF_DIR):
        print(f"Error: ISF dir not found: {ISF_DIR}")
        sys.exit(1)

    os.makedirs(WGSL_DIR, exist_ok=True)
    os.makedirs(TS_DIR, exist_ok=True)

    converted = []
    ts_exports = []
    failed = []

    for isf_filename, effect_id in sorted(EFFECT_LIST.items()):
        isf_path = os.path.join(ISF_DIR, isf_filename)
        if not os.path.exists(isf_path):
            print(f"  SKIP (not found): {isf_filename}")
            continue

        # Check for custom vertex shader → skip
        vs_path = isf_path.replace(".fs", ".vs")
        has_vs = os.path.exists(vs_path)

        with open(isf_path, "r", encoding="utf-8") as f:
            content = f.read()

        isf_meta = parse_isf_json(content)
        if not isf_meta:
            print(f"  FAIL (no JSON): {isf_filename}")
            failed.append(isf_filename)
            continue

        params = build_isf_params(isf_meta.get("INPUTS", []))
        categories = isf_meta.get("CATEGORIES", [])
        category = map_isf_category(categories)
        description = isf_meta.get("DESCRIPTION", "")

        # Generate keywords from name and description
        keywords = [w.lower() for w in effect_id.split("-") if len(w) > 2]
        if description:
            keywords.extend([w.lower() for w in description.split() if len(w) > 3][:3])

        display_name = make_display_name(effect_id)
        snake = id_to_snake(effect_id)

        # Vertex shader warning
        if has_vs:
            print(f"  WARN: {isf_filename} has custom vertex shader - varying coords will be computed in fragment")

        # Generate WGSL
        try:
            wgsl = generate_wgsl(isf_filename, content, params, effect_id)
            wgsl_path = os.path.join(WGSL_DIR, f"{snake}.wgsl")
            with open(wgsl_path, "w", encoding="utf-8", newline="\n") as f:
                f.write(wgsl)
            print(f"  OK: {isf_filename} -> {snake}.wgsl")
        except Exception as e:
            print(f"  FAIL: {isf_filename} -> {e}")
            import traceback
            traceback.print_exc()
            failed.append(isf_filename)
            continue

        # Generate TS
        try:
            ts_content, export_name = generate_ts_definition(
                effect_id, display_name, category, keywords, params
            )
            ts_path = os.path.join(TS_DIR, f"{effect_id}.ts")
            with open(ts_path, "w", encoding="utf-8", newline="\n") as f:
                f.write(ts_content)
        except Exception as e:
            print(f"  TS FAIL: {isf_filename} -> {e}")
            export_name = None

        converted.append((snake, effect_id))
        if export_name:
            ts_exports.append((effect_id, export_name))

    # Generate Rust registration snippet
    const_lines = []
    register_lines = []
    for snake, effect_id in sorted(converted):
        upper = snake.upper()
        const_lines.append(f'const {upper}_SHADER_SOURCE: &str = include_str!("shaders/{snake}.wgsl");')
        register_lines.append(f'        self.register_shader(context, "effect-{effect_id}", {upper}_SHADER_SOURCE);')

    rust_snippet_path = os.path.join(RUST_EFFECTS_SRC, "generated_registration.txt")
    with open(rust_snippet_path, "w", encoding="utf-8", newline="\n") as f:
        f.write("// === Add these constants to pipeline.rs (after GAUSSIAN_BLUR) ===\n\n")
        f.write("\n".join(const_lines))
        f.write("\n\n// === Add these to register_builtin_shaders() ===\n\n")
        f.write("\n".join(register_lines))
    print(f"\nRust registration snippet: {rust_snippet_path}")

    # Generate TS index additions
    ts_index_path = os.path.join(TS_DIR, "_generated_index.txt")
    with open(ts_index_path, "w", encoding="utf-8", newline="\n") as f:
        f.write("// === Add these imports to definitions/index.ts ===\n\n")
        for effect_id, export_name in sorted(ts_exports):
            f.write(f'import {{ {export_name} }} from "./{effect_id}";\n')
        f.write("\n// === Add these to defaultEffects array ===\n\n")
        for _, export_name in sorted(ts_exports):
            f.write(f"\t{export_name},\n")
    print(f"TS index additions: {ts_index_path}")

    print(f"\nDone! Converted {len(converted)} effects, failed {len(failed)}: {failed}")


if __name__ == "__main__":
    main()
