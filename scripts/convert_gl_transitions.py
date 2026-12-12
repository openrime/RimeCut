#!/usr/bin/env python3
"""Convert gl-transitions GLSL to WGSL for rimecut transitions crate.

Usage: python convert_gl_transitions.py
"""

import os
import re
import sys
import json

GLSL_DIR = r"C:\Users\zisheng\Documents\cao\00_code\github\gl-transitions\transitions"
WGSL_DIR = r"C:\Users\zisheng\Documents\cao\00_code\gitlab\gridflow\tool\rimecut\rust\crates\transitions\src\shaders"
RUST_PIPELINE = r"C:\Users\zisheng\Documents\cao\00_code\gitlab\gridflow\tool\rimecut\rust\crates\transitions\src\pipeline.rs"
TS_DIR = r"C:\Users\zisheng\Documents\cao\00_code\gitlab\gridflow\tool\rimecut\apps\web\src\lib\transitions\definitions"

SKIP = {
    "fade.glsl", "wipeLeft.glsl", "directionalwipe.glsl",
    "circleopen.glsl", "CrossZoom.glsl",
    "displacement.glsl", "luma.glsl", "coord-from-in.glsl",
}

WGSL_BOILERPLATE = """struct TransitionUniforms {{
    resolution: vec2f,
    progress: f32,
    ratio: f32,
    params: array<f32, 8>,
}}

struct VertexOutput {{
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
}}

@group(0) @binding(0) var<uniform> u: TransitionUniforms;
@group(1) @binding(0) var from_tex: texture_2d<f32>;
@group(1) @binding(1) var to_tex: texture_2d<f32>;
@group(1) @binding(2) var tex_sampler: sampler;

fn getFromColor(uv: vec2f) -> vec4f {{
    return textureSample(from_tex, tex_sampler, uv);
}}

fn getToColor(uv: vec2f) -> vec4f {{
    return textureSample(to_tex, tex_sampler, uv);
}}
"""


def filename_to_snake(name):
    name = name.replace(".glsl", "")
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
    s = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1_\2", s)
    s = s.replace("-", "_").lower()
    return s


def snake_to_kebab(s):
    return s.replace("_", "-")


def snake_to_upper(s):
    return s.upper()


def parse_metadata(content):
    author, license_info = "", "MIT"
    for line in content.split("\n"):
        if "Author:" in line:
            author = line.split("Author:")[-1].strip()
        elif "License:" in line:
            license_info = line.split("License:")[-1].strip()
    return author, license_info


def parse_uniforms(content):
    uniforms = []
    for line in content.split("\n"):
        line = line.strip()
        if not line.startswith("uniform "):
            continue
        # uniform type name; // = default
        m = re.match(r"uniform\s+(\w+)\s+(\w+)\s*;\s*//\s*=?\s*(.*)", line)
        if not m:
            # uniform type name /* = default */;
            m2 = re.match(r"uniform\s+(\w+)\s+(\w+)\s*/\*\s*=?\s*(.*?)\s*\*/\s*;?", line)
            if m2:
                m = m2
        if m:
            utype, uname, udefault = m.group(1).strip(), m.group(2).strip(), m.group(3).strip()
            uniforms.append({"type": utype, "name": uname, "default": udefault})
        else:
            # uniform with no default
            m3 = re.match(r"uniform\s+(\w+)\s+(\w+)\s*;", line)
            if m3:
                uniforms.append({"type": m3.group(1).strip(), "name": m3.group(2).strip(), "default": ""})
    return uniforms


def extract_code_body(content):
    """Extract everything that's not author/license comments or uniform declarations."""
    lines = content.split("\n")
    code_lines = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("// Author:") or stripped.startswith("// License:"):
            continue
        if stripped.startswith("uniform "):
            continue
        # Skip #ifdef GL_ES blocks
        if stripped.startswith("#ifdef") or stripped.startswith("#endif") or stripped.startswith("precision "):
            continue
        code_lines.append(line)
    return "\n".join(code_lines)


