use super::{diagram_objects, present, valid_id, validate_label};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ChartDiagram {
    pub(super) id: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) title: Option<String>,
    chart_kind: ChartKind,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    x_label: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    y_label: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    y_unit: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    y_min: Option<f64>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    y_max: Option<f64>,
    categories: Vec<String>,
    #[serde(deserialize_with = "diagram_objects")]
    series: Vec<Series>,
    #[serde(
        default,
        deserialize_with = "diagram_objects",
        skip_serializing_if = "Vec::is_empty"
    )]
    thresholds: Vec<Threshold>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum ChartKind {
    Bar,
    Line,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Series {
    id: String,
    label: String,
    values: Vec<f64>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Threshold {
    id: String,
    label: String,
    value: f64,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    tone: Option<Tone>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Tone {
    Warning,
    Critical,
    Target,
}

impl ChartDiagram {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(valid_id(&self.id), "Invalid chart diagram ID.");
        for label in [&self.title, &self.x_label, &self.y_label]
            .into_iter()
            .flatten()
        {
            validate_label(label, true)?;
        }
        if let Some(unit) = &self.y_unit {
            ensure!(
                unit.chars().count() <= 24 && !unit.chars().any(char::is_control),
                "Chart y_unit must be a single-line string up to 24 characters."
            );
        }
        ensure!(
            self.y_min.is_none_or(f64::is_finite) && self.y_max.is_none_or(f64::is_finite),
            "Chart axis bounds must be finite."
        );
        if let (Some(min), Some(max)) = (self.y_min, self.y_max) {
            ensure!(min < max, "Chart y_min must be smaller than y_max.");
        }
        ensure!(
            (1..=24).contains(&self.categories.len()),
            "A chart needs 1–24 categories."
        );
        ensure!(
            (1..=6).contains(&self.series.len()),
            "A chart needs 1–6 series."
        );
        ensure!(
            self.thresholds.len() <= 4,
            "A chart supports up to 4 thresholds."
        );
        for label in &self.categories {
            validate_label(label, false)?;
        }
        let mut series_ids = HashSet::new();
        for series in &self.series {
            ensure!(
                valid_id(&series.id) && series_ids.insert(series.id.as_str()),
                "Invalid or duplicate chart series ID: {}",
                series.id
            );
            validate_label(&series.label, false)?;
            ensure!(
                series.values.len() == self.categories.len()
                    && series.values.iter().all(|value| value.is_finite()),
                "Chart series {} needs one finite value per category.",
                series.id
            );
        }
        let mut threshold_ids = HashSet::new();
        for threshold in &self.thresholds {
            ensure!(
                valid_id(&threshold.id) && threshold_ids.insert(threshold.id.as_str()),
                "Invalid or duplicate chart threshold ID: {}",
                threshold.id
            );
            validate_label(&threshold.label, false)?;
            ensure!(
                threshold.value.is_finite(),
                "Chart threshold {} must be finite.",
                threshold.id
            );
        }
        Ok(())
    }

    fn range(&self) -> (f64, f64) {
        let values = self
            .series
            .iter()
            .flat_map(|series| series.values.iter().copied());
        let mut min = self
            .y_min
            .unwrap_or_else(|| values.clone().reduce(f64::min).unwrap());
        let mut max = self
            .y_max
            .unwrap_or_else(|| values.reduce(f64::max).unwrap());
        if self.chart_kind == ChartKind::Bar && self.y_min.is_none() {
            min = min.min(0.0);
            if self.y_max.is_none() {
                max = max.max(0.0);
            }
        }
        for threshold in &self.thresholds {
            min = min.min(threshold.value);
            max = max.max(threshold.value);
        }
        if min >= max {
            let center = if self.y_max.is_some() && self.y_min.is_none() {
                max
            } else {
                min
            };
            let padding = if center == 0.0 {
                1.0
            } else {
                (center.abs() * 0.1).max(f64::from_bits(1))
            };
            if self.y_min.is_none() || center == f64::MAX {
                min = center - padding;
            }
            if self.y_max.is_none() || center == -f64::MAX {
                max = center + padding;
            }
            if self.chart_kind == ChartKind::Bar && center == 0.0 && self.y_max.is_none() {
                min = 0.0;
            }
            min = min.max(-f64::MAX);
            max = max.min(f64::MAX);
        }
        (min, max)
    }

    pub(super) fn mermaid(&self, lines: &mut Vec<String>) {
        use super::portable::label;
        lines.push("xychart-beta".into());
        if let Some(title) = self
            .title
            .as_deref()
            .filter(|label| !label.trim().is_empty())
        {
            lines.push(format!("  title {}", label(title)));
        }
        let categories = self
            .categories
            .iter()
            .map(|category| label(category))
            .collect::<Vec<_>>()
            .join(", ");
        let x = self
            .x_label
            .as_deref()
            .filter(|label| !label.trim().is_empty())
            .map_or_else(String::new, |text| format!("{} ", label(text)));
        lines.push(format!("  x-axis {x}[{categories}]"));
        let y = self.y_label.as_deref().unwrap_or("").trim();
        let unit = self.y_unit.as_deref().unwrap_or("").trim();
        let axis = match (y, unit) {
            ("", unit) => unit.to_owned(),
            (y, "") => y.to_owned(),
            (y, unit) => format!("{y} ({unit})"),
        };
        let (min, max) = self.range();
        lines.push(format!("  y-axis {} {min} --> {max}", label(&axis)));
        let kind = if self.chart_kind == ChartKind::Bar {
            "bar"
        } else {
            "line"
        };
        for series in &self.series {
            // f64 Display uses decimal notation, which Mermaid's parser requires.
            let values = series
                .values
                .iter()
                .map(f64::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            lines.push(format!("  {kind} [{values}]"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagram::Diagram;
    use serde_json::{json, Value};

    fn example() -> Value {
        json!({
            "type":"chart","id":"latency","chart_kind":"bar",
            "x_label":"Stage","y_label":"p99","y_unit":"ms",
            "y_min":50,"y_max":150,"categories":["Canary","Release"],
            "series":[{"id":"new","label":"New index","values":[98.5,122]},{"id":"old","label":"Legacy index","values":[130,144]}],
            "thresholds":[{"id":"sla","label":"SLA","value":200,"tone":"critical"}]
        })
    }

    fn validate(value: Value) -> Result<()> {
        serde_json::from_value::<Diagram>(value)?.validate()
    }

    #[test]
    fn validates_dimensions_bounds_units_and_component_ids() -> Result<()> {
        validate(example())?;
        for (path, value) in [
            ("/chart_kind", json!("scatter")),
            ("/categories/0", json!(" ")),
            ("/categories/1", json!("x".repeat(161))),
            ("/series/0/values", json!([1, 2, 3])),
            ("/series/0/values", json!([1, null])),
            ("/series/1/id", json!("new")),
            ("/thresholds/0/value", json!("Infinity")),
            ("/thresholds/0/tone", json!("info")),
            ("/thresholds/0", json!(["sla", "SLA", 200])),
            ("/y_min", json!(150)),
            ("/y_max", json!(49.99)),
            ("/y_unit", json!("m".repeat(25))),
            ("/y_unit", json!("ms\t")),
        ] {
            let mut invalid = example();
            *invalid.pointer_mut(path).unwrap() = value;
            assert!(validate(invalid).is_err(), "{path}");
        }
        let mut invalid = example();
        let duplicate = invalid["thresholds"][0].clone();
        invalid["thresholds"]
            .as_array_mut()
            .unwrap()
            .push(duplicate);
        assert!(validate(invalid).is_err());
        Ok(())
    }

    #[test]
    fn validates_internal_finite_values_and_expands_the_mermaid_range() {
        let Diagram::Chart(mut chart) = serde_json::from_value(example()).unwrap() else {
            unreachable!()
        };
        assert_eq!(chart.range(), (50.0, 200.0));
        chart.series[0].values[0] = f64::NAN;
        assert!(chart.validate().is_err());
        chart.series[0].values[0] = 98.5;
        chart.thresholds[0].value = f64::INFINITY;
        assert!(chart.validate().is_err());
        chart.thresholds.clear();
        chart.y_min = Some(f64::NEG_INFINITY);
        assert!(chart.validate().is_err());
        chart.y_min = None;
        chart.y_max = None;
        chart
            .series
            .iter_mut()
            .for_each(|series| series.values.fill(0.0));
        assert_eq!(chart.range(), (0.0, 1.0));
        chart.chart_kind = ChartKind::Line;
        chart
            .series
            .iter_mut()
            .for_each(|series| series.values.fill(f64::MAX));
        let (min, max) = chart.range();
        assert!(min.is_finite() && min < max && max == f64::MAX);
    }
}
