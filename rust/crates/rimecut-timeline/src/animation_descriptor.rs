//! Portable, data-only animation targets. Storage keys are literal, never object paths.

use serde_json::{Map, Number, Value};

#[derive(Clone, Debug)]
enum Selector {
    Element {
        element_type: String,
        param_key: String,
    },
    Graphic {
        element_type: String,
        param_key: String,
        definition_id: String,
    },
    Effect {
        element_type: String,
        param_key: String,
        instance_id: String,
        definition_id: String,
    },
    Mask {
        element_type: String,
        param_key: String,
        instance_id: String,
        definition_id: String,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ValueSpec {
    Number {
        default: f64,
        step: f64,
        /// Opt-in exact-f64 mode. Panels/tools leave this false and keep the
        /// required `step` snapping contract.
        continuous: bool,
        min: Option<f64>,
        max: Option<f64>,
    },
    Boolean {
        default: bool,
    },
    Select {
        default: String,
        options: Vec<String>,
    },
    Text {
        default: String,
    },
    Font {
        default: String,
    },
    File {
        default: String,
    },
    Color {
        default: String,
    },
}

impl TryFrom<Value> for ValueSpec {
    type Error = String;
    fn try_from(value: Value) -> Result<Self, Self::Error> {
        parse_value_spec(&value)
    }
}
impl<'de> serde::Deserialize<'de> for ValueSpec {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = <Value as serde::Deserialize>::deserialize(deserializer)?;
        parse_value_spec(&value).map_err(serde::de::Error::custom)
    }
}

impl serde::Serialize for ValueSpec {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        let mut object = Map::new();
        match self {
            Self::Number {
                default,
                step,
                continuous,
                min,
                max,
            } => {
                object.insert("type".into(), Value::String("number".into()));
                object.insert(
                    "defaultValue".into(),
                    number_value(*default).map_err(serde::ser::Error::custom)?,
                );
                object.insert(
                    "step".into(),
                    number_value(*step).map_err(serde::ser::Error::custom)?,
                );
                if *continuous {
                    object.insert("precision".into(), Value::String("continuous".into()));
                }
                if let Some(min) = min {
                    object.insert(
                        "min".into(),
                        number_value(*min).map_err(serde::ser::Error::custom)?,
                    );
                }
                if let Some(max) = max {
                    object.insert(
                        "max".into(),
                        number_value(*max).map_err(serde::ser::Error::custom)?,
                    );
                }
            }
            Self::Boolean { default } => {
                object.insert("type".into(), Value::String("boolean".into()));
                object.insert("defaultValue".into(), Value::Bool(*default));
            }
            Self::Select { default, options } => {
                object.insert("type".into(), Value::String("select".into()));
                object.insert("defaultValue".into(), Value::String(default.clone()));
                object.insert(
                    "options".into(),
                    Value::Array(options.iter().cloned().map(Value::String).collect()),
                );
            }
            Self::Text { default } => {
                object.insert("type".into(), Value::String("text".into()));
                object.insert("defaultValue".into(), Value::String(default.clone()));
            }
            Self::Font { default } => {
                object.insert("type".into(), Value::String("font".into()));
                object.insert("defaultValue".into(), Value::String(default.clone()));
            }
            Self::File { default } => {
                object.insert("type".into(), Value::String("file".into()));
                object.insert("defaultValue".into(), Value::String(default.clone()));
            }
            Self::Color { default } => {
                object.insert("type".into(), Value::String("color".into()));
                object.insert("defaultValue".into(), Value::String(default.clone()));
            }
        }
        let value = Value::Object(object);
        parse_value_spec(&value).map_err(serde::ser::Error::custom)?;
        value.serialize(serializer)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct AnimationTarget {
    selector: Selector,
    spec: ValueSpec,
    codec: Codec,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Codec {
    Number,
    Boolean,
    String,
    Color,
}

pub(crate) fn validate_animation_descriptor(
    property_path: &str,
    descriptor: &Value,
) -> Result<(), String> {
    parse_animation_target(property_path, descriptor).map(|_| ())
}

pub(crate) fn resolve_animation_target(
    element: &Value,
    property_path: &str,
    descriptor: &Value,
) -> Result<AnimationTarget, String> {
    let target = parse_animation_target(property_path, descriptor)?;
    validate_element(element, &target.selector)?;
    Ok(target)
}

fn parse_animation_target(
    property_path: &str,
    descriptor: &Value,
) -> Result<AnimationTarget, String> {
    let root = object(descriptor, "descriptor")?;
    require_keys(root, &["version", "target", "codec", "value"], "descriptor")?;
    if root.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("animation descriptor version must be 1".into());
    }
    let target = object(required(root, "target", "descriptor")?, "target")?;
    let kind = string(required(target, "kind", "target")?, "target.kind")?;
    let element_type = string(
        required(target, "elementType", "target")?,
        "target.elementType",
    )?
    .to_owned();
    let param_key = string(required(target, "paramKey", "target")?, "target.paramKey")?.to_owned();
    if param_key.is_empty() {
        return Err("target.paramKey must not be empty".into());
    }
    let (selector, expected_path) = match kind {
        "element-param" => {
            require_keys(target, &["kind", "elementType", "paramKey"], "target")?;
            (
                Selector::Element {
                    element_type,
                    param_key: param_key.clone(),
                },
                param_key.clone(),
            )
        }
        "graphic-param" => {
            require_keys(
                target,
                &["kind", "elementType", "paramKey", "definitionId"],
                "target",
            )?;
            let definition_id = nonempty(
                required(target, "definitionId", "target")?,
                "target.definitionId",
            )?
            .to_owned();
            (
                Selector::Graphic {
                    element_type,
                    param_key: param_key.clone(),
                    definition_id,
                },
                format!("params.{param_key}"),
            )
        }
        "effect-param" => {
            require_keys(
                target,
                &[
                    "kind",
                    "elementType",
                    "paramKey",
                    "instanceId",
                    "definitionId",
                ],
                "target",
            )?;
            let instance_id = nonempty(
                required(target, "instanceId", "target")?,
                "target.instanceId",
            )?
            .to_owned();
            let definition_id = nonempty(
                required(target, "definitionId", "target")?,
                "target.definitionId",
            )?
            .to_owned();
            (
                Selector::Effect {
                    element_type,
                    param_key: param_key.clone(),
                    instance_id: instance_id.clone(),
                    definition_id,
                },
                format!("effects.{instance_id}.params.{param_key}"),
            )
        }
        "mask-param" => {
            require_keys(
                target,
                &[
                    "kind",
                    "elementType",
                    "paramKey",
                    "instanceId",
                    "definitionId",
                ],
                "target",
            )?;
            let instance_id = nonempty(
                required(target, "instanceId", "target")?,
                "target.instanceId",
            )?
            .to_owned();
            if instance_id.contains('.') {
                return Err("mask instance ID must not contain dots".into());
            }
            let definition_id = nonempty(
                required(target, "definitionId", "target")?,
                "target.definitionId",
            )?
            .to_owned();
            let point_param = crate::mask_domain::mask_point_param_key(&param_key);
            if param_key.contains('.') && (definition_id != "freeform" || point_param.is_none()) {
                return Err("mask parameter key must not contain dots".into());
            }
            (
                Selector::Mask {
                    element_type,
                    param_key: param_key.clone(),
                    instance_id: instance_id.clone(),
                    definition_id,
                },
                format!("masks.{instance_id}.params.{param_key}"),
            )
        }
        _ => return Err("unsupported animation target kind".into()),
    };
    if property_path != expected_path {
        return Err("property path does not match animation target".into());
    }
    if let Selector::Effect { instance_id, .. } = &selector {
        if instance_id.contains(".params.") {
            return Err("effect instance ID conflicts with path grammar".into());
        }
    }
    let spec = parse_value_spec(required(root, "value", "descriptor")?)?;
    let codec = validate_codec(
        string(required(root, "codec", "descriptor")?, "descriptor.codec")?,
        &spec,
    )?;
    validate_selector(&selector)?;
    if let Selector::Element {
        element_type,
        param_key,
    } = &selector
    {
        if param_key == "retime.speed"
            || param_key.starts_with("params.")
            || param_key.starts_with("effects.")
            || param_key.starts_with("masks.")
        {
            return Err("reserved animation path requires its own target owner".into());
        }
        if is_builtin_key(param_key) && builtin_spec(element_type, param_key).is_none() {
            return Err("built-in parameter is not available on this element type".into());
        }
        match builtin_spec(element_type, param_key) {
            Some(Some(canonical)) if same_number_metadata(&canonical, &spec) => {}
            Some(Some(_)) => {
                return Err("descriptor does not match built-in parameter metadata".into());
            }
            Some(None) => return Err("parameter is not keyframable".into()),
            None => {}
        }
    }
    if let Selector::Mask {
        definition_id,
        param_key,
        ..
    } = &selector
    {
        let Some((min, max, step, default)) =
            crate::mask_domain::animation_numeric_spec(definition_id, param_key)
        else {
            return Err("unrecognized keyframable mask parameter".into());
        };
        let canonical = ValueSpec::Number {
            default,
            step,
            continuous: false,
            min,
            max,
        };
        if !same_number_metadata(&canonical, &spec) {
            return Err("descriptor does not match native mask metadata".into());
        }
    }
    Ok(AnimationTarget {
        selector,
        spec,
        codec,
    })
}

impl AnimationTarget {
    pub(crate) fn coerce(&self, value: &Value) -> Result<Value, String> {
        coerce_spec(&self.spec, value)
    }
    pub(crate) fn base_value(&self, element: &Value) -> Result<Value, String> {
        let values = validate_element(element, &self.selector)?;
        if let Selector::Mask { param_key, .. } = &self.selector {
            if let Some((point_id, component)) = crate::mask_domain::mask_point_param_key(param_key)
            {
                let path = values
                    .get("path")
                    .and_then(Value::as_array)
                    .ok_or("freeform path must be an array")?;
                let point = path
                    .iter()
                    .find(|point| point.get("id").and_then(Value::as_str) == Some(point_id))
                    .ok_or("freeform control point does not exist")?;
                return point
                    .get(component)
                    .and_then(Value::as_f64)
                    .map(Value::from)
                    .ok_or_else(|| "freeform control point component must be numeric".into());
            }
        }
        let key = match &self.selector {
            Selector::Element { param_key, .. }
            | Selector::Graphic { param_key, .. }
            | Selector::Effect { param_key, .. }
            | Selector::Mask { param_key, .. } => param_key,
        };
        let base = values.get(key).filter(|value| {
            if matches!(self.selector, Selector::Mask { .. }) {
                value.as_f64().is_some()
            } else {
                !value.is_null()
            }
        });
        Ok(base.cloned().unwrap_or_else(|| self.default_value()))
    }
    pub(crate) fn write_base(&self, element: &mut Value, value: &Value) -> Result<(), String> {
        let coerced = self.coerce(value)?;
        // Every match is validated before obtaining a mutable reference, preventing partial writes.
        validate_element(element, &self.selector)?;
        match &self.selector {
            Selector::Element { param_key, .. } | Selector::Graphic { param_key, .. } => {
                params_mut(element)?.insert(param_key.clone(), coerced);
            }
            Selector::Effect {
                instance_id,
                param_key,
                definition_id,
                ..
            } => {
                for instance in effects_mut(element)? {
                    if instance.get("id").and_then(Value::as_str) == Some(instance_id) {
                        if instance.get("type").and_then(Value::as_str) != Some(definition_id) {
                            return Err("effect identity changed during write".into());
                        }
                        params_mut(instance)?.insert(param_key.clone(), coerced.clone());
                    }
                }
            }
            Selector::Mask {
                instance_id,
                param_key,
                definition_id,
                ..
            } => {
                for instance in masks_mut(element)? {
                    if instance.get("id").and_then(Value::as_str) == Some(instance_id) {
                        if instance.get("type").and_then(Value::as_str) != Some(definition_id) {
                            return Err("mask identity changed during write".into());
                        }
                        if let Some((point_id, component)) =
                            crate::mask_domain::mask_point_param_key(param_key)
                        {
                            let points = params_mut(instance)?
                                .get_mut("path")
                                .and_then(Value::as_array_mut)
                                .ok_or("freeform path must be an array")?;
                            let point = points
                                .iter_mut()
                                .find(|point| {
                                    point.get("id").and_then(Value::as_str) == Some(point_id)
                                })
                                .ok_or("freeform control point does not exist")?;
                            point
                                .as_object_mut()
                                .ok_or("freeform point must be an object")?
                                .insert(component.into(), coerced.clone());
                        } else {
                            params_mut(instance)?.insert(param_key.clone(), coerced.clone());
                        }
                    }
                }
            }
        }
        Ok(())
    }
    pub(crate) fn decompose(&self, value: &Value) -> Result<Vec<(String, Value)>, String> {
        if self.codec != Codec::Color {
            return Ok(vec![("value".into(), self.coerce(value)?)]);
        }
        crate::animation_color::parse_animation_color(string(value, "color value")?)?
            .into_iter()
            .zip(["r", "g", "b", "a"])
            .map(|(value, key)| Ok((key.into(), number_value(value)?)))
            .collect()
    }
    pub(crate) fn compose(&self, components: &[(String, Value)]) -> Result<Value, String> {
        if self.codec != Codec::Color {
            if components.len() != 1 || components[0].0 != "value" {
                return Err("leaf target requires one value component".into());
            }
            return self.coerce(&components[0].1);
        }
        if components.len() != 4 {
            return Err("color requires r, g, b, and a components".into());
        }
        let mut rgba = [0.0; 4];
        let mut seen = [false; 4];
        for (key, value) in components {
            let index = match key.as_str() {
                "r" => 0,
                "g" => 1,
                "b" => 2,
                "a" => 3,
                _ => return Err("unknown color component".into()),
            };
            if seen[index] {
                return Err("duplicate color component".into());
            }
            seen[index] = true;
            rgba[index] = finite(value, "color component")?;
        }
        Ok(Value::String(
            crate::animation_color::format_animation_color(rgba)?,
        ))
    }
    pub(crate) fn component_keys(&self) -> Vec<&str> {
        if self.codec == Codec::Color {
            vec!["r", "g", "b", "a"]
        } else {
            vec!["value"]
        }
    }
    /// Whether this target is a numeric leaf (color has scalar components but is composite).
    pub(crate) fn is_scalar(&self) -> bool {
        self.codec == Codec::Number
    }
    pub(crate) fn shared_easing(&self) -> bool {
        self.codec == Codec::Color
    }
    fn default_value(&self) -> Value {
        match &self.spec {
            ValueSpec::Number { default, .. } => Value::from(*default),
            ValueSpec::Boolean { default } => Value::Bool(*default),
            ValueSpec::Select { default, .. }
            | ValueSpec::Text { default }
            | ValueSpec::Font { default }
            | ValueSpec::File { default }
            | ValueSpec::Color { default } => Value::String(default.clone()),
        }
    }
}

fn parse_value_spec(value: &Value) -> Result<ValueSpec, String> {
    let object = object(value, "value")?;
    let kind = string(required(object, "type", "value")?, "value.type")?;
    match kind {
        "number" => {
            require_keys(
                object,
                &["type", "defaultValue", "step", "precision", "min", "max"],
                "number value",
            )?;
            let default = finite(
                required(object, "defaultValue", "number value")?,
                "number defaultValue",
            )?;
            let step = finite(required(object, "step", "number value")?, "number step")?;
            if step <= 0.0 {
                return Err("number step must be positive".into());
            }
            let continuous = match object.get("precision") {
                None => false,
                Some(Value::String(precision)) if precision == "continuous" => true,
                Some(_) => return Err("number precision must be continuous".into()),
            };
            let min = optional_finite(object, "min")?;
            let max = optional_finite(object, "max")?;
            if min.zip(max).is_some_and(|(min, max)| min > max) {
                return Err("number min must not exceed max".into());
            }
            Ok(ValueSpec::Number {
                default,
                step,
                continuous,
                min,
                max,
            })
        }
        "boolean" => {
            require_keys(object, &["type", "defaultValue"], "boolean value")?;
            Ok(ValueSpec::Boolean {
                default: required(object, "defaultValue", "boolean value")?
                    .as_bool()
                    .ok_or("boolean defaultValue must be boolean")?,
            })
        }
        "select" => {
            require_keys(object, &["type", "defaultValue", "options"], "select value")?;
            let default = string(
                required(object, "defaultValue", "select value")?,
                "select defaultValue",
            )?
            .to_owned();
            let options = required(object, "options", "select value")?
                .as_array()
                .ok_or("select options must be an array")?
                .iter()
                .map(|v| string(v, "select option").map(str::to_owned))
                .collect::<Result<Vec<_>, _>>()?;
            if !options.iter().any(|option| option == &default) {
                return Err("select defaultValue must be an option".into());
            }
            Ok(ValueSpec::Select { default, options })
        }
        "text" | "font" | "file" | "color" => {
            require_keys(object, &["type", "defaultValue"], "string value")?;
            let default = string(
                required(object, "defaultValue", "string value")?,
                "string defaultValue",
            )?
            .to_owned();
            Ok(match kind {
                "text" => ValueSpec::Text { default },
                "font" => ValueSpec::Font { default },
                "file" => ValueSpec::File { default },
                _ => ValueSpec::Color { default },
            })
        }
        _ => Err("unsupported animation value type".into()),
    }
}

fn validate_codec(codec: &str, spec: &ValueSpec) -> Result<Codec, String> {
    let (expected, result) = match spec {
        ValueSpec::Number { .. } => ("scalar-number-v1", Codec::Number),
        ValueSpec::Boolean { .. } => ("discrete-boolean-v1", Codec::Boolean),
        ValueSpec::Select { .. }
        | ValueSpec::Text { .. }
        | ValueSpec::Font { .. }
        | ValueSpec::File { .. } => ("discrete-string-v1", Codec::String),
        ValueSpec::Color { .. } => ("linear-rgba-v1", Codec::Color),
    };
    if codec == expected {
        Ok(result)
    } else {
        Err("unsupported animation codec".into())
    }
}
/// Numeric precision is an execution hint, not target metadata: a continuous
/// descriptor must still match the canonical builtin/mask default, step and
/// clamp range.
fn same_number_metadata(left: &ValueSpec, right: &ValueSpec) -> bool {
    match (left, right) {
        (
            ValueSpec::Number {
                default: left_default,
                step: left_step,
                min: left_min,
                max: left_max,
                ..
            },
            ValueSpec::Number {
                default: right_default,
                step: right_step,
                min: right_min,
                max: right_max,
                ..
            },
        ) => {
            left_default == right_default
                && left_step == right_step
                && left_min == right_min
                && left_max == right_max
        }
        _ => left == right,
    }
}

fn coerce_spec(spec: &ValueSpec, value: &Value) -> Result<Value, String> {
    match spec {
        ValueSpec::Number {
            step,
            continuous,
            min,
            max,
            ..
        } => {
            let value = finite(value, "numeric value")?;
            if *continuous {
                return number_value(
                    value
                        .max(min.unwrap_or(f64::NEG_INFINITY))
                        .min(max.unwrap_or(f64::INFINITY)),
                );
            }
            let quotient = value / step;
            // Adding 0.5 first can cross a representable boundary below a tie
            // and can even change an already integral value above 2^52.
            let floor = quotient.floor();
            let snapped = if quotient - floor >= 0.5 {
                floor + 1.0
            } else {
                floor
            } * step;
            let rounded = to_fixed_number(snapped, fraction_digits(*step))?;
            number_value(
                rounded
                    .max(min.unwrap_or(f64::NEG_INFINITY))
                    .min(max.unwrap_or(f64::INFINITY)),
            )
        }
        ValueSpec::Boolean { .. } => {
            if value.is_boolean() {
                Ok(value.clone())
            } else {
                Err("boolean value must be boolean".into())
            }
        }
        ValueSpec::Select { options, .. } => {
            let value = string(value, "select value")?;
            if options.iter().any(|option| option == value) {
                Ok(Value::String(value.into()))
            } else {
                Err("select value is not an option".into())
            }
        }
        ValueSpec::Text { .. }
        | ValueSpec::Font { .. }
        | ValueSpec::File { .. }
        | ValueSpec::Color { .. } => Ok(Value::String(string(value, "string value")?.into())),
    }
}

// getFractionDigitsForStep intentionally uses only the exponent for e-notation.
fn fraction_digits(step: f64) -> usize {
    let scientific = format!("{step:e}");
    let Some((coefficient, exponent)) = scientific.split_once('e') else {
        return 0;
    };
    let exponent = exponent.parse::<i32>().unwrap_or(0);
    if exponent < -6 {
        return (-exponent) as usize;
    }
    let decimals = coefficient
        .split_once('.')
        .map_or(0, |(_, fraction)| fraction.len()) as i32;
    (decimals - exponent).max(0) as usize
}

fn to_fixed_number(value: f64, digits: usize) -> Result<f64, String> {
    if digits > 100 {
        return Err("numeric step exceeds JavaScript toFixed precision".into());
    }
    if value == 0.0 {
        return Ok(0.0);
    }
    if value.abs() >= 1e21 {
        return Ok(value);
    }
    let text = format!("{value:.digits$}");
    // Rust decimal formatting is ties-to-even; toFixed chooses larger magnitude.
    // Identify exact ties from the binary significand, avoiding an inexact scaled float.
    let bits = value.abs().to_bits();
    let raw_exponent = ((bits >> 52) & 0x7ff) as i32;
    let mantissa = (bits & ((1_u64 << 52) - 1)) | if raw_exponent == 0 { 0 } else { 1_u64 << 52 };
    let exponent = if raw_exponent == 0 {
        -1074
    } else {
        raw_exponent - 1023 - 52
    };
    let trailing = mantissa.trailing_zeros() as i32;
    let exact_tie = mantissa != 0 && exponent + digits as i32 + trailing == -1;
    // Powers of five are one modulo four, so the unscaled odd significand
    // identifies which side ties-to-even selected at any decimal precision.
    let round_down = exact_tie && ((mantissa >> trailing) & 2) == 0;
    let rounded_text = if round_down {
        let mut bytes = text.into_bytes();
        let mut carry = true;
        for byte in bytes.iter_mut().rev() {
            if *byte == b'.' || *byte == b'-' {
                continue;
            }
            if *byte == b'9' {
                *byte = b'0';
            } else {
                *byte += 1;
                carry = false;
                break;
            }
        }
        if carry {
            bytes.insert(usize::from(value.is_sign_negative()), b'1');
        }
        String::from_utf8(bytes).map_err(|_| "numeric formatting failed")?
    } else {
        text
    };
    rounded_text
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())
        .ok_or("numeric coercion overflow".into())
}
fn validate_selector(selector: &Selector) -> Result<(), String> {
    let (element_type, allowed): (&str, &[&str]) = match selector {
        Selector::Element { element_type, .. } => (
            element_type,
            &[
                "video", "image", "text", "sticker", "gauge", "graphic", "audio", "effect",
            ],
        ),
        Selector::Graphic { element_type, .. } => (element_type, &["graphic"]),
        Selector::Effect { element_type, .. } => (
            element_type,
            &["video", "image", "text", "sticker", "gauge", "graphic"],
        ),
        Selector::Mask { element_type, .. } => {
            (element_type, &["video", "image", "graphic", "effect"])
        }
    };
    if allowed.contains(&element_type) {
        Ok(())
    } else {
        Err("element type cannot host animation target".into())
    }
}

fn validate_element<'a>(
    element: &'a Value,
    selector: &Selector,
) -> Result<&'a Map<String, Value>, String> {
    let element_type = match selector {
        Selector::Element { element_type, .. }
        | Selector::Graphic { element_type, .. }
        | Selector::Effect { element_type, .. }
        | Selector::Mask { element_type, .. } => element_type,
    };
    validate_selector(selector)?;
    if element.get("type").and_then(Value::as_str) != Some(element_type.as_str()) {
        return Err("element type does not match animation target".into());
    }
    match selector {
        Selector::Element { .. } => params(element),
        Selector::Graphic { definition_id, .. } => {
            if element.get("definitionId").and_then(Value::as_str) != Some(definition_id.as_str()) {
                return Err("graphic definition does not match animation target".into());
            }
            params(element)
        }
        Selector::Effect {
            instance_id,
            definition_id,
            ..
        } => params(effect_instances(element, instance_id, definition_id)?),
        Selector::Mask {
            instance_id,
            definition_id,
            param_key,
            ..
        } => {
            let instance = mask_instances(element, instance_id, definition_id)?;
            if let Some((point_id, _)) = crate::mask_domain::mask_point_param_key(param_key) {
                let exists = instance
                    .get("params")
                    .and_then(|params| params.get("path"))
                    .and_then(Value::as_array)
                    .is_some_and(|points| {
                        points
                            .iter()
                            .any(|point| point.get("id").and_then(Value::as_str) == Some(point_id))
                    });
                if !exists {
                    return Err("freeform control point does not exist".into());
                }
            }
            params(instance)
        }
    }
}
fn effect_instances<'a>(
    element: &'a Value,
    id: &str,
    definition: &str,
) -> Result<&'a Value, String> {
    instances(element.get("effects"), "effects", id, definition)
}
fn mask_instances<'a>(element: &'a Value, id: &str, definition: &str) -> Result<&'a Value, String> {
    instances(element.get("masks"), "masks", id, definition)
}
fn instances<'a>(
    values: Option<&'a Value>,
    name: &str,
    id: &str,
    definition: &str,
) -> Result<&'a Value, String> {
    let values = values
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{name} must be an array"))?;
    let mut first = None;
    for value in values
        .iter()
        .filter(|value| value.get("id").and_then(Value::as_str) == Some(id))
    {
        if value.get("type").and_then(Value::as_str) != Some(definition) {
            return Err(format!("{name} instance type does not match"));
        }
        params(value)?;
        if first.is_none() {
            first = Some(value);
        }
    }
    first.ok_or_else(|| format!("{name} instance does not exist"))
}
fn effects_mut(element: &mut Value) -> Result<&mut Vec<Value>, String> {
    element
        .get_mut("effects")
        .and_then(Value::as_array_mut)
        .ok_or("effects must be an array".into())
}
fn masks_mut(element: &mut Value) -> Result<&mut Vec<Value>, String> {
    element
        .get_mut("masks")
        .and_then(Value::as_array_mut)
        .ok_or("masks must be an array".into())
}
fn params(value: &Value) -> Result<&Map<String, Value>, String> {
    value
        .get("params")
        .and_then(Value::as_object)
        .ok_or("target params must be an object".into())
}
fn params_mut(value: &mut Value) -> Result<&mut Map<String, Value>, String> {
    value
        .get_mut("params")
        .and_then(Value::as_object_mut)
        .ok_or("target params must be an object".into())
}
fn object<'a>(value: &'a Value, name: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| format!("{name} must be an object"))
}
fn required<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    name: &str,
) -> Result<&'a Value, String> {
    object
        .get(key)
        .ok_or_else(|| format!("{name}.{key} is required"))
}
fn string<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .ok_or_else(|| format!("{name} must be a string"))
}
fn nonempty<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    let value = string(value, name)?;
    if value.is_empty() {
        Err(format!("{name} must not be empty"))
    } else {
        Ok(value)
    }
}
fn finite(value: &Value, name: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or_else(|| format!("{name} must be a finite number"))
}
fn optional_finite(object: &Map<String, Value>, key: &str) -> Result<Option<f64>, String> {
    object.get(key).map(|value| finite(value, key)).transpose()
}
fn number_value(value: f64) -> Result<Value, String> {
    Number::from_f64(value)
        .map(Value::Number)
        .ok_or("number must remain finite".into())
}
fn require_keys(object: &Map<String, Value>, allowed: &[&str], name: &str) -> Result<(), String> {
    if object
        .keys()
        .all(|key| allowed.iter().any(|allowed| key == allowed))
    {
        Ok(())
    } else {
        Err(format!("{name} contains an unknown field"))
    }
}

