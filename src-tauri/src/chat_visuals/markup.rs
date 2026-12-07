use anyhow::{anyhow, ensure, Result};
use cssparser::{Parser, ParserInput, Token as Css};
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use std::cell::RefCell;

const MAX_DEPTH: usize = 32;
const MAX_ELEMENTS: usize = 600;

// Re-emit only inert HTML elements and local, native controls. No raw-text,
// foreign-content, URL-bearing, form, or embedded browsing elements are admitted.
const ELEMENTS: &[&str] = &[
    "article",
    "aside",
    "b",
    "blockquote",
    "br",
    "caption",
    "code",
    "dd",
    "details",
    "div",
    "dl",
    "dt",
    "em",
    "fieldset",
    "figcaption",
    "figure",
    "h1",
    "h2",
    "h3",
    "h4",
    "hr",
    "i",
    "input",
    "kbd",
    "label",
    "legend",
    "li",
    "mark",
    "meter",
    "ol",
    "p",
    "pre",
    "progress",
    "s",
    "samp",
    "section",
    "small",
    "span",
    "strong",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tfoot",
    "tr",
    "ul",
];

#[derive(Default)]
struct Markup {
    source: String,
    open: Vec<String>,
    elements: usize,
    error: Option<String>,
}

fn escape_into(out: &mut String, source: &str) {
    for ch in source.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

pub(super) fn escaped(source: &str) -> String {
    let mut out = String::new();
    escape_into(&mut out, source);
    out
}

fn allowed_attribute(tag: &str, name: &str, value: &str) -> bool {
    if !name
        .bytes()
        .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
    {
        return false;
    }
    if matches!(name, "class" | "id" | "title" | "role" | "hidden")
        || name.starts_with("aria-")
        || name.starts_with("data-")
    {
        return true;
    }
    match (tag, name) {
        ("input", "type") => matches!(value, "checkbox" | "radio"),
        ("input", "checked" | "name" | "disabled")
        | ("label", "for")
        | ("details", "open" | "name")
        | ("th", "scope") => true,
        ("td" | "th", "colspan" | "rowspan") => value
            .parse::<u8>()
            .is_ok_and(|count| (1..=24).contains(&count)),
        ("meter" | "progress", "value" | "min" | "max" | "low" | "high" | "optimum") => {
            value.parse::<f64>().is_ok_and(f64::is_finite)
        }
        _ => false,
    }
}

impl Markup {
    fn tag(&mut self, tag: Tag) -> Result<()> {
        let name: &str = &tag.name;
        ensure!(
            ELEMENTS.contains(&name),
            "Element <{name}> is unavailable in chat visuals. Use a semantic HTML fragment and put CSS in the css field."
        );
        let is_void = matches!(name, "br" | "hr" | "input");
        if tag.kind == TagKind::EndTag {
            ensure!(
                tag.attrs.is_empty()
                    && !tag.self_closing
                    && self.open.last().is_some_and(|open| open == name),
                "Unexpected closing tag </{name}>. Close each HTML element in order."
            );
            self.open.pop();
            self.source.push_str("</");
            self.source.push_str(name);
            self.source.push('>');
            return Ok(());
        }
        self.elements += 1;
        ensure!(
            self.elements <= MAX_ELEMENTS && self.open.len() < MAX_DEPTH,
            "Use at most {MAX_ELEMENTS} HTML elements and {MAX_DEPTH} levels of nesting."
        );
        ensure!(
            is_void || !tag.self_closing,
            "Close <{name}> with </{name}>."
        );
        if name == "input" {
            ensure!(
                tag.attrs.iter().any(|attr| attr.name.local == *"type"),
                "Use type=checkbox or type=radio on visual inputs."
            );
        }
        self.source.push('<');
        self.source.push_str(name);
        for attr in tag.attrs {
            let key: &str = &attr.name.local;
            ensure!(
                attr.name.prefix.is_none() && allowed_attribute(name, key, &attr.value),
                "Attribute {key} on <{name}> is unavailable. Use classes and the css field for styling."
            );
            self.source.push(' ');
            self.source.push_str(key);
            self.source.push_str("=\"");
            escape_into(&mut self.source, &attr.value);
            self.source.push('"');
        }
        self.source.push('>');
        if !is_void {
            self.open.push(name.to_owned());
        }
        Ok(())
    }
}

#[derive(Default)]
struct Sink(RefCell<Markup>);

impl TokenSink for Sink {
    type Handle = ();

    fn process_token(&self, token: Token, line: u64) -> TokenSinkResult<()> {
        let mut markup = self.0.borrow_mut();
        if markup.error.is_some() {
            return TokenSinkResult::Continue;
        }
        let result = match token {
            Token::TagToken(tag) => markup.tag(tag),
            Token::CharacterTokens(text) => {
                escape_into(&mut markup.source, &text);
                Ok(())
            }
            Token::CommentToken(_) | Token::EOFToken => Ok(()),
            _ => Err(anyhow!("Supply a well-formed HTML fragment.")),
        };
        if let Err(error) = result {
            markup.error = Some(format!("HTML line {line}. {error}"));
        }
        TokenSinkResult::Continue
    }
}

pub fn html(source: &str) -> Result<String> {
    let input = BufferQueue::default();
    input.push_back(source.into());
    let tokenizer = Tokenizer::new(Sink::default(), TokenizerOpts::default());
    let _ = tokenizer.feed(&input);
    tokenizer.end();
    let markup = tokenizer.sink.0.into_inner();
    if let Some(message) = markup.error {
        return Err(anyhow!(message));
    }
    ensure!(
        markup.open.is_empty(),
        "Close <{}> before the end of the HTML fragment.",
        markup.open.last().map_or("", String::as_str)
    );
    ensure!(
        markup.elements > 0,
        "Add at least one HTML element to the visual."
    );
    Ok(markup.source)
}

// Check decoded tokens, including escaped names, in every nested block.
// The style is inserted as raw text only after excluding literal markup delimiters.
pub fn css(source: &str) -> Result<()> {
    ensure!(
        !source.contains('<'),
        "CSS cannot contain '<'. Use min-width and max-width in media queries."
    );
    let mut input = ParserInput::new(source);
    let mut parser = Parser::new(&mut input);
    inspect_css(&mut parser, 0).map_err(|error| {
        anyhow!(
            "CSS line {}, column {}. Use local styles with standard color, layout and selector functions. Resource loads and at-rules other than @media are unavailable.",
            error.location.line + 1,
            error.location.column
        )
    })
}

fn inspect_css<'i>(
    parser: &mut Parser<'i, '_>,
    depth: usize,
) -> Result<(), cssparser::ParseError<'i, ()>> {
    if depth >= MAX_DEPTH {
        return Err(parser.new_custom_error(()));
    }
    while !parser.is_exhausted() {
        let token = parser.next()?.clone();
        match token {
            Css::AtKeyword(name) if !name.eq_ignore_ascii_case("media") => {
                return Err(parser.new_custom_error(()));
            }
            Css::Function(name) if !safe_function(&name) => {
                return Err(parser.new_custom_error(()));
            }
            Css::Function(_)
            | Css::ParenthesisBlock
            | Css::CurlyBracketBlock
            | Css::SquareBracketBlock => {
                parser.parse_nested_block(|nested| inspect_css(nested, depth + 1))?;
            }
            Css::UnquotedUrl(_)
            | Css::BadUrl(_)
            | Css::BadString(_)
            | Css::CloseParenthesis
            | Css::CloseSquareBracket
            | Css::CloseCurlyBracket => {
                return Err(parser.new_custom_error(()));
            }
            _ => {}
        }
    }
    Ok(())
}

