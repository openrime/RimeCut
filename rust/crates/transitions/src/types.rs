use std::collections::HashMap;

use effects::UniformValue;

#[derive(Clone, Debug)]
pub struct TransitionPass {
    pub shader: String,
    pub progress: f32,
    pub uniforms: HashMap<String, UniformValue>,
}
