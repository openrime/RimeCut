use serde::{Deserialize, Serialize};

pub const NN_INFERENCE_CAPABILITY: &str = "runtime.nn.inference/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DType {
    F32,
    I32,
    I64,
    U8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TensorSpec {
    pub name: String,
    pub dtype: DType,
    pub dimensions: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelContract {
    pub model_id: String,
    pub model_version: String,
    pub inputs: Vec<TensorSpec>,
    pub outputs: Vec<TensorSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCompatibility {
    pub runtime: String,
    pub platform: String,
    pub input_contract: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_provider_neutral_model_contract() {
        let contract = ModelContract {
            model_id: "rimeflow-yolov8n".into(),
            model_version: "onnx-opset17".into(),
            inputs: vec![TensorSpec {
                name: "images".into(),
                dtype: DType::F32,
                dimensions: vec![1, 3, 640, 640],
            }],
            outputs: vec![],
        };
        let value = serde_json::to_value(contract).expect("contract serializes");
        assert_eq!(value["inputs"][0]["dtype"], "f32");
        assert_eq!(NN_INFERENCE_CAPABILITY, "runtime.nn.inference/v1");
    }
}