fn is_builtin_key(key: &str) -> bool {
    matches!(
        key,
        "transform.positionX"
            | "transform.positionY"
            | "transform.scaleX"
            | "transform.scaleY"
            | "transform.rotate"
            | "opacity"
            | "blendMode"
            | "volume"
            | "muted"
            | "content"
            | "fontFamily"
            | "fontSize"
            | "color"
            | "textAlign"
            | "fontWeight"
            | "fontStyle"
            | "textDecoration"
            | "letterSpacing"
            | "lineHeight"
            | "background.enabled"
            | "background.color"
            | "background.cornerRadius"
            | "background.paddingX"
            | "background.paddingY"
            | "background.offsetX"
            | "background.offsetY"
    )
}

// Canonical ordinary-element declarations from params/registry.ts and
// timeline/defaults.ts. Definition-owned graphic/effect params deliberately do
// not use this table, even when their literal keys happen to be identical.
fn builtin_spec(element_type: &str, key: &str) -> Option<Option<ValueSpec>> {
    if matches!(
        element_type,
        "video" | "image" | "text" | "sticker" | "gauge" | "graphic"
    ) {
        let visual = match key {
            "transform.positionX" | "transform.positionY" => Some(ValueSpec::Number {
                continuous: false,
                default: 0.0,
                step: 1.0,
                min: Some(-100000.0),
                max: None,
            }),
            "transform.scaleX" | "transform.scaleY" => Some(ValueSpec::Number {
                continuous: false,
                default: 1.0,
                step: 0.01,
                min: Some(0.01),
                max: None,
            }),
            "transform.rotate" => Some(ValueSpec::Number {
                continuous: false,
                default: 0.0,
                step: 1.0,
                min: Some(-360.0),
                max: Some(360.0),
            }),
            "opacity" => Some(ValueSpec::Number {
                continuous: false,
                default: 1.0,
                step: 0.01,
                min: Some(0.0),
                max: Some(1.0),
            }),
            "blendMode" => return Some(None),
            _ => None,
        };
        if visual.is_some() {
            return Some(visual);
        }
    }
    if matches!(element_type, "video" | "audio") {
        match key {
            "volume" => {
                return Some(Some(ValueSpec::Number {
                    continuous: false,
                    default: 0.0,
                    step: 0.01,
                    min: Some(-60.0),
                    max: Some(20.0),
                }));
            }
            "muted" => return Some(None),
            _ => {}
        }
    }
    if element_type != "text" {
        return None;
    }
    Some(Some(match key {
        "content" | "fontFamily" | "textAlign" | "fontWeight" | "fontStyle" | "textDecoration"
        | "background.enabled" => return Some(None),
        "fontSize" => ValueSpec::Number {
            continuous: false,
            default: 15.0,
            step: 1.0,
            min: Some(1.0),
            max: None,
        },
        "color" => ValueSpec::Color {
            default: "#ffffff".into(),
        },
        "letterSpacing" => ValueSpec::Number {
            continuous: false,
            default: 0.0,
            step: 0.1,
            min: Some(-100.0),
            max: None,
        },
        "lineHeight" => ValueSpec::Number {
            continuous: false,
            default: 1.2,
            step: 0.1,
            min: Some(0.1),
            max: None,
        },
        "background.color" => ValueSpec::Color {
            default: "#000000".into(),
        },
        "background.cornerRadius" => ValueSpec::Number {
            continuous: false,
            default: 0.0,
            step: 1.0,
            min: Some(0.0),
            max: Some(100.0),
        },
        "background.paddingX" => ValueSpec::Number {
            continuous: false,
            default: 30.0,
            step: 1.0,
            min: Some(0.0),
            max: None,
        },
        "background.paddingY" => ValueSpec::Number {
            continuous: false,
            default: 42.0,
            step: 1.0,
            min: Some(0.0),
            max: None,
        },
        "background.offsetX" | "background.offsetY" => ValueSpec::Number {
            continuous: false,
            default: 0.0,
            step: 1.0,
            min: Some(-100000.0),
            max: None,
        },
        _ => return None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn descriptor(kind: &str, element_type: &str, key: &str, value: Value) -> Value {
        let codec = match value["type"].as_str().unwrap() {
            "number" => "scalar-number-v1",
            "boolean" => "discrete-boolean-v1",
            "color" => "linear-rgba-v1",
            _ => "discrete-string-v1",
        };
        json!({"version":1,"target":{"kind":kind,"elementType":element_type,"paramKey":key},"codec":codec,"value":value})
    }
    fn number(default: f64, step: f64) -> Value {
        json!({"type":"number","defaultValue":default,"step":step})
    }
    fn extension(spec: Value) -> AnimationTarget {
        resolve_animation_target(
            &json!({"type":"video","params":{}}),
            "plugin.value",
            &descriptor("element-param", "video", "plugin.value", spec),
        )
        .unwrap()
    }

    #[test]
    fn builtin_metadata_is_authoritative_and_kind_guarded() {
        let element = json!({"type":"video","params":{}});
        let mut d = descriptor(
            "element-param",
            "video",
            "opacity",
            json!({"type":"number","defaultValue":1,"step":0.01,"min":0,"max":1}),
        );
        let target = resolve_animation_target(&element, "opacity", &d).unwrap();
        assert_eq!(target.coerce(&json!(2)).unwrap(), json!(1.0));
        d["value"]["max"] = json!(100);
        assert!(resolve_animation_target(&element, "opacity", &d).is_err());
        d["target"]["elementType"] = json!("audio");
        assert!(
            resolve_animation_target(&json!({"type":"audio","params":{}}), "opacity", &d).is_err()
        );
        for key in [
            "muted",
            "blendMode",
            "content",
            "fontFamily",
            "background.enabled",
        ] {
            let d = descriptor("element-param", "video", key, number(0.0, 1.0));
            assert!(
                resolve_animation_target(&element, key, &d).is_err(),
                "{key}"
            );
        }
        let d = descriptor("element-param", "video", "retime.speed", number(1.0, 0.01));
        assert!(resolve_animation_target(&element, "retime.speed", &d).is_err());
    }

    #[test]
    fn all_parameter_types_have_strict_native_values() {
        let n = extension(number(0.0, 0.1));
        assert_eq!(n.coerce(&json!(0.26)).unwrap(), json!(0.3));
        assert!(n.coerce(&json!("0.26")).is_err());
        let b = extension(json!({"type":"boolean","defaultValue":false}));
        assert_eq!(b.coerce(&json!(true)).unwrap(), json!(true));
        assert!(b.coerce(&json!(1)).is_err());
        assert!(!b.is_scalar());
        let s = extension(
            json!({"type":"select","defaultValue":"dynamic","options":["dynamic","other"]}),
        );
        assert_eq!(s.coerce(&json!("other")).unwrap(), json!("other"));
        assert!(s.coerce(&json!("unknown")).is_err());
        for kind in ["text", "font", "file"] {
            let t = extension(json!({"type":kind,"defaultValue":""}));
            assert_eq!(t.coerce(&json!("authored")).unwrap(), json!("authored"));
            assert!(t.coerce(&json!(false)).is_err());
            assert_eq!(
                t.compose(&t.decompose(&json!("authored")).unwrap())
                    .unwrap(),
                json!("authored")
            );
        }
        let c = extension(json!({"type":"color","defaultValue":"#ffffff"}));
        assert_eq!(c.coerce(&json!("ReD")).unwrap(), json!("ReD"));
        assert!(c.coerce(&json!([1, 0, 0, 1])).is_err());
    }

    #[test]
    fn continuous_precision_round_trips_skips_snapping_and_validates() {
        let exact = json!(91.24999999999676);
        let continuous =
            json!({"type":"number","defaultValue":0.0,"step":1.0,"precision":"continuous"});
        let target = extension(continuous.clone());
        assert_eq!(target.coerce(&exact).unwrap(), exact);
        assert_eq!(
            serde_json::to_value(&target.spec).unwrap(),
            continuous,
            "precision survives descriptor serialization"
        );
        let snapped = extension(number(0.0, 1.0));
        assert_eq!(snapped.coerce(&exact).unwrap(), json!(91.0));
        assert!(
            serde_json::to_value(&snapped.spec)
                .unwrap()
                .get("precision")
                .is_none(),
            "default descriptors stay byte-identical"
        );
        for malformed in [
            json!({"type":"number","defaultValue":0,"step":1,"precision":"fast"}),
            json!({"type":"number","defaultValue":0,"step":1,"precision":7}),
            json!({"type":"number","defaultValue":0,"step":0,"precision":"continuous"}),
            json!({"type":"number","defaultValue":0,"step":-1,"precision":"continuous"}),
        ] {
            let descriptor = descriptor("element-param", "video", "plugin.value", malformed);
            assert!(resolve_animation_target(
                &json!({"type":"video","params":{}}),
                "plugin.value",
                &descriptor,
            )
            .is_err());
        }
        let element = json!({"type":"video","params":{}});
        let opacity = descriptor(
            "element-param",
            "video",
            "opacity",
            json!({"type":"number","defaultValue":1,"step":0.01,"min":0,"max":1,"precision":"continuous"}),
        );
        let opacity = resolve_animation_target(&element, "opacity", &opacity).unwrap();
        assert_eq!(
            opacity.coerce(&json!(0.123456789)).unwrap(),
            json!(0.123456789)
        );
        assert_eq!(opacity.coerce(&json!(2)).unwrap(), json!(1.0));
    }

    #[test]
    fn malformed_descriptors_and_unknown_codecs_are_rejected() {
        let element = json!({"type":"video","params":{}});
        let base = descriptor("element-param", "video", "plugin.value", number(0.0, 1.0));
        for (key, value) in [
            ("version", json!(2)),
            ("codec", json!("custom-rgba")),
            ("callbacks", json!({})),
        ] {
            let mut d = base.clone();
            d[key] = value;
            assert!(resolve_animation_target(&element, "plugin.value", &d).is_err());
        }
        for value in [
            json!({"type":"number","defaultValue":0,"step":0}),
            json!({"type":"number","defaultValue":0,"step":1,"min":2,"max":1}),
            json!({"type":"select","defaultValue":"missing","options":["other"]}),
            json!({"type":"text","defaultValue":"x","min":0}),
            json!({"type":"boolean","defaultValue":null}),
        ] {
            assert!(serde_json::from_value::<ValueSpec>(value).is_err());
        }
        let spec: ValueSpec =
            serde_json::from_value(json!({"type":"select","defaultValue":"b","options":["b","a"]}))
                .unwrap();
        assert_eq!(
            serde_json::to_value(spec).unwrap()["options"],
            json!(["b", "a"])
        );
    }

    #[test]
    fn numeric_coercion_matches_signed_js_rounding_decimal_cleanup_and_clamp() {
        let integer = extension(number(0.0, 1.0));
        for (input, expected) in [
            (0.49999999999999994, 0.0),
            (-0.5000000000000001, -1.0),
            (-0.5, 0.0),
            (4503599627370497.0, 4503599627370497.0),
            (-4503599627370497.0, -4503599627370497.0),
        ] {
            assert_eq!(integer.coerce(&json!(input)).unwrap(), json!(expected));
        }
        let t = extension(number(0.0, 0.1));
        assert_eq!(t.coerce(&json!(-0.25)).unwrap(), json!(-0.2));
        assert_eq!(t.coerce(&json!(0.35)).unwrap(), json!(0.3));
        let tiny = extension(number(0.0, 1e-7));
        assert_eq!(tiny.coerce(&json!(0.00000026)).unwrap(), json!(0.0000003));
        let t =
            extension(json!({"type":"number","defaultValue":0,"step":0.3,"min":-0.8,"max":0.8}));
        assert_eq!(t.coerce(&json!(-5)).unwrap(), json!(-0.8));
        assert_eq!(t.coerce(&json!(5)).unwrap(), json!(0.8));
        let bounded =
            extension(json!({"type":"number","defaultValue":1,"step":0.01,"min":0,"max":1}));
        assert_eq!(bounded.coerce(&json!(1e308)).unwrap(), json!(1.0));
        assert_eq!(bounded.coerce(&json!(-1e308)).unwrap(), json!(0.0));
        let unbounded = extension(number(0.0, 0.01));
        assert!(unbounded.coerce(&json!(1e308)).is_err());
        let overflow = extension(number(0.0, 1e-300));
        assert!(overflow.coerce(&json!(1e300)).is_err());
        assert_eq!(fraction_digits(1.25e-7), 7);
        assert_eq!(fraction_digits(0.00000125), 8);
        assert_eq!(to_fixed_number(1.25, 1).unwrap(), 1.3);
        assert_eq!(to_fixed_number(-1.25, 1).unwrap(), -1.3);
        assert_eq!(to_fixed_number(1.75, 1).unwrap(), 1.8);
        assert_eq!(to_fixed_number(2.5, 0).unwrap(), 3.0);
        assert_eq!(
            to_fixed_number(-0.0, 1).unwrap().to_bits(),
            0.0_f64.to_bits()
        );
        assert_eq!(to_fixed_number(1e100, 0).unwrap(), 1e100);
    }

    #[test]
    fn ordinary_and_graphic_literal_keys_preserve_raw_fields() {
        let mut element = json!({"type":"graphic","definitionId":"host-graphic","params":{"opacity":0.8,"a.b":0.2,"opaque":{"nested":[1,2]}},"raw":{"keep":true}});
        let mut d = descriptor("graphic-param", "graphic", "a.b", number(0.0, 0.1));
        d["target"]["definitionId"] = json!("host-graphic");
        let target = resolve_animation_target(&element, "params.a.b", &d).unwrap();
        assert_eq!(target.base_value(&element).unwrap(), json!(0.2));
        target.write_base(&mut element, &json!(0.36)).unwrap();
        assert_eq!(element["params"]["a.b"], json!(0.4));
        assert!(element["params"].get("a").is_none());
        assert_eq!(element["params"]["opaque"], json!({"nested":[1,2]}));
        assert_eq!(element["raw"], json!({"keep":true}));
        d["target"]["paramKey"] = json!("opacity");
        assert!(resolve_animation_target(&element, "params.opacity", &d).is_ok());
        element["definitionId"] = json!("other");
        assert!(target.base_value(&element).is_err());
        let mut ordinary = json!({"type":"video","params":{"plugin.value":null,"opaque":9}});
        let target = extension(number(2.0, 1.0));
        assert_eq!(target.base_value(&ordinary).unwrap(), json!(2.0));
        target.write_base(&mut ordinary, &json!(4)).unwrap();
        assert_eq!(ordinary["params"]["opaque"], json!(9));
    }

    #[test]
    fn repeated_effect_ids_read_first_write_all_and_validate_before_mutation() {
        let mut e = json!({"type":"video","params":{},"effects":[{"id":"x","type":"host-fx","enabled":false,"params":{"gain":1,"opaque":{"a":1}}},{"id":"other","type":"host-fx","params":{"gain":9}},{"id":"x","type":"host-fx","flag":42,"params":{"gain":2,"own":"yes"}}]});
        let mut d = descriptor("effect-param", "video", "gain", number(0.0, 1.0));
        d["target"]["instanceId"] = json!("x");
        d["target"]["definitionId"] = json!("host-fx");
        let t = resolve_animation_target(&e, "effects.x.params.gain", &d).unwrap();
        assert_eq!(t.base_value(&e).unwrap(), json!(1));
        t.write_base(&mut e, &json!(4)).unwrap();
        assert_eq!(e["effects"][0]["params"]["gain"], json!(4.0));
        assert_eq!(e["effects"][2]["params"]["gain"], json!(4.0));
        assert_eq!(e["effects"][2]["params"]["own"], json!("yes"));
        assert_eq!(e["effects"][0]["enabled"], json!(false));
        assert_eq!(e["effects"][1]["params"]["gain"], json!(9));
        e["effects"][2]["type"] = json!("wrong");
        let before = e.clone();
        assert!(t.write_base(&mut e, &json!(5)).is_err());
        assert_eq!(e, before);
        e["effects"][2]["type"] = json!("host-fx");
        e["effects"][2]["params"] = json!([]);
        assert!(t.base_value(&e).is_err());
        assert!(resolve_animation_target(&e, "effects.other.params.gain", &d).is_err());
    }

    #[test]
    fn masks_use_native_metadata_and_preserve_each_instance() {
        let mut e = json!({"type":"image","params":{},"masks":[{"id":"m","type":"rectangle","enabled":false,"params":{"centerX":"invalid","opaque":1}},{"id":"m","type":"rectangle","params":{"centerX":0.5,"opaque":2}}]});
        let mut d = descriptor(
            "mask-param",
            "image",
            "centerX",
            json!({"type":"number","defaultValue":0,"step":0.01,"min":-1,"max":1}),
        );
        d["target"]["instanceId"] = json!("m");
        d["target"]["definitionId"] = json!("rectangle");
        let t = resolve_animation_target(&e, "masks.m.params.centerX", &d).unwrap();
        assert_eq!(t.base_value(&e).unwrap(), json!(0.0));
        t.write_base(&mut e, &json!(2)).unwrap();
        for i in 0..2 {
            assert_eq!(e["masks"][i]["params"]["centerX"], json!(1.0));
        }
        assert_eq!(e["masks"][0]["params"]["opaque"], json!(1));
        assert_eq!(e["masks"][1]["params"]["opaque"], json!(2));
        assert_eq!(e["masks"][0]["enabled"], json!(false));
        d["value"]["step"] = json!(1);
        assert!(resolve_animation_target(&e, "masks.m.params.centerX", &d).is_err());
        d["value"]["step"] = json!(0.01);
        d["target"]["definitionId"] = json!("unknown-mask");
        assert!(resolve_animation_target(&e, "masks.m.params.centerX", &d).is_err());
        assert!(resolve_animation_target(&e, "masks.m.dot.params.centerX", &d).is_err());
    }

    #[test]
    fn freeform_point_components_are_stable_mask_animation_targets() {
        let mut element = json!({"type":"image","params":{},"masks":[{"id":"m","type":"freeform","params":{"path":[{"id":"p","x":-0.4,"y":0.2,"inX":0,"inY":0,"outX":0.1,"outY":0}]}}]});
        let mut d = descriptor(
            "mask-param",
            "image",
            "path.p.x",
            json!({"type":"number","defaultValue":0,"step":0.001}),
        );
        d["target"]["instanceId"] = json!("m");
        d["target"]["definitionId"] = json!("freeform");
        let target = resolve_animation_target(&element, "masks.m.params.path.p.x", &d).unwrap();
        assert_eq!(target.base_value(&element).unwrap(), json!(-0.4));
        target.write_base(&mut element, &json!(0.25)).unwrap();
        assert_eq!(element["masks"][0]["params"]["path"][0]["x"], json!(0.25));
        assert_eq!(element["masks"][0]["params"]["path"][0]["y"], json!(0.2));
        d["target"]["definitionId"] = json!("rectangle");
        assert!(resolve_animation_target(&element, "masks.m.params.path.p.x", &d).is_err());
    }

    #[test]
    fn nested_targets_guard_actual_capabilities_and_every_matching_instance() {
        for (kind, collection, definition, key, spec) in [
            (
                "effect-param",
                "effects",
                "host-effect",
                "switch",
                serde_json::json!({"type":"boolean","defaultValue":false}),
            ),
            (
                "mask-param",
                "masks",
                "rectangle",
                "centerX",
                serde_json::json!({"type":"number","defaultValue":0,"step":0.01,"min":-1,"max":1}),
            ),
        ] {
            let mut e = json!({"type":"video","params":{}});
            e[collection] = json!([{"id":"x","type":definition,"params":{}},{"id":"x","type":definition,"params":{}}]);
            let mut d = descriptor(kind, "video", key, spec);
            d["target"]["instanceId"] = json!("x");
            d["target"]["definitionId"] = json!(definition);
            let path = format!("{collection}.x.params.{key}");
            let t = resolve_animation_target(&e, &path, &d).unwrap();
            e[collection][1]["params"] = Value::Null;
            let before = e.clone();
            let value = if kind == "effect-param" {
                json!(true)
            } else {
                json!(0)
            };
            assert!(t.write_base(&mut e, &value).is_err());
            assert_eq!(e, before);
            assert!(resolve_animation_target(&e, &path, &d).is_err());
            e[collection][1]["params"] = json!({});
            e[collection][1]["type"] = json!("other-definition");
            assert!(resolve_animation_target(&e, &path, &d).is_err());
            e[collection][1]["type"] = json!(definition);
            e["type"] = json!("audio");
            d["target"]["elementType"] = json!("audio");
            assert!(resolve_animation_target(&e, &path, &d).is_err());
        }
    }

    #[test]
    fn color_components_are_ordered_linear_unpremultiplied_and_complete() {
        let t = extension(json!({"type":"color","defaultValue":"#ffffff"}));
        assert_eq!(t.component_keys(), vec!["r", "g", "b", "a"]);
        assert!(t.shared_easing());
        assert!(!t.is_scalar());
        let parts = t.decompose(&json!("#ff000080")).unwrap();
        assert_eq!(parts[0], ("r".into(), json!(1.0)));
        assert_eq!(parts[1], ("g".into(), json!(0.0)));
        assert!((parts[3].1.as_f64().unwrap() - 128.0 / 255.0).abs() < 1e-12);
        assert_eq!(t.compose(&parts).unwrap(), json!("#ff000080"));
        let gray = t.decompose(&json!("#808080")).unwrap();
        assert!((gray[0].1.as_f64().unwrap() - 0.21586050011389926).abs() < 1e-12);
        assert_eq!(t.compose(&gray).unwrap(), json!("#808080"));
        assert!(t.compose(&parts[..3]).is_err());
        let mut duplicate = parts.clone();
        duplicate[3].0 = "r".into();
        assert!(t.compose(&duplicate).is_err());
    }
}
