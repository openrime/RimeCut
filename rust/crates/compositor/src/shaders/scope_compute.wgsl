struct Params { mask: u32, }
@group(0) @binding(0) var<storage, read_write> bins: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read_write> peaks: array<atomic<u32>>;
@group(0) @binding(2) var<uniform> params: Params;
@group(1) @binding(0) var input: texture_2d<f32>;

@compute @workgroup_size(8,8)
fn accumulate(@builtin(global_invocation_id) id: vec3u) {
    let size = textureDimensions(input);
    if any(id.xy >= size) { return; }
    let rgb = vec3i(round(textureLoad(input, vec2i(id.xy), 0).rgb * 255.0));
    let x = id.x * 320u / size.x;
    if (params.mask & 3u) != 0u {
        for (var c=0u; c<3u; c++) {
            atomicAdd(&bins[(c*320u+x)*256u+u32(rgb[c])],1u);
        }
    }
    if (params.mask & 4u) != 0u {
        // oximedia-scopes 0.2.0 simd_convert::coeff601, signed rounding then bias.
        let cb = clamp(((-5529*rgb.r-10855*rgb.g+16384*rgb.b)+16384)>>15u, -128,127)+128;
        let cr = clamp(((16384*rgb.r-13717*rgb.g-2664*rgb.b)+16384)>>15u, -128,127)+128;
        atomicAdd(&bins[245760u+u32(cr)*256u+u32(cb)],1u);
    }
}
// Each base bin participates once; Parade gathers the exact inverse of
// floor(source_x * channel_width / 320), including the 106/107/107 remainder.
@compute @workgroup_size(64)
fn reduce(@builtin(global_invocation_id) id: vec3u) {
    let i=id.x;
    if i<245760u {
        let n=atomicLoad(&bins[i]);
        if (params.mask & 2u)!=0u { atomicMax(&peaks[1],n); }
        let c=i/81920u;
        let x=(i/256u)%320u;
        let level=i%256u;
        let start=c*320u/3u;
        let width=(c+1u)*320u/3u-start;
        if x<width && (params.mask & 1u)!=0u {
            var total=0u;
            let lo=(x*320u+width-1u)/width;
            let hi=((x+1u)*320u+width-1u)/width;
            for(var sx=lo; sx<hi; sx++) { total+=atomicLoad(&bins[(c*320u+sx)*256u+level]); }
            atomicMax(&peaks[0],total);
        }
    }
    if i<65536u && (params.mask & 4u)!=0u { atomicMax(&peaks[2],atomicLoad(&bins[245760u+i])); }
}
