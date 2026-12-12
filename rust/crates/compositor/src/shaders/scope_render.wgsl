struct Params { mask:u32, }
@group(0) @binding(0) var<storage,read> bins:array<u32>;
@group(0) @binding(1) var<storage,read> peaks:array<u32>;
@group(0) @binding(2) var<uniform> params:Params;
@vertex fn vertex_main(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
    let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
    return vec4f(p[i],0,1);
}
fn density(n:u32, peak:u32)->f32 {return sqrt(f32(n)/f32(max(peak,1u)));}
@fragment fn fragment_main(@builtin(position) pos:vec4f)->@location(0) vec4f {
    let tile=u32(pos.x)/320u;
    let x=u32(pos.x)%320u;
    let y=u32(pos.y);
    if (params.mask & (1u<<tile))==0u {return vec4f(0,0,0,1);}
    var color=vec3f(0.015);
    if tile<2u {
        if y%80u==0u || x%80u==0u {color=vec3f(0.12);}
        let level=(319u-y)*255u/319u;
        if tile==0u {
            var c=0u;
            if x>=106u {c=1u;} if x>=213u {c=2u;}
            let start=c*320u/3u;
            let width=(c+1u)*320u/3u-start;
            let local=x-start;
            let lo=(local*320u+width-1u)/width;
            let hi=((local+1u)*320u+width-1u)/width;
            var n=0u;
            for(var sx=lo;sx<hi;sx++){n+=bins[(c*320u+sx)*256u+level];}
            color[c]=max(color[c],density(n,peaks[0]));
        } else {
            for(var c=0u;c<3u;c++){color[c]=max(color[c],density(bins[(c*320u+x)*256u+level],peaks[1]));}
        }
    } else {
        let p=vec2f(f32(x)-160.0,160.0-f32(y));
        let radius=length(p);
        if radius>150.0 {return vec4f(0,0,0,1);}
        if abs(radius-150.0)<1.0 || abs(radius-75.0)<0.7 || abs(radius-37.0)<0.7 || abs(radius-112.0)<0.7 || abs(p.x)<0.6 || abs(p.y)<0.6 {color=vec3f(0.15);}
        // Skin-tone reference ray, upper-left (123 degrees in Cb/Cr plane).
        let skin=vec2f(-0.544639,0.838671);
        if dot(p,skin)>0.0 && abs(p.x*skin.y-p.y*skin.x)<0.7 {color=vec3f(0.32,0.24,0.14);}
        let targets=array<f32,6>(104.0,168.0,241.0,284.0,348.0,61.0);
        for(var i=0u;i<6u;i++){let a=targets[i]*0.01745329252; if abs(length(p-vec2f(cos(a),sin(a))*112.0)-4.0)<0.8 {color=vec3f(0.35);}}
        // Gather all bins whose rounded display coordinate equals this pixel.
        var n=0u;
        let center=vec2i(round(p*128.0/150.0+vec2f(128)));
        for(var dy=-1;dy<=1;dy++){for(var dx=-1;dx<=1;dx++){
            let b=center+vec2i(dx,dy);
            if all(b>=vec2i(0)) && all(b<vec2i(256)) {
                let mapped=vec2i(round(vec2f(160.0+(f32(b.x)-128.0)*150.0/128.0,160.0-(f32(b.y)-128.0)*150.0/128.0)));
                if all(mapped==vec2i(i32(x),i32(y))) {n+=bins[245760u+u32(b.y)*256u+u32(b.x)];}
            }
        }}
        color=max(color,vec3f(0.2,1.0,0.35)*density(n,peaks[2]));
    }
    return vec4f(color,1);
}
