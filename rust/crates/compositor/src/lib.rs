pub mod scope_gpu;
pub use scope_gpu::{ScopeGpuError, ScopeGpuPipeline};
pub mod background;
mod blend_mode;
mod compositor;
mod frame;
pub mod output_camera;
pub mod panorama_seam;
mod program;
pub mod rasterizer;
pub mod recipe;
mod texture_pool;
mod texture_store;

pub use background::rasterize_css_background;
pub use blend_mode::BlendMode;
pub use compositor::{
    Compositor, CompositorError, PresentEncodeError, RenderFrameOptions, ScopeTap,
};
pub use frame::{
    CanvasClearDescriptor, CanvasTextureDescriptor, FrameDescriptor, FrameItemDescriptor,
    GlobeDescriptor, GlobeInspectorDescriptor, LayerDescriptor, LayerMaskDescriptor,
    MotionGaugeDescriptor, QuadTransformDescriptor, SourceOrientationFrame, TransitionDescriptor,
};
pub use program::{PendingReadback, ProgramPassSubmission, ProgramResources};
pub use rasterizer::{
    GraphicRasterRecipe, MaskMatte, MaskRasterPoint, MaskRasterRecipe, MaskRasterText,
    MaskRasterTransform, RasterizerFont, TextRasterRecipe, TextureRasterizer,
};
pub use recipe::{
    MaskShapeGeometry, TextRecipe, TextRecipeEligibility, TextRecipeKind, TextureRecipe,
    css_font_string, mask_shape_geometry, parse_linear_gradient, text_recipe_supports_native,
};
