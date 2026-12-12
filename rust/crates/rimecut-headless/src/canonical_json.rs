use serde_json::{Map, Number, Value};

/// Canonical JSON with recursively sorted object keys and
/// JS-normalised numbers (RFC 8785 subset). Integral `f64` values
/// serialise as integers (`1`, not `1.0`) — exactly what JavaScript's
/// `JSON.stringify` prints for the same `Number`. Both hosts hash
/// canonical JSON (revision hash, payloadHash) and compare documents
/// through this codec, so number formatting must agree byte-for-byte.
pub fn canonical_json_string(value: &Value) -> String {
    serde_json::to_string(&canonicalize(value)).unwrap_or_else(|_| "null".into())
}

fn canonicalize(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonicalize).collect()),
        Value::Object(source) => {
            let mut keys: Vec<&String> = source.keys().collect();
            keys.sort();
            let mut target = Map::new();
            for key in keys {
                target.insert(key.clone(), canonicalize(&source[key]));
            }
            Value::Object(target)
        }
        Value::Number(number) => Value::Number(canonical_number(number)),
        other => other.clone(),
    }
}

/// JS `Number` printing: finite integral `f64` within the exact-integer
/// range becomes an integer; everything else round-trips unchanged.
fn canonical_number(number: &Number) -> Number {
    if let Some(float) = number.as_f64() {
        if float.is_finite() && float.fract() == 0.0 && float.abs() < 9_007_199_254_740_992.0 {
            if let Some(int) = Number::from_i128(float as i128) {
                return int;
            }
        }
    }
    number.clone()
}
