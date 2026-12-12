# Telemetry parser dependency and local conversion

Container and camera-format parsing uses the unmodified official
`AdrianEddy/telemetry-parser` Git dependency at
`0c14d5e45c7514f08167375989d0814d0e7a2bd2`, fixed in `Cargo.toml` and `Cargo.lock`.
There is no vendored parser or Cargo patch. This revision includes the four
commits after the former fork's `9350bc2` baseline:

- `50bcaa4`: additional Insta360 metadata, offset-v8 calibration and rig handling,
  plus the protobuf per-frame principal-point reset correction;
- `7a9e4c5`: HERO3/HERO4 model and field-of-view detection before generic GPMF;
- `7ab3b3d`: upstream viewer changes, outside the RimeCut product surface;
- `0c14d5e`: protobuf detection before camera-specific detection.

The former bundled implementation originated from
`caozisheng/telemetry-parser` revision
`a44ef1bab3d92063537144b18af5070769f9cde0` (also reachable through merge
`d1099d1b13b20b354d74356acf2ae253b8d28252`). Its changes relative to
`9350bc2e4b57b8c83315c3bcb80ffa0ba91975d4` were reviewed for this separation.

`src/gopro_gps.rs` adapts that fork's `src/gopro/gps.rs` numeric conversion,
including GPS9 heterogeneous values, UTC, scaling, DOP and bounded fix policy.
The related wire regression cases are adapted in `src/gopro_gps_tests.rs`.
These portions retain **MIT OR Apache-2.0** licensing; the original license
texts are in `LICENSE-MIT` and `LICENSE-APACHE`. RimeCut's surrounding integration
retains its existing Apache-2.0 license.

GPS is converted directly into the existing public `GpsPoint` model: m/s,
Unix microseconds, optional DOP and retained unlocked rows. Other upstream
canonical GPS still converts km/h to m/s and has no DOP source. Where a GoPro
packet contains both GPS5 and GPS9, GPS9 supplies the file's GPS track, avoiding
duplicate receiver samples. The raw per-STRM API keeps streams separate.
Upstream tag maps and `Input` are re-exported unchanged; their Rust types and
tag layout are upstream's contract, not a replacement modified `GpsData` API.

DJI panorama calibration is read from upstream `StreamMetadata` by the existing
dual-lens conversion. The legacy clip-metadata input remains accepted by that
conversion, without mutating upstream metadata or reimplementing rig parsing.

The fork's changes to its standalone CLI/viewer are not product dependencies.
The former stable-Rust Cooke and optional Sony XML build fixes are not parser
features to copy into RimeCut: the selected revision builds with the current
toolchain, and RimeCut does not enable the upstream `sony-xml` feature.

When updating the pin, review all upstream parser and tag changes, run this
crate's tests, check the WASM consumer, and compare real GoPro, DJI and Insta360
outputs. Explicitly inspect protobuf precedence and per-frame metadata;
container recognition alone does not establish output compatibility.