def build_params_comment(uniforms):
    if not uniforms:
        return ""
    lines = ["// Params mapping (sorted alphabetically):"]
    sorted_u = sorted(uniforms, key=lambda u: u["name"])
    idx = 0
    for u in sorted_u:
        utype = u["type"]
        slots = 4 if utype == "vec4" else 3 if utype == "vec3" else 2 if utype in ("vec2", "ivec2") else 1
        default_str = f" (default: {u['default']})" if u["default"] else ""
        if slots == 1:
            lines.append(f"// u.params[{idx}] = {u['name']}{default_str}")
        else:
            lines.append(f"// u.params[{idx}..{idx+slots-1}] = {u['name']}{default_str}")
        idx += slots
        if idx > 8:
            lines.append("// WARNING: More than 8 param slots needed!")
    return "\n".join(lines)


def _move_toplevel_vars_into_fragment(code):
    """Move top-level runtime var declarations into fragment_main.

    WGSL only allows const declarations at module scope. Lines like
    `var x: f32 = u.params[0];` must be inside a function.
    Also moves bare expression statements (e.g. `f32 cylinderAngle = 2.0 * ...;`)
    that reference uniforms.
    """
    lines = code.split("\n")
    brace_depth = 0
    toplevel_vars = []
    kept_lines = []
    fragment_main_idx = None

    for i, line in enumerate(lines):
        stripped = line.strip()

        # Track brace depth to know if we're at module scope
        brace_depth += stripped.count("{") - stripped.count("}")

        # Are we at module scope (before entering any function)?
        at_module_scope = (brace_depth == 0) or (
            brace_depth == 1 and "{" in stripped and ("fn " in stripped or "@fragment" in stripped)
        )

        # Detect the fragment_main insertion point
        if "let " in stripped and "input.uv" in stripped and fragment_main_idx is None:
            fragment_main_idx = len(kept_lines)
            kept_lines.append(line)
            continue

        # At module scope, check if this is a runtime var or expression
        if brace_depth == 0 and stripped and not stripped.startswith("//"):
            is_runtime_toplevel = False

            # var x: f32 = ... referencing u.params/u.progress/u.ratio
            if stripped.startswith("var ") and ("u.params" in stripped or "u.progress" in stripped or "u.ratio" in stripped):
                is_runtime_toplevel = True

            # f32 x = ... (unconverted var decl referencing uniforms)
            if re.match(r"^(f32|i32|vec\df|mat\dx\df)\s+\w+\s*=", stripped) and ("u.params" in stripped or "u.progress" in stripped or "u.ratio" in stripped):
                is_runtime_toplevel = True
                # Convert to var decl
                line = re.sub(r"^(\s*)(f32|i32|vec2f|vec3f|vec4f|mat2x2f|mat3x3f)\s+(\w+)\s*=", r"\1var \3: \2 =", line)

            # var x: type = <expr> where expr references a previously-moved var
            # (e.g. `var cylinderCenter: f32 = amount;` after `amount` was already moved)
            if stripped.startswith("var ") and not is_runtime_toplevel:
                # Check if it references any previously-moved variable
                for prev_line in toplevel_vars:
                    prev_m = re.match(r"\s*var\s+(\w+)", prev_line)
                    if prev_m:
                        prev_name = prev_m.group(1)
                        if re.search(r"\b" + re.escape(prev_name) + r"\b", stripped.split("=", 1)[-1] if "=" in stripped else ""):
                            is_runtime_toplevel = True
                            break

            if is_runtime_toplevel:
                toplevel_vars.append("    " + stripped)
                continue

        kept_lines.append(line)

    # Insert collected vars into fragment_main
    if toplevel_vars and fragment_main_idx is not None:
        for j, var_line in enumerate(toplevel_vars):
            kept_lines.insert(fragment_main_idx + 1 + j, var_line)

    return "\n".join(kept_lines)


