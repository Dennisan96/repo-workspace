use super::{diagram_objects, present, valid_id, validate_label};
use anyhow::{ensure, Result};
use chrono::{Datelike, NaiveDate, TimeDelta};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct GanttDiagram {
    pub(super) id: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) title: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    unit: Option<Unit>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    start_date: Option<String>,
    #[serde(deserialize_with = "diagram_objects")]
    sections: Vec<Section>,
    #[serde(deserialize_with = "diagram_objects")]
    tasks: Vec<Task>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Unit {
    Hour,
    Day,
    Week,
    Sprint,
    Phase,
}

impl Unit {
    fn hours(self) -> u32 {
        match self {
            Self::Hour => 1,
            Self::Day => 24,
            Self::Week | Self::Phase => 168,
            Self::Sprint => 336,
        }
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Section {
    id: String,
    label: String,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Task {
    id: String,
    section: String,
    label: String,
    start: f64,
    duration: f64,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    kind: Option<TaskKind>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    status: Option<Status>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    depends_on: Vec<String>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum TaskKind {
    Task,
    Milestone,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Status {
    Planned,
    Active,
    Done,
    Critical,
}

fn calendar_date(text: &str) -> Option<NaiveDate> {
    let date = NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()?;
    (date.year() > 0 && text.len() == 10 && date.format("%Y-%m-%d").to_string() == text)
        .then_some(date)
}

fn mermaid_task_label(label: &str) -> String {
    let label = label.trim();
    let word = label
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .next()
        .unwrap_or("");
    let escaped = super::portable::escaped_label(label, ":;");
    // A task that begins with a Mermaid keyword can be parsed as a directive.
    match word.to_ascii_lowercase().as_str() {
        "gantt" | "dateformat" | "inclusiveenddates" | "topaxis" | "axisformat"
        | "tickinterval" | "includes" | "excludes" | "todaymarker" | "weekday" | "weekend"
        | "title" | "acctitle" | "accdescr" | "accdescription" | "section" | "click" => {
            format!("#{};{}", escaped.as_bytes()[0], &escaped[1..])
        }
        _ => escaped,
    }
}

impl GanttDiagram {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(valid_id(&self.id), "Invalid Gantt diagram ID.");
        if let Some(title) = &self.title {
            validate_label(title, true)?;
        }
        if let Some(date) = &self.start_date {
            ensure!(
                calendar_date(date).is_some(),
                "Gantt start_date must be a real YYYY-MM-DD date."
            );
        }
        ensure!(
            (1..=10).contains(&self.sections.len()),
            "A Gantt diagram needs 1–10 sections."
        );
        ensure!(
            (1..=36).contains(&self.tasks.len()),
            "A Gantt diagram needs 1–36 tasks."
        );
        let mut sections = HashSet::new();
        for section in &self.sections {
            ensure!(
                valid_id(&section.id) && sections.insert(section.id.as_str()),
                "Invalid or duplicate Gantt section ID: {}",
                section.id
            );
            validate_label(&section.label, false)?;
        }
        let mut tasks = HashSet::new();
        for task in &self.tasks {
            ensure!(
                valid_id(&task.id) && tasks.insert(task.id.as_str()),
                "Invalid or duplicate Gantt task ID: {}",
                task.id
            );
            ensure!(
                sections.contains(task.section.as_str()),
                "Unknown section for Gantt task {}: {}",
                task.id,
                task.section
            );
            validate_label(&task.label, false)?;
            ensure!(
                (0.0..=365.0).contains(&task.start)
                    && (0.0..=365.0).contains(&task.duration)
                    && task.start + task.duration <= 365.0,
                "Gantt task {} must stay within 0–365 timeline units.",
                task.id
            );
            ensure!(
                task.duration > 0.0 || task.kind == Some(TaskKind::Milestone),
                "Gantt task {} must have positive duration unless it is a milestone.",
                task.id
            );
        }
        for task in &self.tasks {
            let mut dependencies = HashSet::new();
            for dependency in &task.depends_on {
                ensure!(
                    *dependency != task.id
                        && tasks.contains(dependency.as_str())
                        && dependencies.insert(dependency),
                    "Invalid dependency of Gantt task {}: {dependency}",
                    task.id
                );
            }
        }
        Ok(())
    }

    pub(super) fn mermaid(&self, lines: &mut Vec<String>) {
        let base = self
            .start_date
            .as_deref()
            .and_then(calendar_date)
            .unwrap_or_else(|| NaiveDate::from_ymd_opt(2026, 1, 5).unwrap())
            .and_hms_opt(0, 0, 0)
            .unwrap();
        let unit = self.unit.unwrap_or(Unit::Week);
        let millis = |offset: f64| (offset * f64::from(unit.hours()) * 3_600_000.0).round() as i64;
        let date = |offset| base + TimeDelta::milliseconds(offset);
        // Use timestamps when an offset can reach a year with more than four digits.
        let timestamp = date(millis(365.0)).year() > 9999;
        let date_only = unit != Unit::Hour
            && self.tasks.iter().all(|task| {
                millis(task.start) % 86_400_000 == 0 && millis(task.duration) % 86_400_000 == 0
            });
        let date_format = if timestamp {
            "x"
        } else if date_only {
            "YYYY-MM-DD"
        } else {
            "YYYY-MM-DDTHH:mm:ss.SSS"
        };
        let axis_format = if unit == Unit::Hour {
            "%b %d %H:%M"
        } else {
            "%b %d"
        };
        lines.extend([
            "gantt".to_owned(),
            format!("  dateFormat {date_format}"),
            format!("  axisFormat {axis_format}"),
        ]);
        if let Some(title) = self
            .title
            .as_deref()
            .filter(|label| !label.trim().is_empty())
        {
            lines.push(format!(
                "  title {}",
                super::portable::escaped_label(title, ":;")
            ));
        }
        for section in &self.sections {
            lines.push(format!(
                "  section {}",
                super::portable::escaped_label(&section.label, ":;")
            ));
            for (index, task) in self
                .tasks
                .iter()
                .enumerate()
                .filter(|(_, task)| task.section == section.id)
            {
                let start = date(millis(task.start));
                let start = if timestamp {
                    start.and_utc().timestamp_millis().to_string()
                } else if date_only {
                    start.format("%Y-%m-%d").to_string()
                } else {
                    start.format("%Y-%m-%dT%H:%M:%S%.3f").to_string()
                };
                let mut tags = Vec::new();
                if task.kind == Some(TaskKind::Milestone) {
                    tags.push("milestone");
                }
                match task.status {
                    Some(Status::Done) => tags.push("done"),
                    Some(Status::Active) => tags.push("active"),
                    Some(Status::Critical) => tags.push("crit"),
                    _ => {}
                }
                let label = mermaid_task_label(&task.label);
                let duration = if task.kind == Some(TaskKind::Milestone) {
                    0
                } else {
                    millis(task.duration).max(1)
                };
                let mut fields = tags.join(", ");
                if !fields.is_empty() {
                    fields.push_str(", ");
                }
                lines.push(format!(
                    "  {label} :{fields}t{index}, {start}, {duration}ms"
                ));
            }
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
            "type":"gantt","id":"rollout","title":"Launch schedule","unit":"sprint","start_date":"2024-02-29",
            "sections":[{"id":"release","label":"Release"},{"id":"empty","label":"Later"}],
            "tasks":[
                {"id":"test","section":"release","label":"Canary","start":0.5,"duration":1.25,"status":"critical"},
                {"id":"launch","section":"release","label":"Launch","start":2,"duration":0,"kind":"milestone","depends_on":["test"]}
            ]
        })
    }

    fn validate(value: Value) -> Result<()> {
        serde_json::from_value::<Diagram>(value)?.validate()
    }

    #[test]
    fn validates_calendar_and_timing_with_optional_empty_sections() -> Result<()> {
        for date in ["0001-01-01", "2000-02-29", "2024-02-29", "9999-12-31"] {
            let mut valid = example();
            valid["start_date"] = json!(date);
            validate(valid)?;
        }
        for date in [
            "0000-01-01",
            "1900-02-29",
            "2026-02-29",
            "2024-04-31",
            "2024-1-01",
            "2024-01-1",
            "2024-01-01T00:00:00Z",
        ] {
            let mut invalid = example();
            invalid["start_date"] = json!(date);
            assert!(validate(invalid).is_err(), "{date}");
        }
        let mut valid = example();
        valid["tasks"][0]["start"] = json!(364.75);
        valid["tasks"][0]["duration"] = json!(0.25);
        valid["tasks"][1]["start"] = json!(365);
        validate(valid)?;
        for (path, value) in [
            ("/tasks/0/section", json!("unknown")),
            ("/tasks/0/label", json!(" ")),
            ("/tasks/0/duration", json!(0)),
            ("/tasks/0/duration", json!(365)),
            ("/tasks/0/start", json!(-1)),
            ("/tasks/0/status", json!(null)),
            ("/tasks/1/id", json!("test")),
            ("/tasks/1/depends_on", json!(["test", "test"])),
            ("/tasks/1/depends_on", json!(["launch"])),
            ("/tasks/1/depends_on", json!(["unknown"])),
            ("/sections/1/id", json!("release")),
            ("/sections/1", json!(["later", "Later"])),
            ("/unit", json!("month")),
            ("/tasks", json!([])),
        ] {
            let mut invalid = example();
            *invalid.pointer_mut(path).unwrap() = value;
            assert!(validate(invalid).is_err(), "{path}");
        }
        let mut invalid = example();
        invalid["tasks"][0]["extra"] = json!(true);
        assert!(validate(invalid).is_err());
        Ok(())
    }

    #[test]
    fn mermaid_keeps_keyword_labels_and_subday_offsets() {
        let mut example = example();
        example["tasks"][0]["label"] = json!("section: verify");
        example["unit"] = json!("hour");
        let Diagram::Gantt(gantt) = serde_json::from_value(example).unwrap() else {
            unreachable!()
        };
        let mut lines = Vec::new();
        gantt.mermaid(&mut lines);
        assert!(lines
            .iter()
            .any(|line| line.contains("dateFormat YYYY-MM-DDTHH:mm:ss.SSS")));
        assert!(lines.iter().any(|line| line
            .contains("#115;ection#58; verify :crit, t0, 2024-02-29T00:30:00.000, 4500000ms")));
    }

    #[test]
    fn rejects_nonfinite_task_offsets_even_after_deserialization() {
        let mut diagram: GanttDiagram = match serde_json::from_value::<Diagram>(example()).unwrap()
        {
            Diagram::Gantt(gantt) => gantt,
            _ => unreachable!(),
        };
        diagram.tasks[0].start = f64::NAN;
        assert!(diagram.validate().is_err());
        diagram.tasks[0].start = 0.0;
        diagram.tasks[0].duration = f64::INFINITY;
        assert!(diagram.validate().is_err());
    }
}
