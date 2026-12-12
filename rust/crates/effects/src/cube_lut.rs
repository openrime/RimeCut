use thiserror::Error;

const MAX_3D_SIZE: usize = 256;
const MAX_1D_SIZE: usize = 65_536;

#[derive(Debug, Error)]
pub enum CubeLutError {
    #[error("cube LUT is not valid UTF-8: {0}")]
    InvalidUtf8(#[from] std::str::Utf8Error),
    #[error("line {line}: {message}")]
    InvalidLine { line: usize, message: String },
    #[error("line {line}: unsupported .cube instruction '{instruction}'")]
    UnsupportedInstruction { line: usize, instruction: String },
    #[error("cube LUT must declare LUT_3D_SIZE; pure 1D LUTs are unsupported")]
    Missing3dSize,
    #[error("cube LUT has no table rows")]
    MissingRows,
    #[error("cube LUT row count is {actual}; expected {expected}")]
    RowCount { actual: usize, expected: usize },
}

#[derive(Clone, Debug, PartialEq)]
pub struct CubeLut {
    pub size: usize,
    pub domain_min: [f32; 3],
    pub domain_max: [f32; 3],
    /// Empty when the file has no 1D shaper table.
    pub shaper: Vec<[f32; 3]>,
    /// Red varies fastest, then green, then blue.
    pub table: Vec<[f32; 3]>,
}

pub fn parse_cube(bytes: &[u8]) -> Result<CubeLut, CubeLutError> {
    let input = std::str::from_utf8(bytes)?;
    let mut lut_1d_size = None;
    let mut lut_3d_size = None;
    let mut domain_min = None;
    let mut domain_max = None;
    let mut title: Option<String> = None;
    let mut shaper = Vec::new();
    let mut table = Vec::new();
    let mut rows = 0usize;
    let mut data_started = false;

    for (index, raw_line) in input.lines().enumerate() {
        let line_number = index + 1;
        let line = raw_line.strip_prefix('\u{feff}').unwrap_or(raw_line);
        let line = strip_comment(line).trim();
        if line.is_empty() {
            continue;
        }

        let (instruction, rest) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
        let rest = rest.trim();
        match instruction {
            "TITLE" => {
                ensure_header_directive(line_number, data_started)?;
                let value = parse_title(rest, line_number)?;
                if title.as_ref().is_some_and(|previous| previous != &value) {
                    return Err(invalid_line(line_number, "conflicting TITLE directives"));
                }
                title = Some(value);
            }
            "LUT_1D_SIZE" => {
                ensure_header_directive(line_number, data_started)?;
                let size = parse_size(rest, "LUT_1D_SIZE", MAX_1D_SIZE, line_number)?;
                set_directive(&mut lut_1d_size, size, "LUT_1D_SIZE", line_number)?;
            }
            "LUT_3D_SIZE" => {
                ensure_header_directive(line_number, data_started)?;
                let size = parse_size(rest, "LUT_3D_SIZE", MAX_3D_SIZE, line_number)?;
                set_directive(&mut lut_3d_size, size, "LUT_3D_SIZE", line_number)?;
            }
            "DOMAIN_MIN" => {
                ensure_header_directive(line_number, data_started)?;
                let value = parse_rgb(rest, line_number, "DOMAIN_MIN")?;
                set_directive(&mut domain_min, value, "DOMAIN_MIN", line_number)?;
            }
            "DOMAIN_MAX" => {
                ensure_header_directive(line_number, data_started)?;
                let value = parse_rgb(rest, line_number, "DOMAIN_MAX")?;
                set_directive(&mut domain_max, value, "DOMAIN_MAX", line_number)?;
            }
            _ if instruction.parse::<f32>().is_ok() => {
                let size = lut_3d_size.ok_or(CubeLutError::Missing3dSize)?;
                let values = parse_rgb(line, line_number, "table row")?;
                let shaper_rows = lut_1d_size.unwrap_or(0);
                let table_rows = size
                    .checked_mul(size)
                    .and_then(|count| count.checked_mul(size))
                    .ok_or_else(|| invalid_line(line_number, "LUT_3D_SIZE overflows"))?;
                let expected_rows = shaper_rows + table_rows;
                if rows >= expected_rows {
                    return Err(invalid_line(line_number, "unexpected extra table row"));
                }
                data_started = true;
                if rows < shaper_rows {
                    shaper.push(values);
                } else {
                    table.push(values);
                }
                rows += 1;
            }
            _ => {
                return Err(CubeLutError::UnsupportedInstruction {
                    line: line_number,
                    instruction: instruction.to_owned(),
                });
            }
        }
    }

    let size = lut_3d_size.ok_or(CubeLutError::Missing3dSize)?;
    let domain_min = domain_min.unwrap_or([0.0; 3]);
    let domain_max = domain_max.unwrap_or([1.0; 3]);
    if (0..3).any(|channel| domain_max[channel] <= domain_min[channel]) {
        return Err(invalid_line(
            1,
            "DOMAIN_MAX must exceed DOMAIN_MIN on every channel",
        ));
    }

    let expected_rows = lut_1d_size.unwrap_or(0) + size * size * size;
    if rows == 0 {
        return Err(CubeLutError::MissingRows);
    }
    if rows != expected_rows {
        return Err(CubeLutError::RowCount {
            actual: rows,
            expected: expected_rows,
        });
    }

    Ok(CubeLut {
        size,
        domain_min,
        domain_max,
        shaper,
        table,
    })
}

impl CubeLut {
    /// Apply the optional 1D shaper, then sample the 3D table trilinearly.
    /// LUT output values are not clamped, so negative and HDR values survive.
    #[must_use]
    pub fn sample(&self, color: [f32; 3]) -> [f32; 3] {
        let mut coordinates = [0.0; 3];
        for channel in 0..3 {
            coordinates[channel] = (color[channel] - self.domain_min[channel])
                / (self.domain_max[channel] - self.domain_min[channel]);
            if !self.shaper.is_empty() {
                coordinates[channel] = sample_shaper(&self.shaper, coordinates[channel], channel);
            }
        }
        sample_table(&self.table, self.size, coordinates)
    }
}

fn sample_shaper(table: &[[f32; 3]], coordinate: f32, channel: usize) -> f32 {
    let position = coordinate.clamp(0.0, 1.0) * (table.len() - 1) as f32;
    let lower = position.floor() as usize;
    let upper = (lower + 1).min(table.len() - 1);
    lerp(
        table[lower][channel],
        table[upper][channel],
        position - lower as f32,
    )
}

fn sample_table(table: &[[f32; 3]], size: usize, coordinates: [f32; 3]) -> [f32; 3] {
    let mut lower = [0usize; 3];
    let mut upper = [0usize; 3];
    let mut fraction = [0.0; 3];
    for axis in 0..3 {
        let position = coordinates[axis].clamp(0.0, 1.0) * (size - 1) as f32;
        lower[axis] = position.floor() as usize;
        upper[axis] = (lower[axis] + 1).min(size - 1);
        fraction[axis] = position - lower[axis] as f32;
    }

    let at = |r: usize, g: usize, b: usize| table[b * size * size + g * size + r];
    let mut result = [0.0; 3];
    for channel in 0..3 {
        let c00 = lerp(
            at(lower[0], lower[1], lower[2])[channel],
            at(upper[0], lower[1], lower[2])[channel],
            fraction[0],
        );
        let c10 = lerp(
            at(lower[0], upper[1], lower[2])[channel],
            at(upper[0], upper[1], lower[2])[channel],
            fraction[0],
        );
        let c01 = lerp(
            at(lower[0], lower[1], upper[2])[channel],
            at(upper[0], lower[1], upper[2])[channel],
            fraction[0],
        );
        let c11 = lerp(
            at(lower[0], upper[1], upper[2])[channel],
            at(upper[0], upper[1], upper[2])[channel],
            fraction[0],
        );
        result[channel] = lerp(
            lerp(c00, c10, fraction[1]),
            lerp(c01, c11, fraction[1]),
            fraction[2],
        );
    }
    result
}

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

fn strip_comment(line: &str) -> &str {
    let mut quoted = false;
    let mut escaped = false;
    for (index, character) in line.char_indices() {
        if character == '"' && !escaped {
            quoted = !quoted;
        } else if character == '#' && !quoted {
            return &line[..index];
        }
        escaped = character == '\\' && !escaped;
        if character != '\\' {
            escaped = false;
        }
    }
    line
}

fn parse_title(value: &str, line: usize) -> Result<String, CubeLutError> {
    if value.len() < 2 || !value.starts_with('"') || !value.ends_with('"') {
        return Err(invalid_line(line, "TITLE must be a quoted string"));
    }
    Ok(value[1..value.len() - 1].to_owned())
}

fn parse_size(
    value: &str,
    directive: &str,
    maximum: usize,
    line: usize,
) -> Result<usize, CubeLutError> {
    let mut tokens = value.split_whitespace();
    let size = tokens
        .next()
        .and_then(|token| token.parse::<usize>().ok())
        .filter(|size| (2..=maximum).contains(size))
        .ok_or_else(|| {
            invalid_line(
                line,
                format!("{directive} must be an integer from 2 to {maximum}"),
            )
        })?;
    if tokens.next().is_some() {
        return Err(invalid_line(
            line,
            format!("{directive} accepts one integer"),
        ));
    }
    Ok(size)
}

fn parse_rgb(value: &str, line: usize, label: &str) -> Result<[f32; 3], CubeLutError> {
    let values: Vec<_> = value
        .split_whitespace()
        .map(str::parse::<f32>)
        .collect::<Result<_, _>>()
        .map_err(|_| invalid_line(line, format!("{label} must contain three numbers")))?;
    let values: [f32; 3] = values
        .try_into()
        .map_err(|_| invalid_line(line, format!("{label} must contain three numbers")))?;
    if values.iter().any(|value| !value.is_finite()) {
        return Err(invalid_line(line, format!("{label} values must be finite")));
    }
    Ok(values)
}

fn ensure_header_directive(line: usize, data_started: bool) -> Result<(), CubeLutError> {
    if data_started {
        Err(invalid_line(line, "directives must precede table rows"))
    } else {
        Ok(())
    }
}

fn set_directive<T: PartialEq>(
    current: &mut Option<T>,
    value: T,
    directive: &str,
    line: usize,
) -> Result<(), CubeLutError> {
    if current.as_ref().is_some_and(|previous| previous != &value) {
        return Err(invalid_line(
            line,
            format!("conflicting duplicate {directive}"),
        ));
    }
    *current = Some(value);
    Ok(())
}

fn invalid_line(line: usize, message: impl Into<String>) -> CubeLutError {
    CubeLutError::InvalidLine {
        line,
        message: message.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::{CubeLutError, parse_cube};

    const ASYMMETRIC: &str =
        "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 10 0\n1 10 0\n0 0 100\n1 0 100\n0 10 100\n1 10 100\n";

    #[test]
    fn parses_red_fastest_layout_and_trilinear_axes() {
        let lut = parse_cube(ASYMMETRIC.as_bytes()).expect("valid fixture");
        assert_eq!(lut.sample([0.0, 1.0, 1.0]), [0.0, 10.0, 100.0]);
        assert_eq!(lut.sample([1.0, 0.0, 0.0]), [1.0, 0.0, 0.0]);
        assert_eq!(lut.sample([0.5, 0.5, 0.5]), [0.5, 5.0, 50.0]);
    }

    #[test]
    fn accepts_title_comments_blank_lines_and_explicit_domain() {
        let input = "# comment\nTITLE \"Film #1\"\n\nLUT_3D_SIZE 2\nDOMAIN_MIN 0 10 -1\nDOMAIN_MAX 2 20 1\n";
        let lut = parse_cube(
            format!(
                "{input}{}",
                ASYMMETRIC.lines().skip(1).collect::<Vec<_>>().join("\n")
            )
            .as_bytes(),
        )
        .expect("valid fixture");
        assert_eq!(lut.sample([1.0, 15.0, 0.0]), [0.5, 5.0, 50.0]);
    }

    #[test]
    fn applies_shaper_before_the_3d_table() {
        let input = "LUT_1D_SIZE 2\nLUT_3D_SIZE 2\n0 0 0\n0.25 0.5 1\n";
        let lut = parse_cube(
            format!(
                "{input}{}",
                ASYMMETRIC.lines().skip(1).collect::<Vec<_>>().join("\n")
            )
            .as_bytes(),
        )
        .expect("valid fixture");
        assert_eq!(lut.sample([0.5, 0.5, 0.5]), [0.125, 2.5, 50.0]);
    }

    #[test]
    fn preserves_hdr_and_negative_table_values() {
        let input =
            "LUT_3D_SIZE 2\n-0.5 0 0\n1.03677 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n";
        let lut = parse_cube(input.as_bytes()).expect("valid fixture");
        assert_eq!(lut.sample([1.0, 0.0, 0.0])[0], 1.03677);
        assert_eq!(lut.sample([0.0, 0.0, 0.0])[0], -0.5);
    }

    #[test]
    fn rejects_pure_1d_unsupported_directives_and_conflicts() {
        assert!(matches!(
            parse_cube(b"LUT_1D_SIZE 2\n0 0 0\n1 1 1\n"),
            Err(CubeLutError::Missing3dSize)
        ));
        assert!(matches!(
            parse_cube(b"LUT_3D_SIZE 2\n0 0 0\nLUT_1D_INPUT_RANGE 0 1\n"),
            Err(CubeLutError::UnsupportedInstruction { .. })
        ));
        assert!(parse_cube(b"LUT_3D_SIZE 2\nLUT_3D_SIZE 3\n").is_err());
    }

    #[test]
    fn rejects_invalid_domain_non_finite_values_and_row_counts() {
        assert!(parse_cube(b"LUT_3D_SIZE 2\nDOMAIN_MIN 1 0 0\nDOMAIN_MAX 1 1 1\n").is_err());
        assert!(parse_cube(b"LUT_3D_SIZE 2\nNaN 0 0\n").is_err());
        assert!(matches!(
            parse_cube(b"LUT_3D_SIZE 2\n0 0 0\n"),
            Err(CubeLutError::RowCount { .. })
        ));
    }
}