def convert_glsl_to_wgsl(code, uniforms):
    """Convert GLSL code body to WGSL."""
    c = code

    # Remove lines that are only comments about the transition (keep inline comments)
    # Remove empty leading/trailing lines
    c = c.strip()

    # --- Preprocessor ---
    # #define NAME VALUE -> const NAME: TYPE = VALUE;
    def replace_define(m):
        name = m.group(1)
        val = m.group(2).strip()
        if "." in val or "e" in val.lower():
            return f"const {name}: f32 = {val};"
        else:
            try:
                int(val)
                return f"const {name}: i32 = {val};"
            except ValueError:
                return f"const {name}: f32 = {val};"
    c = re.sub(r"#define\s+(\w+)\s+(.+)", replace_define, c)

    # --- Uniform replacement ---
    # Sort uniforms alphabetically to match param packing
    sorted_uniforms = sorted(uniforms, key=lambda u: u["name"])
    param_idx = 0
    param_map = {}
    for u in sorted_uniforms:
        utype = u["type"]
        uname = u["name"]
        if utype == "float":
            param_map[uname] = (f"u.params[{param_idx}]", "f32", 1)
            param_idx += 1
        elif utype == "int":
            param_map[uname] = (f"i32(u.params[{param_idx}])", "i32", 1)
            param_idx += 1
        elif utype == "bool":
            param_map[uname] = (f"(u.params[{param_idx}] > 0.5)", "bool", 1)
            param_idx += 1
        elif utype == "vec2":
            param_map[uname] = (f"vec2f(u.params[{param_idx}], u.params[{param_idx+1}])", "vec2f", 2)
            param_idx += 2
        elif utype == "ivec2":
            param_map[uname] = (f"vec2i(i32(u.params[{param_idx}]), i32(u.params[{param_idx+1}]))", "vec2i", 2)
            param_idx += 2
        elif utype == "vec3":
            param_map[uname] = (f"vec3f(u.params[{param_idx}], u.params[{param_idx+1}], u.params[{param_idx+2}])", "vec3f", 3)
            param_idx += 3
        elif utype == "vec4":
            param_map[uname] = (f"vec4f(u.params[{param_idx}], u.params[{param_idx+1}], u.params[{param_idx+2}], u.params[{param_idx+3}])", "vec4f", 4)
            param_idx += 4

    # --- Type conversions ---
    # Order matters: do longer patterns first

    # mat types
    c = re.sub(r"\bmat4\b", "mat4x4f", c)
    c = re.sub(r"\bmat3\b", "mat3x3f", c)
    c = re.sub(r"\bmat2\b", "mat2x2f", c)

    # ivec types
    c = re.sub(r"\bivec4\b", "vec4i", c)
    c = re.sub(r"\bivec3\b", "vec3i", c)
    c = re.sub(r"\bivec2\b", "vec2i", c)

    # bvec types
    c = re.sub(r"\bbvec4\b", "vec4<bool>", c)
    c = re.sub(r"\bbvec3\b", "vec3<bool>", c)
    c = re.sub(r"\bbvec2\b", "vec2<bool>", c)

    # vec types (but not inside already-converted names)
    c = re.sub(r"\bvec4\b(?!f|i|<)", "vec4f", c)
    c = re.sub(r"\bvec3\b(?!f|i|<)", "vec3f", c)
    c = re.sub(r"\bvec2\b(?!f|i|<)", "vec2f", c)

    # Scalar types: float -> f32, int -> i32 (as type names, not just casts)
    c = re.sub(r"\bfloat\b", "f32", c)
    c = re.sub(r"\bint\b(?!erface|ernal|o\b)", "i32", c)

    # --- Built-in function conversions ---
    # mod(a, b) for floats -> glsl_mod(a, b) -- WGSL % is remainder, not modulo
    # We'll add a helper function
    needs_glsl_mod = "mod(" in c
    c = re.sub(r"\bmod\s*\(", "glsl_mod(", c)

    # atan(y, x) -> atan2(y, x) (two-arg version)
    # atan(x) stays as atan(x) in WGSL
    # We need to be careful: atan with 2 args -> atan2, with 1 arg -> atan
    # Simple heuristic: replace atan( and let WGSL figure it out
    # Actually WGSL uses atan2(y,x) for two-arg and atan(x) for one-arg - same as GLSL
    # But GLSL atan(y,x) maps to WGSL atan2(y,x)
    # We need to count args... let's use a simple regex that's good enough
    c = re.sub(r"\batan\s*\(\s*([^,)]+)\s*,\s*([^)]+)\s*\)", r"atan2(\1, \2)", c)

    # fract() -> fract() (same in WGSL)
    # step() -> step() (same)
    # smoothstep() -> smoothstep() (same)
    # mix() -> mix() (same)
    # clamp() -> clamp() (same)
    # length() -> length() (same)
    # distance() -> distance() (same)
    # normalize() -> normalize() (same)
    # dot() -> dot() (same)
    # cross() -> cross() (same)
    # reflect() -> reflect() (same)
    # floor() -> floor() (same)
    # ceil() -> ceil() (same)
    # abs() -> abs() (same)
    # sign() -> sign() (same)
    # sin() -> sin() (same)
    # cos() -> cos() (same)
    # tan() -> tan() (same)
    # pow() -> pow() (same)
    # sqrt() -> sqrt() (same)
    # min() -> min() (same)
    # max() -> max() (same)
    # exp() -> exp() (same)
    # log() -> log() (same)

    # lessThan(a, b) -> (a < b) -- returns component-wise bool vector
    c = re.sub(r"\ball\s*\(\s*lessThan\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)\s*\)", r"all(\1 < \2)", c)
    c = re.sub(r"\blessThan\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)", r"(\1 < \2)", c)
    c = re.sub(r"\ball\s*\(\s*greaterThan\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)\s*\)", r"all(\1 > \2)", c)
    c = re.sub(r"\bgreaterThan\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)", r"(\1 > \2)", c)

    # --- Variable declarations ---
    # const float x = ...; -> const x: f32 = ...;
    c = re.sub(r"\bconst\s+f32\s+(\w+)\s*=", r"const \1: f32 =", c)
    c = re.sub(r"\bconst\s+i32\s+(\w+)\s*=", r"const \1: i32 =", c)
    c = re.sub(r"\bconst\s+vec2f\s+(\w+)\s*=", r"const \1: vec2f =", c)
    c = re.sub(r"\bconst\s+vec3f\s+(\w+)\s*=", r"const \1: vec3f =", c)
    c = re.sub(r"\bconst\s+vec4f\s+(\w+)\s*=", r"const \1: vec4f =", c)
    c = re.sub(r"\bconst\s+mat2x2f\s+(\w+)\s*=", r"const \1: mat2x2f =", c)
    c = re.sub(r"\bconst\s+mat3x3f\s+(\w+)\s*=", r"const \1: mat3x3f =", c)
    c = re.sub(r"\bconst\s+bool\s+(\w+)\s*=", r"const \1: bool =", c)

    # float x = ...; -> var x: f32 = ...;  (but not inside for loops, not const, not function params)
    # This is tricky - we need to handle it line by line
    lines = c.split("\n")
    new_lines = []
    for line in lines:
        stripped = line.strip()
        # Skip if it's a const declaration (already handled)
        if stripped.startswith("const "):
            new_lines.append(line)
            continue
        # Skip if inside a for() header - handle separately
        if "for" in stripped and "(" in stripped:
            new_lines.append(line)
            continue

        # Replace standalone variable declarations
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

        # float x; (declaration without init)
        line = re.sub(r"^(\s*)f32\s+(\w+)\s*;", r"\1var \2: f32;", line)
        line = re.sub(r"^(\s*)i32\s+(\w+)\s*;", r"\1var \2: i32;", line)
        line = re.sub(r"^(\s*)bool\s+(\w+)\s*;", r"\1var \2: bool;", line)
        line = re.sub(r"^(\s*)vec2f\s+(\w+)\s*;", r"\1var \2: vec2f;", line)
        line = re.sub(r"^(\s*)vec3f\s+(\w+)\s*;", r"\1var \2: vec3f;", line)
        line = re.sub(r"^(\s*)vec4f\s+(\w+)\s*;", r"\1var \2: vec4f;", line)

        # Multi-var declarations: float x, y; or vec2 pfr, pto = vec2(-1.);
        # These are rare enough to handle later

        new_lines.append(line)
    c = "\n".join(new_lines)

    # --- For loop conversion ---
    # for (int i = 0; i < N; i++) -> for (var i: i32 = 0; i < N; i++)
    c = re.sub(r"for\s*\(\s*i32\s+(\w+)\s*=\s*(\d+)\s*;", r"for (var \1: i32 = \2;", c)
    # for (float x = ...; -> for (var x: f32 = ...;
    c = re.sub(r"for\s*\(\s*f32\s+(\w+)\s*=\s*([^;]+);", r"for (var \1: f32 = \2;", c)

    # i++ -> i = i + 1  (WGSL has no ++ operator... actually it does in newer versions)
    # Actually WGSL does support i++ now, leave as-is
    # But let's convert i++ to i++ (it's the same)

    # --- Function declaration conversion ---
    # vec4 transition(vec2 uv) { -> fn transition(uv: vec2f) -> vec4f {
    # float foo(vec2 p, float t) { -> fn foo(p: vec2f, t: f32) -> f32 {
    # bool inBounds(vec2 p) { -> fn inBounds(p: vec2f) -> bool {
    # void foo() { -> fn foo() {

    def convert_func_decl(m):
        ret_type = m.group(1)
        fname = m.group(2)
        params_str = m.group(3)

        # Convert return type
        ret_map = {
            "vec4f": "vec4f", "vec3f": "vec3f", "vec2f": "vec2f",
            "f32": "f32", "i32": "i32", "bool": "bool",
            "void": None, "mat2x2f": "mat2x2f", "mat3x3f": "mat3x3f",
        }
        wgsl_ret = ret_map.get(ret_type, ret_type)

        # Convert params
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
                    # Handle array params like float arr[N]
                    array_match = re.match(r"(\w+)\[(\w+)\]", pname)
                    if array_match:
                        pname = array_match.group(1)
                        arr_size = array_match.group(2)
                        wgsl_params.append(f"{pname}: array<{ptype}, {arr_size}>")
                    else:
                        wgsl_params.append(f"{pname}: {ptype}")
                else:
                    wgsl_params.append(p)

        params_joined = ", ".join(wgsl_params)
        if wgsl_ret:
            return f"fn {fname}({params_joined}) -> {wgsl_ret} {{"
        else:
            return f"fn {fname}({params_joined}) {{"

    # Match function declarations (handling multiline isn't needed for gl-transitions)
    c = re.sub(
        r"\b(vec4f|vec3f|vec2f|f32|i32|bool|void|mat2x2f|mat3x3f)\s+(\w+)\s*\(([^)]*)\)\s*\{",
        convert_func_decl, c
    )

    # --- Convert transition function to fragment_main ---
    # fn transition(uv: vec2f) -> vec4f { ... }
    # becomes @fragment fn fragment_main(input: VertexOutput) -> @location(0) vec4f { let uv = input.uv; ... }
    # We need to handle different param names (uv, p, UV, op, etc.)

    def convert_transition_to_fragment(m):
        param_name = "uv"
        params = m.group(1) if m.group(1) else ""
        if params.strip():
            parts = params.strip().split(":")
            if len(parts) >= 1:
                param_name = parts[0].strip()
        return f"@fragment\nfn fragment_main(input: VertexOutput) -> @location(0) vec4f {{\n    let {param_name} = input.uv;"

    c = re.sub(
        r"fn transition\(([^)]*)\)\s*->\s*vec4f\s*\{",
        convert_transition_to_fragment, c
    )

    # --- Replace uniform names with u.params[N] ---
    # Must be done carefully to avoid replacing inside other identifiers
    for uname, (replacement, wtype, slots) in param_map.items():
        c = re.sub(rf"\b{re.escape(uname)}\b", replacement, c)

    # --- Replace progress and ratio ---
    c = re.sub(r"\bprogress\b", "u.progress", c)
    # ratio is already u.ratio in the uniform buffer
    # but gl-transitions doesn't use "ratio" - they compute it from resolution
    # Actually check: some use ratio directly... leave for now

    # --- Ternary operator conversion ---
    # a ? b : c -> select(c, b, a)
    # This is complex because ternaries can be nested and span expressions
    # Simple approach: handle single-line cases
    def convert_ternary(text):
        # Find ternary patterns - this is a simplified approach
        max_iterations = 50
        for _ in range(max_iterations):
            # Match innermost ternary (no nested ? inside condition or branches)
            # Pattern: expr ? expr : expr
            m = re.search(r"""
                (\([^()?:]*\)|[^()?:,;\s]+(?:\([^)]*\))?(?:\.[xyzwrgba]+)?)  # condition (group 1)
                \s*\?\s*
                (\([^()?:]*\)|[^()?:,;]+(?:\([^)]*\))?)  # true branch (group 2)
                \s*:\s*
                (\([^()?:]*\)|[^()?:,;]+(?:\([^)]*\))?)  # false branch (group 3)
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

    # --- Move top-level runtime vars into fragment_main ---
    # WGSL doesn't allow runtime expressions at module scope.
    # Detect var/expression lines at top level (not inside any function) that
    # reference uniforms (u.params, u.progress, u.ratio) and move them into
    # fragment_main right after `let uv = input.uv;`
    c = _move_toplevel_vars_into_fragment(c)

    # --- Fix .0 literals that WGSL might not like ---
    # 1. -> 1.0 (add trailing zero)
    c = re.sub(r"(\d+)\.\s*(?=[^0-9])", r"\1.0", c)
    # .5 -> 0.5 (add leading zero)
    c = re.sub(r"(?<![0-9])\.(\d)", r"0.\1", c)

    # --- Add glsl_mod helper if needed ---
    mod_helper = ""
    if needs_glsl_mod:
        mod_helper = """
fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn glsl_mod2(x: vec2f, y: vec2f) -> vec2f {
    return x - y * floor(x / y);
}
"""

    return mod_helper, c


def generate_wgsl(glsl_filename, content):
    """Generate a complete WGSL file from GLSL content."""
    author, license_info = parse_metadata(content)
    uniforms = parse_uniforms(content)
    code_body = extract_code_body(content)

    params_comment = build_params_comment(uniforms)
    header = f"// Ported from gl-transitions/{glsl_filename}\n"
    if author:
        header += f"// Author: {author}\n"
    header += f"// License: {license_info}\n\n"

    boilerplate = WGSL_BOILERPLATE.format()

    mod_helper, converted_code = convert_glsl_to_wgsl(code_body, uniforms)

    # Clean up excessive blank lines
    full = header + boilerplate
    if params_comment:
        full += params_comment + "\n\n"
    if mod_helper:
        full += mod_helper + "\n"
    full += converted_code.strip() + "\n"

    # Clean up multiple blank lines
    full = re.sub(r"\n{3,}", "\n\n", full)

    return full


def generate_rust_registration(transitions):
    """Generate Rust code for pipeline.rs."""
    const_lines = []
    register_lines = []
    for snake, kebab in sorted(transitions):
        upper = snake.upper()
        const_lines.append(f'const {upper}_SHADER_SOURCE: &str = include_str!("shaders/{snake}.wgsl");')
        register_lines.append(f'        self.register_shader(context, "transition-{kebab}", {upper}_SHADER_SOURCE);')

    return "\n".join(const_lines), "\n".join(register_lines)


def generate_ts_definition(snake_name, kebab_name, display_name, uniforms, glsl_filename):
    """Generate TypeScript transition definition."""
    shader_id = f"transition-{kebab_name}"

    # Build params array
    params_ts = []
    build_uniforms_entries = []
    sorted_u = sorted(uniforms, key=lambda u: u["name"])

    for u in sorted_u:
        uname = u["name"]
        utype = u["type"]
        default = u["default"]

        if utype in ("float", "int"):
            try:
                def_val = float(default) if default else 0.0
            except:
                def_val = 0.0
            params_ts.append(f"""\t\t{{
\t\t\tkey: "{uname}",
\t\t\tlabel: "{uname}",
\t\t\ttype: "number",
\t\t\tdefault: {def_val},
\t\t\tmin: -10,
\t\t\tmax: 10,
\t\t\tstep: 0.01,
\t\t}}""")
            build_uniforms_entries.append(f'\t\t\t{uname}: transitionParams.{uname} as number')

        elif utype == "bool":
            def_val = "true" if default and "true" in default.lower() else "false"
            params_ts.append(f"""\t\t{{
\t\t\tkey: "{uname}",
\t\t\tlabel: "{uname}",
\t\t\ttype: "number",
\t\t\tdefault: {"1.0" if def_val == "true" else "0.0"},
\t\t\tmin: 0,
\t\t\tmax: 1,
\t\t\tstep: 1,
\t\t}}""")
            build_uniforms_entries.append(f'\t\t\t{uname}: transitionParams.{uname} as number')

        elif utype in ("vec2", "ivec2"):
            # Parse default vec2(x, y)
            vals = re.findall(r"[-\d.]+", default) if default else ["0", "0"]
            for i, comp in enumerate(["X", "Y"]):
                key = f"{uname}{comp}"
                val = float(vals[i]) if i < len(vals) else 0.0
                params_ts.append(f"""\t\t{{
\t\t\tkey: "{key}",
\t\t\tlabel: "{uname} {comp}",
\t\t\ttype: "number",
\t\t\tdefault: {val},
\t\t\tmin: -10,
\t\t\tmax: 10,
\t\t\tstep: 0.1,
\t\t}}""")
                build_uniforms_entries.append(f'\t\t\t{key}: transitionParams.{key} as number')

        elif utype == "vec3":
            vals = re.findall(r"[-\d.]+", default) if default else ["0", "0", "0"]
            for i, comp in enumerate(["X", "Y", "Z"]):
                key = f"{uname}{comp}"
                val = float(vals[i]) if i < len(vals) else 0.0
                params_ts.append(f"""\t\t{{
\t\t\tkey: "{key}",
\t\t\tlabel: "{uname} {comp}",
\t\t\ttype: "number",
\t\t\tdefault: {val},
\t\t\tmin: -1,
\t\t\tmax: 1,
\t\t\tstep: 0.01,
\t\t}}""")
                build_uniforms_entries.append(f'\t\t\t{key}: transitionParams.{key} as number')

        elif utype == "vec4":
            vals = re.findall(r"[-\d.]+", default) if default else ["0", "0", "0", "1"]
            for i, comp in enumerate(["X", "Y", "Z", "W"]):
                key = f"{uname}{comp}"
                val = float(vals[i]) if i < len(vals) else 0.0
                params_ts.append(f"""\t\t{{
\t\t\tkey: "{key}",
\t\t\tlabel: "{uname} {comp}",
\t\t\ttype: "number",
\t\t\tdefault: {val},
\t\t\tmin: -1,
\t\t\tmax: 1,
\t\t\tstep: 0.01,
\t\t}}""")
                build_uniforms_entries.append(f'\t\t\t{key}: transitionParams.{key} as number')

    # CamelCase for export name
    camel = "".join(w.capitalize() for w in snake_name.split("_"))
    camel = camel[0].lower() + camel[1:]
    export_name = f"{camel}TransitionDefinition"

    params_str = ",\n".join(params_ts) if params_ts else ""

    # Keywords from name
    keywords = [w for w in snake_name.split("_") if len(w) > 2]

    renderer_block = f'\t\tshader: "{shader_id}"'
    if build_uniforms_entries:
        build_uniforms_str = ",\n".join(build_uniforms_entries)
        renderer_block += f""",
\t\tbuildUniforms: ({{ transitionParams }}) => ({{
{build_uniforms_str},
\t\t}})"""

    ts = f"""import type {{ TransitionDefinition }} from "../types";

export const {export_name}: TransitionDefinition = {{
\ttype: "{shader_id}",
\tname: "{display_name}",
\tcategory: "gl-transitions",
\tkeywords: {json.dumps(keywords)},
\tparams: [
{params_str}
\t],
\trenderer: {{
{renderer_block},
\t}},
}};
"""
    return ts, export_name


def make_display_name(snake_name):
    """Convert snake_case to Display Name."""
    words = snake_name.split("_")
    return " ".join(w.capitalize() for w in words)


def main():
    pass

    if not os.path.exists(GLSL_DIR):
        print(f"Error: GLSL dir not found: {GLSL_DIR}")
        sys.exit(1)

    os.makedirs(WGSL_DIR, exist_ok=True)
    os.makedirs(TS_DIR, exist_ok=True)

    glsl_files = sorted([f for f in os.listdir(GLSL_DIR) if f.endswith(".glsl")])
    transitions = []
    ts_exports = []
    skipped = []

    for glsl_file in glsl_files:
        if glsl_file in SKIP:
            skipped.append(glsl_file)
            continue

        snake = filename_to_snake(glsl_file)
        kebab = snake_to_kebab(snake)
        wgsl_path = os.path.join(WGSL_DIR, f"{snake}.wgsl")
        ts_path = os.path.join(TS_DIR, f"{kebab}.ts")

        glsl_path = os.path.join(GLSL_DIR, glsl_file)
        with open(glsl_path, "r", encoding="utf-8") as f:
            content = f.read()

        # Generate WGSL
        try:
            wgsl = generate_wgsl(glsl_file, content)
            with open(wgsl_path, "w", encoding="utf-8", newline="\n") as f:
                f.write(wgsl)
            print(f"  OK: {glsl_file} -> {snake}.wgsl")
        except Exception as e:
            print(f"  FAIL: {glsl_file} -> {e}")
            continue

        # Generate TS
        uniforms = parse_uniforms(content)
        display_name = make_display_name(snake)
        try:
            ts_content, export_name = generate_ts_definition(
                snake, kebab, display_name, uniforms, glsl_file
            )
            with open(ts_path, "w", encoding="utf-8", newline="\n") as f:
                f.write(ts_content)
        except Exception as e:
            print(f"  TS FAIL: {glsl_file} -> {e}")
            export_name = None

        transitions.append((snake, kebab))
        if export_name:
            ts_exports.append((kebab, export_name))

    # Generate Rust code snippet
    const_code, register_code = generate_rust_registration(transitions)
    rust_snippet_path = os.path.join(os.path.dirname(WGSL_DIR), "generated_registration.txt")
    with open(rust_snippet_path, "w", encoding="utf-8", newline="\n") as f:
        f.write("// === Add these constants to pipeline.rs (after existing ones) ===\n\n")
        f.write(const_code)
        f.write("\n\n// === Add these to register_builtin_shaders() ===\n\n")
        f.write(register_code)
    print(f"\nRust registration snippet: {rust_snippet_path}")

    # Generate TS index additions
    ts_index_path = os.path.join(TS_DIR, "_generated_index.txt")
    with open(ts_index_path, "w", encoding="utf-8", newline="\n") as f:
        f.write("// === Add these imports ===\n\n")
        for kebab, export_name in sorted(ts_exports):
            f.write(f'import {{ {export_name} }} from "./{kebab}";\n')
        f.write("\n// === Add these to defaultTransitions array ===\n\n")
        for _, export_name in sorted(ts_exports):
            f.write(f"    {export_name},\n")
    print(f"TS index additions: {ts_index_path}")

    print(f"\nDone! Converted {len(transitions)} transitions, skipped {len(skipped)}: {skipped}")


if __name__ == "__main__":
    main()