fn safe_function(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "var"
            | "calc"
            | "min"
            | "max"
            | "clamp"
            | "repeat"
            | "minmax"
            | "fit-content"
            | "rgb"
            | "rgba"
            | "hsl"
            | "hsla"
            | "hwb"
            | "lab"
            | "lch"
            | "oklab"
            | "oklch"
            | "color"
            | "color-mix"
            | "light-dark"
            | "linear-gradient"
            | "radial-gradient"
            | "conic-gradient"
            | "repeating-linear-gradient"
            | "repeating-radial-gradient"
            | "repeating-conic-gradient"
            | "is"
            | "where"
            | "not"
            | "has"
            | "nth-child"
            | "nth-last-child"
            | "nth-of-type"
            | "nth-last-of-type"
            | "lang"
            | "translate"
            | "translatex"
            | "translatey"
            | "scale"
            | "scalex"
            | "scaley"
            | "rotate"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_and_css_allow_local_interaction_and_reject_resource_types() -> Result<()> {
        let content = html(
            r#"<figure><figcaption>R&amp;D</figcaption><details open><summary>Values</summary><input type="checkbox" id="selected"><label for="selected">Show 29 ms</label></details></figure>"#,
        )?;
        assert!(content.contains("R&amp;D"));
        assert!(content.contains(r#"<input type="checkbox" id="selected">"#));
        assert_eq!(html(&content)?, content);
        css("@media(max-width:480px){.row:has(input:checked){color:var(--visual-accent)}}")?;
        for source in [
            "<div><a href=\"notes.html\">Notes</a></div>",
            "<iframe></iframe>",
            "<img src=\"chart.png\">",
            "<input type=\"file\">",
            "<form><input type=\"checkbox\"></form>",
            "<svg><circle></circle></svg>",
            "<div style=\"color:red\">Notes</div>",
            "<div><script></script></div>",
            "<div><p>Notes</div>",
        ] {
            assert!(html(source).is_err(), "{source}");
        }
        for source in [
            r#"@import "theme.css";"#,
            r#".row{background:url(chart.png)}"#,
            r#".row{background:u\72l("chart.png")}"#,
            r#".row{background:image-set("chart.png" 1x)}"#,
            r#"@media(min-width:300px){.row{background:var(--image,url("chart.png"))}}"#,
            ".row::after{content:'<style>'}",
        ] {
            assert!(css(source).is_err(), "{source}");
        }
        Ok(())
    }
}
